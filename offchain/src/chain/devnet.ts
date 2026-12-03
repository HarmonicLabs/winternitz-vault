// ===========================================================================
//  A local devnet, reached through cardano-cli
// ===========================================================================
//  The devnet is the one `devnet/bootstrap.sh` starts: a cardano-testnet
//  environment under `.devnet/data`, at protocol version 11. cardano-cli is
//  used only to query UTxOs, to submit, and to move funds out of the genesis
//  key; every vault transaction is built, evaluated and signed by buildooor.
// ===========================================================================

import {
    Address, Hash28, Script, TxOut, TxOutRef, UTxO, Value, dataFromCbor,
    type Tx, type TxBuilder,
} from "@harmoniclabs/buildooor";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fromHex, toHex } from "../wots.ts";
import { sleep, type Chain } from "./chain.ts";
import { txBuilderFromCli, type CliProtocolParameters } from "./params.ts";

const ROOT = fileURLToPath( new URL( "../../../", import.meta.url ) );

export interface DevnetOptions {
    /** the cardano-testnet output directory (default: `.devnet/data`, or `$WINTERNITZ_DEVNET`) */
    dir?: string;
    magic?: number;
}

interface CliUtxo {
    address: string;
    value: { lovelace?: number | string } & Record<string, unknown>;
    inlineDatumRaw?: string;
    referenceScript?: { script?: { cborHex?: string } };
}

export class Devnet implements Chain
{
    readonly name = "devnet";
    readonly dir: string;
    readonly magic: number;
    private readonly work: string;
    private builder: TxBuilder | undefined;

    constructor( options: DevnetOptions = {} )
    {
        this.dir = options.dir ?? process.env.WINTERNITZ_DEVNET ?? join( ROOT, ".devnet", "data" );
        this.magic = options.magic ?? 42;
        if( !existsSync( join( this.dir, "socket", "node1", "sock" ) ) )
        throw new Error( `no devnet running at ${this.dir}: start one with devnet/bootstrap.sh` );
        this.work = join( ROOT, ".work" );
        mkdirSync( this.work, { recursive: true } );
    }

    cli( args: string[] ): string
    {
        return execFileSync( "cardano-cli", args, {
            env: { ...process.env, CARDANO_NODE_SOCKET_PATH: join( this.dir, "socket", "node1", "sock" ) },
            encoding: "utf8",
            maxBuffer: 64 * 1024 * 1024,
            stdio: [ "ignore", "pipe", "pipe" ],
        } );
    }

    private get net(): string[] { return [ "--testnet-magic", String( this.magic ) ]; }

    tip(): { block: number, slot: number, epoch: number, era: string }
    {
        return JSON.parse( this.cli( [ "query", "tip", ...this.net ] ) );
    }

    /** the node's own protocol parameters, as cardano-cli prints them */
    protocolParameters(): CliProtocolParameters
    {
        return JSON.parse( this.cli( [ "query", "protocol-parameters", ...this.net ] ) );
    }

    async txBuilder(): Promise<TxBuilder>
    {
        if( this.builder ) return this.builder;
        const genesis = JSON.parse( readFileSync( join( this.dir, "shelley-genesis.json" ), "utf8" ) );
        this.builder = txBuilderFromCli( this.protocolParameters(), {
            systemStartPosixMs: Date.parse( genesis.systemStart ),
            slotLengthMs: Math.round( ( genesis.slotLength ?? 1 ) * 1000 ),
        } );
        return this.builder;
    }

    async utxosAt( address: Address | string ): Promise<UTxO[]>
    {
        const file = join( this.work, `utxos-${process.pid}.json` );
        this.cli( [ "query", "utxo", "--address", address.toString(), ...this.net, "--out-file", file ] );
        const raw: Record<string, CliUtxo> = JSON.parse( readFileSync( file, "utf8" ) );
        return Object.entries( raw ).map( ( [ ref, o ] ) => {
            const [ id, index ] = ref.split( "#" );
            return new UTxO( {
                utxoRef: new TxOutRef( { id, index: Number( index ) } ),
                resolved: new TxOut( {
                    address: Address.fromString( o.address ),
                    value: valueFromCli( o.value ),
                    datum: o.inlineDatumRaw ? dataFromCbor( o.inlineDatumRaw ) : undefined,
                    refScript: o.referenceScript?.script?.cborHex
                        ? Script.plutusV3( fromHex( o.referenceScript.script.cborHex ) )
                        : undefined,
                } ),
            } );
        } );
    }

