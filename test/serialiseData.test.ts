import { test } from "node:test";
import assert from "node:assert/strict";
import {
    Application, Builtin, CEKConst, DataB, DataConstr, DataI, DataList, DataMap, DataPair, Machine, UPLCConst,
    type Data,
} from "@harmoniclabs/buildooor";
import { serialiseData } from "../offchain/src/serialiseData.ts";
import { toHex } from "../offchain/src/wots.ts";

const hex = ( d: Data ) => toHex( serialiseData( d ) );

/** what the `serialiseData` builtin of the machine that evaluates the scripts gives */
function builtin( d: Data ): string
{
    const result = Machine.evalSimple( new Application( Builtin.serialiseData, UPLCConst.data( d ) ) );
    assert.ok( result instanceof CEKConst );
    return toHex( result.value as Uint8Array );
}

test( "a map has a definite length: Plutus' own test vector", () => {
    // untyped-plutus-core/test/Evaluation/Builtins/Definition.hs
    const d = new DataMap<Data, Data>( [
        new DataPair( new DataI( 3 ), new DataB( new Uint8Array( 0 ) ) ),
        new DataPair( new DataB( new TextEncoder().encode( "hello" ) ), new DataI( -100 ) ),
    ] );
    assert.equal( hex( d ), "a203404568656c6c6f3863" );
} );

test( "lists and constructor fields have an indefinite length, unless empty", () => {
    assert.equal( hex( new DataList( [] ) ), "80" );
    assert.equal( hex( new DataList( [ new DataI( 1 ), new DataI( 2 ) ] ) ), "9f0102ff" );
    assert.equal( hex( new DataConstr( 0, [] ) ), "d87980" );
    assert.equal( hex( new DataConstr( 1, [ new DataI( 1 ) ] ) ), "d87a9f01ff" );
    assert.equal( hex( new DataConstr( 6, [] ) ), "d87f80" );
    assert.equal( hex( new DataConstr( 7, [] ) ), "d9050080" );
    assert.equal( hex( new DataConstr( 127, [] ) ), "d9057880" );
    assert.equal( hex( new DataConstr( 128, [ new DataI( 0 ) ] ) ), "d8668218809f00ff" );
    assert.equal( hex( new DataMap( [] ) ), "a0" );
} );

test( "integers: 64 bits as CBOR integers, larger as bignums", () => {
    assert.equal( hex( new DataI( 0 ) ), "00" );
    assert.equal( hex( new DataI( 23 ) ), "17" );
    assert.equal( hex( new DataI( 24 ) ), "1818" );
    assert.equal( hex( new DataI( -1 ) ), "20" );
    assert.equal( hex( new DataI( 1_000_000 ) ), "1a000f4240" );
    assert.equal( hex( new DataI( 2n ** 64n - 1n ) ), "1bffffffffffffffff" );
    assert.equal( hex( new DataI( 2n ** 64n ) ), "c249010000000000000000" );
    assert.equal( hex( new DataI( -( 2n ** 64n ) ) ), "3bffffffffffffffff" );
    assert.equal( hex( new DataI( -( 2n ** 64n ) - 1n ) ), "c349010000000000000000" );
} );

test( "byte strings longer than 64 bytes go in 64-byte chunks", () => {
    assert.equal( hex( new DataB( new Uint8Array( 64 ).fill( 1 ) ) ), "5840" + "01".repeat( 64 ) );
    assert.equal(
        hex( new DataB( new Uint8Array( 65 ).fill( 1 ) ) ),
        "5f" + "5840" + "01".repeat( 64 ) + "41" + "01" + "ff"
    );
    // a signature: 2144 bytes, 33 full chunks and one of 32
    const sig = hex( new DataB( new Uint8Array( 2144 ).fill( 7 ) ) );
    assert.equal( sig.length / 2, 1 + 33 * 66 + 34 + 1 );
} );

test( "the same bytes as the machine's builtin, on data shaped like inputs and outputs", () => {
    const b = ( n: number, fill: number ) => new DataB( new Uint8Array( n ).fill( fill ) );
    const value = new DataMap( [
        new DataPair( b( 0, 0 ), new DataMap( [ new DataPair( b( 0, 0 ), new DataI( 12_345_678 ) ) ] ) ),
        new DataPair( b( 28, 0xab ), new DataMap( [ new DataPair( new DataB( new TextEncoder().encode( "key" ) ), new DataI( 1 ) ) ] ) ),
    ] );
    const address = new DataConstr( 0, [ new DataConstr( 1, [ b( 28, 0xab ) ] ), new DataConstr( 1, [] ) ] );
    const out = new DataConstr( 0, [ address, value, new DataConstr( 2, [ new DataConstr( 0, [ b( 32, 5 ) ] ) ] ), new DataConstr( 1, [] ) ] );
    const input = new DataConstr( 0, [ new DataConstr( 0, [ b( 32, 9 ), new DataI( 3 ) ] ), out ] );
    for( const d of [
        value, address, out, input,
        new DataList( [ input, input ] ),
        new DataList( [] ),
        new DataI( 2n ** 200n ),
        new DataI( -( 2n ** 600n ) ),
        b( 2144, 3 ),
        new DataConstr( 1000, [ new DataMap( [] ), new DataList( [ new DataList( [] ) ] ) ] ),
    ] ) assert.equal( hex( d ), builtin( d ) );
} );
