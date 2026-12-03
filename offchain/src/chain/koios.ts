// ===========================================================================
//  Preprod (or any public network) through Koios: no key, no account
// ===========================================================================
//  https://preprod.koios.rest serves the public tier without credentials,
//  which is enough to run a vault: read the UTxOs of an address, read the
//  protocol parameters, submit a transaction.
// ===========================================================================

import {
    Address, Hash28, Script, TxOut, TxOutRef, UTxO, Value, dataFromCbor,
    type Tx, type TxBuilder,
} from "@harmoniclabs/buildooor";
import { fromHex } from "../wots.ts";
import type { Chain } from "./chain.ts";
import { txBuilderFromCli, type CliProtocolParameters } from "./params.ts";

const ENDPOINTS = {
    preprod: "https://preprod.koios.rest/api/v1",
    preview: "https://preview.koios.rest/api/v1",
    mainnet: "https://api.koios.rest/api/v1",
} as const;

export interface KoiosOptions {
    network?: keyof typeof ENDPOINTS;
    /** another Koios instance */
    url?: string;
    /** a Koios bearer token, for the higher tiers; none is needed */
    token?: string;
}

interface KoiosUtxo {
    tx_hash: string;
    tx_index: number;
    address: string;
    value: string;
    inline_datum: { bytes: string } | null;
    reference_script: { type: string, bytes: string } | null;
    asset_list: { policy_id: string, asset_name: string, quantity: string }[] | null;
    is_spent?: boolean;
}

export class Koios implements Chain
{
    readonly name: string;
    readonly url: string;
    private readonly token: string | undefined;
    private builder: TxBuilder | undefined;

    constructor( options: KoiosOptions = {} )
    {
        const network = options.network ?? "preprod";
        this.name = network;
        this.url = ( options.url ?? process.env.KOIOS_URL ?? ENDPOINTS[ network ] ).replace( /\/$/, "" );
        this.token = options.token ?? process.env.KOIOS_TOKEN;
    }

    private async request( path: string, init: RequestInit = {} ): Promise<Response>
    {
        const headers: Record<string, string> = { accept: "application/json", ...init.headers as Record<string, string> };
        if( this.token ) headers.authorization = "Bearer " + this.token;
        const response = await fetch( this.url + path, { ...init, headers } );
        if( !response.ok ) throw new Error( `Koios ${path}: ${response.status} ${await response.text()}` );
        return response;
    }

    async txBuilder(): Promise<TxBuilder>
    {
        if( this.builder ) return this.builder;
        const [ params, tip ] = await Promise.all( [
            this.request( "/cli_protocol_params" ).then( r => r.json() as Promise<CliProtocolParameters | CliProtocolParameters[]> ),
            this.request( "/tip" ).then( r => r.json() as Promise<{ abs_slot: number, block_time: number }[]> ),
        ] );
        // a real block gives the slot-to-time mapping of the current era exactly
        // (counting from the Shelley start would be off by the Byron era's slower slots)
        const { abs_slot, block_time } = tip[0];
        this.builder = txBuilderFromCli( Array.isArray( params ) ? params[0] : params, {
            systemStartPosixMs: Number( block_time ) * 1000 - Number( abs_slot ) * 1000,
            slotLengthMs: 1000,
        } );
        return this.builder;
    }

    async utxosAt( address: Address ): Promise<UTxO[]>
    {
        const rows = await this.request( "/address_utxos", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify( { _addresses: [ address.toString() ], _extended: true } ),
        } ).then( r => r.json() as Promise<KoiosUtxo[]> );

        return rows.filter( row => row.is_spent !== true ).map( row => {
            let value = Value.lovelaces( BigInt( row.value ) );
            for( const asset of row.asset_list ?? [] )
            value = Value.add( value, Value.singleAsset( new Hash28( asset.policy_id ), fromHex( asset.asset_name ), BigInt( asset.quantity ) ) );
            return new UTxO( {
                utxoRef: new TxOutRef( { id: row.tx_hash, index: row.tx_index } ),
                resolved: new TxOut( {
                    address: Address.fromString( row.address ),
                    value,
                    datum: row.inline_datum ? dataFromCbor( row.inline_datum.bytes ) : undefined,
                    refScript: row.reference_script?.type === "plutusV3"
                        ? Script.plutusV3( fromHex( row.reference_script.bytes ) )
                        : undefined,
                } ),
            } );
        } );
    }

    async submit( tx: Tx ): Promise<string>
    {
        const response = await this.request( "/submittx", {
            method: "POST",
            headers: { "content-type": "application/cbor" },
            body: tx.toCborBytes(),
        } );
        return String( await response.json() );
    }
}
