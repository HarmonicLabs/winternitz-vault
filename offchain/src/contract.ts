// ===========================================================================
//  The vault script: its parameter, address, key NFT, datum and redeemers
// ===========================================================================
//
//  One compiled program, one parameter: the genesis UTxO. Applying it gives
//  the script of ONE vault, which is at once
//
//    * the validator of the vault's address, and
//    * the minting policy of its key NFT ( policy = script hash, name "key" ).
//
//      datum     Key          Constr 0 [ B keyHash ]
//      redeemer  allowSpend   Constr 0 [ I ownInputIdx, I keyInputIdx ]
//                unlock       Constr 1 [ B signature, I ownInputIdx, I outIdx, B nextKeyHash ]
//                genesis      Constr 1 [ I genesisInputIdx, I keyOutIdx ]
//
//  Every index is a position in the transaction's inputs (in the ledger's
//  order) or outputs: the script searches for nothing, it checks what it is
//  pointed at.
//
//  (Pebble numbers the methods of a state on their own, and all the others
//  together, spends first: so `allowSpend` is 0 wherever it is declared,
//  `unlock` is the second method of `Key`, and `genesis` comes after the
//  one direct spend.)
//
//  The Aiken and Plinth ports take exactly the same datum, redeemers and
//  parameter, so everything off chain works with any of the three; only the
//  script, and so the address, differs.
// ===========================================================================

import {
    Address, Application, Cbor, CborBytes, Credential, DataB, DataConstr, DataI, Script, UPLCConst,
    UPLCProgram, Value, compileUPLC, parseUPLC,
    type Data, type Hash28, type NetworkT, type TxOutRef, type UTxO,
} from "@harmoniclabs/buildooor";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { N, SIG_SIZE, fromHex, type Bytes } from "./wots.ts";

/** the name of the NFT that marks the key UTxO: "key" */
export const KEY_NFT_NAME: Bytes = new TextEncoder().encode( "key" );

/** the Pebble build: what `npm run build:pebble` writes */
export const PEBBLE_FLAT = fileURLToPath( new URL( "../../onchain/pebble/out/out.flat", import.meta.url ) );

/**
 * A compiled vault program still waiting for its genesis UTxO.
 *
 * `paramAs` says how that program takes the parameter: Pebble and Plinth read
 * a `TxOutRef` as the data the ledger uses for it, and so does Aiken; it is a
 * field so that a build with another convention can still be loaded.
 */
export interface VaultProgram {
    /** flat-encoded UPLC, not wrapped */
    flat: Bytes;
    paramAs: "data";
}

export interface Vault {
    genesisUtxoRef: TxOutRef;
    script: Script;
    /** the script hash: the address' payment credential and the NFT's policy */
    hash: Hash28;
    /**
     * The vault's address. It has no stake part by default: a stake KEY would
     * hand delegation and rewards to an Ed25519 key, the thing the vault
     * exists to do without.
     */
    address: Address;
    /** one key NFT */
    keyNft: Value;
}

export function pebbleProgram( flatPath: string = PEBBLE_FLAT ): VaultProgram
{
    return { flat: new Uint8Array( readFileSync( flatPath ) ), paramAs: "data" };
}

/**
 * a program from the hex most tools print: the flat program wrapped once as a
 * CBOR byte string (Aiken's `compiledCode`, Plinth's `serialiseCompiledCode`)
 */
export function programFromCborHex( cborHex: string ): VaultProgram
{
    const wrapped = Cbor.parse( fromHex( cborHex ) );
    if( !( wrapped instanceof CborBytes ) ) throw new TypeError( "not a CBOR byte string" );
    return { flat: wrapped.bytes, paramAs: "data" };
}

/** the vault that `genesisUtxoRef` creates */
export function vaultOf(
    genesisUtxoRef: TxOutRef,
    network: NetworkT = "testnet",
    program: VaultProgram = pebbleProgram()
): Vault
{
    const parsed = parseUPLC( program.flat, "flat" );
    const applied = compileUPLC( new UPLCProgram(
        parsed.version,
        new Application( parsed.body, UPLCConst.data( genesisUtxoRef.toData( "v3" ) ) )
    ) );
    return vaultOfScript(
        genesisUtxoRef,
        Script.plutusV3( Cbor.encode( new CborBytes( new Uint8Array( applied ) ) ) ),
        network
    );
}

