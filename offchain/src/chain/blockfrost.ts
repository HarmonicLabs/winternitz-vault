// ===========================================================================
//  Preprod (or any public network), reached through Blockfrost
// ===========================================================================
//      BLOCKFROST_PROJECT_ID=preprod...     a blockfrost.io key
//   or BLOCKFROST_URL=https://...           a proxy that needs no key
// ===========================================================================

import { BlockfrostPluts } from "@harmoniclabs/blockfrost-pluts";
import { TxBuilder, UTxO, type Address, type Tx } from "@harmoniclabs/buildooor";
import type { Chain } from "./chain.ts";

export interface BlockfrostOptions {
    network?: "preprod" | "preview" | "mainnet";
    projectId?: string;
    url?: string;
}

export class Blockfrost implements Chain
{
    readonly name: string;
    readonly api: BlockfrostPluts;
    private builder: TxBuilder | undefined;

    constructor( options: BlockfrostOptions = {} )
    {
        const network = options.network ?? "preprod";
        const url = options.url ?? process.env.BLOCKFROST_URL;
        const projectId = options.projectId ?? process.env.BLOCKFROST_PROJECT_ID;
        if( !url && !projectId ) throw new Error( "set BLOCKFROST_PROJECT_ID (a blockfrost.io key) or BLOCKFROST_URL (a proxy)" );
        this.name = network;
        // with a proxy the key is supplied upstream: passing one here would have it validated
        this.api = url
            ? new BlockfrostPluts( { customBackend: url.replace( /\/$/, "" ), network } as never )
            : new BlockfrostPluts( { projectId, network } as never );
    }

    async txBuilder(): Promise<TxBuilder>
    {
        if( this.builder ) return this.builder;
        const api = this.api as unknown as { url: string, get( url: string ): Promise<any>, getGenesisInfos(): Promise<any> };
        const [ params, genesis, block ] = await Promise.all( [
            this.api.getProtocolParameters(),
            api.getGenesisInfos(),
            api.get( `${api.url}/blocks/latest` ),
        ] );
        // Blockfrost reports the Shelley start and slot length; the Byron era ran at another
        // pace, so `start + slot * length` is off (19 days on preprod). A real block gives
        // the mapping of the current era exactly.
        const slotLengthMs = Number( genesis.slotLengthMs ?? genesis.slotLengthInMilliseconds ?? 1000 );
        this.builder = new TxBuilder( params as never, {
            systemStartPosixMs: Number( block.time ) * 1000 - Number( block.slot ) * slotLengthMs,
            slotLengthMs,
            startSlotNo: 0,
        } );
        return this.builder;
    }

    async utxosAt( address: Address ): Promise<UTxO[]>
    {
        // blockfrost-pluts brings its own copy of the ledger classes: read its UTxOs back into ours
        try {
            const theirs = await this.api.addressUtxos( address.toString() as never ) as unknown as { toCbor(): { toString(): string } }[];
            return theirs.map( u => UTxO.fromCbor( u.toCbor().toString() ) );
        }
        catch( e ) {
            // an address with no history is a 404, not an error
            if( /404|not found/i.test( String( e ) ) ) return [];
            throw e;
        }
    }

    async submit( tx: Tx ): Promise<string>
    {
        return String( await this.api.submitTx( tx.toCbor().toString() ) );
    }
}