    async submit( tx: Tx ): Promise<string>
    {
        const file = join( this.work, `tx-${tx.hash.toString().slice( 0, 16 )}.signed.json` );
        writeFileSync( file, JSON.stringify( { type: "Tx ConwayEra", description: "", cborHex: toHex( tx.toCborBytes() ) } ) );
        try {
            this.cli( [ "latest", "transaction", "submit", ...this.net, "--tx-file", file ] );
        } catch( e ) {
            const err = e as { stderr?: string, message: string };
            throw new Error( "the node refused the transaction:\n" + ( err.stderr || err.message ) );
        }
        return tx.hash.toString();
    }

    /**
     * What the NODE computes the scripts of a transaction to cost, against its
     * live UTxO set. cardano-cli does not say which script is which, so the
     * costs come back sorted, cheapest first.
     */
    scriptCosts( tx: Tx ): { cpu: bigint, mem: bigint }[]
    {
        const file = join( this.work, `tx-${tx.hash.toString().slice( 0, 16 )}.cost.json` );
        writeFileSync( file, JSON.stringify( { type: "Tx ConwayEra", description: "", cborHex: toHex( tx.toCborBytes() ) } ) );
        const out = JSON.parse( this.cli( [
            "conway", "transaction", "calculate-plutus-script-cost", "online", ...this.net, "--tx-file", file,
        ] ) ) as { executionUnits: { memory: number, steps: number } }[];
        return out
            .map( c => ( { cpu: BigInt( c.executionUnits.steps ), mem: BigInt( c.executionUnits.memory ) } ) )
            .sort( ( a, b ) => Number( a.cpu - b.cpu ) );
    }

    /** sends lovelaces from the devnet's genesis key; resolves to the transaction's hash */
    async fund( outs: { address: Address | string, lovelaces: bigint }[] ): Promise<string>
    {
        const skey = join( this.dir, "utxo-keys", "utxo1", "utxo.skey" );
        const vkey = join( this.dir, "utxo-keys", "utxo1", "utxo.vkey" );
        const from = this.cli( [ "address", "build", "--payment-verification-key-file", vkey, ...this.net ] ).trim();
        const funds = ( await this.utxosAt( from ) )
            .sort( ( a, b ) => Number( b.resolved.value.lovelaces - a.resolved.value.lovelaces ) );
        if( funds.length === 0 ) throw new Error( "the devnet's genesis address is empty" );

        const raw = join( this.work, `fund-${process.pid}.raw` ), signed = join( this.work, `fund-${process.pid}.signed` );
        this.cli( [
            "conway", "transaction", "build", ...this.net,
            "--tx-in", funds[0].utxoRef.toString(),
            ...outs.flatMap( o => [ "--tx-out", `${o.address.toString()}+${o.lovelaces}` ] ),
            "--change-address", from, "--out-file", raw,
        ] );
        this.cli( [ "conway", "transaction", "sign", ...this.net, "--tx-body-file", raw, "--signing-key-file", skey, "--out-file", signed ] );
        this.cli( [ "conway", "transaction", "submit", ...this.net, "--tx-file", signed ] );
        const id = this.cli( [ "conway", "transaction", "txid", "--tx-file", signed ] ).trim();
        try { return JSON.parse( id ).txhash; } catch { return id; }
    }

    async awaitSlot( slot: number ): Promise<void>
    {
        while( this.tip().slot < slot ) await sleep( 500 );
    }
}

function valueFromCli( v: CliUtxo["value"] ): Value
{
    let value = Value.lovelaces( BigInt( v.lovelace ?? 0 ) );
    for( const [ policy, tokens ] of Object.entries( v ) )
    {
        if( policy === "lovelace" ) continue;
        for( const [ name, quantity ] of Object.entries( tokens as Record<string, number | string> ) )
        value = Value.add( value, Value.singleAsset( new Hash28( policy ), fromHex( name ), BigInt( quantity ) ) );
    }
    return value;
}