/**
 * The vault of a script that already has its genesis UTxO applied.
 *
 * A vault IS its script: recompile the contract, with any change or another
 * compiler, and the same genesis UTxO gives another script, another address.
 * So a vault that exists is loaded from the script it was created with, kept
 * next to its keys, and never derived again from the current build.
 */
export function vaultOfScript( genesisUtxoRef: TxOutRef, script: Script, network: NetworkT = "testnet" ): Vault
{
    const hash = script.hash;
    return {
        genesisUtxoRef,
        script,
        hash,
        address: new Address( { network, paymentCreds: Credential.script( hash ) } ),
        keyNft: Value.singleAsset( hash, KEY_NFT_NAME, 1 ),
    };
}

// ---- datum / redeemers ------------------------------------------------------

export function keyDatum( keyHash: Bytes ): DataConstr
{
    if( keyHash.length !== N ) throw new RangeError( "a key hash is 32 bytes" );
    return new DataConstr( 0, [ new DataB( keyHash ) ] );
}

/** `genesisInputIdx`: where the genesis UTxO is among the inputs; `keyOutIdx`: the first key UTxO among the outputs */
export function genesisRedeemer( genesisInputIdx: number, keyOutIdx: number ): DataConstr
{
    return new DataConstr( 1, [ new DataI( genesisInputIdx ), new DataI( keyOutIdx ) ] );
}

/** `ownInputIdx`: the input this redeemer is for; `keyInputIdx`: the key UTxO, both among the inputs */
export function allowSpendRedeemer( ownInputIdx: number, keyInputIdx: number ): DataConstr
{
    return new DataConstr( 0, [ new DataI( ownInputIdx ), new DataI( keyInputIdx ) ] );
}

/** `ownInputIdx`: the key UTxO among the inputs; `outIdx`: the next key UTxO among the outputs */
export function unlockRedeemer( signature: Bytes, ownInputIdx: number, outIdx: number, nextKeyHash: Bytes ): DataConstr
{
    if( signature.length !== SIG_SIZE ) throw new RangeError( "a signature is " + SIG_SIZE + " bytes" );
    if( nextKeyHash.length !== N ) throw new RangeError( "a key hash is 32 bytes" );
    return new DataConstr( 1, [
        new DataB( signature ), new DataI( ownInputIdx ), new DataI( outIdx ), new DataB( nextKeyHash ),
    ] );
}

// ---- reading the chain ------------------------------------------------------

/** the key hash in a `Key` datum; `undefined` if the data is not one */
export function keyHashOfDatum( datum: Data | undefined ): Bytes | undefined
{
    if( !( datum instanceof DataConstr ) || datum.constr !== 0n || datum.fields.length !== 1 ) return undefined;
    const field = datum.fields[0];
    if( !( field instanceof DataB ) || field.bytes.length !== N ) return undefined;
    return Uint8Array.from( field.bytes );
}

/** true if the UTxO holds the vault's key NFT */
export function holdsKeyNft( vault: Vault, utxo: UTxO ): boolean
{
    return utxo.resolved.value.get( vault.hash, KEY_NFT_NAME ) === 1n;
}

export interface KeyUtxo {
    utxo: UTxO;
    /** the hash of the key that signs the next spend */
    keyHash: Bytes;
}

/**
 * The key UTxO among the UTxOs of the vault's address: the one that holds the
 * NFT. A datum that merely looks like a key means nothing without it.
 */
export function findKeyUtxo( vault: Vault, utxos: readonly UTxO[] ): KeyUtxo | undefined
{
    const utxo = utxos.find( u => holdsKeyNft( vault, u ) );
    if( utxo === undefined ) return undefined;
    const datum = utxo.resolved.datum;
    const keyHash = datum instanceof DataConstr ? keyHashOfDatum( datum ) : undefined;
    if( keyHash === undefined ) throw new Error( "the key UTxO holds no key hash: " + utxo.utxoRef.toString() );
    return { utxo, keyHash };
}
