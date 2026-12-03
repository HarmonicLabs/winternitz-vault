// ===========================================================================
//  Test harness: hand-made transactions, evaluated as a node would
// ===========================================================================
//
//  Tests build `Tx` values directly (so they can also build transactions no
//  honest wallet would) and hand them to buildooor's phase-two validation,
//  which finds each redeemer's script, builds its PlutusV3 script context and
//  runs it on @harmoniclabs/plutus-machine with the preprod cost model.
// ===========================================================================

import {
    Address, Application, CEKConst, Cbor, CborBytes, ConstTyTag, Credential, ExBudget, Hash28, Script, Tx, TxBody,
    TxBuilder, TxOut, TxOutRef, TxRedeemer, TxRedeemerTag, TxWitnessSet, UPLCConst, UPLCProgram, UTxO, Value,
    compileUPLC, defaultProtocolParameters, parseUPLC,
    type Data, type UPLCTerm,
} from "@harmoniclabs/buildooor";

/** preprod, protocol version 11: buildooor's defaults are its cost models to the number */
export const PREPROD_PARAMS = {
    ...defaultProtocolParameters,
    protocolVersion: { major: 11, minor: 0 },
    maxTxExecutionUnits: new ExBudget( { mem: 17_500_000, cpu: 10_000_000_000 } ),
};

export function newTxBuilder(): TxBuilder
{
    return new TxBuilder( PREPROD_PARAMS as never );
}

/** applies arguments to a flat-encoded program and wraps it as a PlutusV3 script */
export function applyArgs( flat: Uint8Array, args: ( Uint8Array | bigint | Data )[] ): Script
{
    const program = parseUPLC( flat, "flat" );
    let body: UPLCTerm = program.body;
    for( const arg of args )
    {
        const constant = arg instanceof Uint8Array ? UPLCConst.byteString( arg as never )
            : typeof arg === "bigint" ? UPLCConst.int( arg )
            : UPLCConst.data( arg );
        body = new Application( body, constant );
    }
    const applied = compileUPLC( new UPLCProgram( program.version, body ) );
    return Script.plutusV3( Cbor.encode( new CborBytes( new Uint8Array( applied ) ) ) );
}

export const scriptAddress = ( hash: Hash28 ): Address =>
    Address.testnet( Credential.script( hash ) );

export const keyAddress = ( seed: number ): Address =>
    Address.testnet( Credential.keyHash( new Hash28( new Uint8Array( 28 ).fill( seed ) ) ) );

/** a transaction id of 32 equal bytes */
export const txId = ( byte: number ): string => byte.toString( 16 ).padStart( 2, "0" ).repeat( 32 );

export function utxo( id: string, index: number, address: Address, value: Value, datum?: Data, refScript?: Script ): UTxO
{
    return new UTxO( {
        utxoRef: new TxOutRef( { id, index } ),
        resolved: new TxOut( { address, value, datum, refScript } ),
    } );
}

export const ada = ( n: number ): Value => Value.lovelaces( BigInt( Math.round( n * 1_000_000 ) ) );

export interface HandMadeTx {
    inputs: UTxO[];
    outputs: TxOut[];
    refInputs?: UTxO[];
    mint?: Value;
    fee?: bigint;
    /** scripts in the witness set */
    scripts?: Script[];
    redeemers: { tag: TxRedeemerTag; index: number; data: Data }[];
}

/** a transaction as given: inputs are put in the ledger's order, nothing else is touched */
export function handMadeTx( t: HandMadeTx ): Tx
{
    const inputs = t.inputs.slice().sort( ( a, b ) => {
        const x = a.utxoRef.id.toString(), y = b.utxoRef.id.toString();
        return x < y ? -1 : x > y ? 1 : a.utxoRef.index - b.utxoRef.index;
    } );
    return new Tx( {
        body: new TxBody( {
            inputs: inputs as [ UTxO, ...UTxO[] ],
            outputs: t.outputs,
            fee: t.fee ?? 300_000n,
            mint: t.mint,
            refInputs: t.refInputs,
        } ),
        witnesses: new TxWitnessSet( {
            plutusV3Scripts: ( t.scripts ?? [] ) as never,
            redeemers: t.redeemers.map( r => new TxRedeemer( {
                ...r,
                execUnits: new ExBudget( { mem: 17_500_000, cpu: 10_000_000_000 } ),
            } ) ),
        } ),
    } );
}

/** the position of an input in the ledger's order: what a spend redeemer's index is */
export function inputIndex( tx: Tx, of: UTxO ): number
{
    const want = of.utxoRef.toString();
    const at = tx.body.inputs.findIndex( i => i.utxoRef.toString() === want );
    if( at < 0 ) throw new Error( "not an input of the transaction: " + want );
    return at;
}

export interface ScriptRun {
    tag: TxRedeemerTag;
    index: number;
    ok: boolean;
    cpu: bigint;
    mem: bigint;
    logs: string[];
}

/** runs every script of the transaction; a PlutusV3 script passes if it returns unit */
export function runScripts( tx: Tx, txBuilder: TxBuilder = newTxBuilder() ): ScriptRun[]
{
    return txBuilder.validatePhaseTwoVerbose( tx ).map( ( { result, budgetSpent, logs, rdmr } ) => ( {
        tag: rdmr.tag,
        index: rdmr.index,
        ok: result instanceof CEKConst
            && Array.isArray( result.type )
            && result.type.length === 1
            && result.type[0] === ConstTyTag.unit,
        cpu: budgetSpent.cpu,
        mem: budgetSpent.mem,
        logs,
    } ) );
}

/** true if every script of the transaction passes */
export function passes( tx: Tx, txBuilder?: TxBuilder ): boolean
{
    const runs = runScripts( tx, txBuilder );
    return runs.length > 0 && runs.every( r => r.ok );
}
