// ===========================================================================
//  serialiseData, as a node computes it
// ===========================================================================
//
//  The vault signs a hash of `serialiseData( tx.inputs )` and
//  `serialiseData( tx.outputs )`, so the signer must produce the SAME bytes as
//  the Plutus builtin (`PlutusCore.Data.encodeData`), not just equivalent CBOR:
//
//    * a constructor is tag 121..127 (index 0..6), tag 1280..1400 (7..127) or
//      tag 102 over [ index, fields ];
//    * a list, and a constructor's fields, are an array of INDEFINITE length,
//      and the single byte 0x80 when empty;
//    * a map is a map of DEFINITE length;
//    * an integer is a CBOR integer if it fits 64 bits, else a bignum;
//    * a byte string longer than 64 bytes (a bignum's too) is an
//      indefinite-length string of 64-byte chunks.
//
//  `dataToCbor` of @harmoniclabs/plutus-data writes a non-empty map with an
//  indefinite length: the same data, other bytes, another hash. Outputs hold
//  a map (their value), so that difference would break every signature.
// ===========================================================================

import { DataB, DataConstr, DataI, DataList, DataMap, type Data } from "@harmoniclabs/buildooor";

const U64 = 1n << 64n;

/** a CBOR head: major type and argument, in the shortest form */
function head( out: number[], major: number, n: bigint ): void
{
    const m = major << 5;
    if( n < 24n ) { out.push( m | Number( n ) ); return; }
    let size = 8, info = 27;
    if( n < 0x100n ) { size = 1; info = 24; }
    else if( n < 0x10000n ) { size = 2; info = 25; }
    else if( n < 0x100000000n ) { size = 4; info = 26; }
    out.push( m | info );
    for( let i = size - 1; i >= 0; i-- ) out.push( Number( ( n >> BigInt( 8 * i ) ) & 0xffn ) );
}

function bytes( out: number[], b: Uint8Array ): void
{
    if( b.length <= 64 )
    {
        head( out, 2, BigInt( b.length ) );
        for( const byte of b ) out.push( byte );
        return;
    }
    out.push( 0x5f );
    for( let at = 0; at < b.length; at += 64 )
    {
        const end = Math.min( at + 64, b.length );
        head( out, 2, BigInt( end - at ) );
        for( let i = at; i < end; i++ ) out.push( b[i] );
    }
    out.push( 0xff );
}

/** the big-endian bytes of a positive integer, with no leading zero */
function magnitude( n: bigint ): Uint8Array
{
    let hex = n.toString( 16 );
    if( hex.length % 2 === 1 ) hex = "0" + hex;
    return new Uint8Array( Buffer.from( hex, "hex" ) );
}

function integer( out: number[], n: bigint ): void
{
    if( n >= 0n )
    {
        if( n < U64 ) head( out, 0, n );
        else { out.push( 0xc2 ); bytes( out, magnitude( n ) ); }
        return;
    }
    const m = -1n - n;
    if( m < U64 ) head( out, 1, m );
    else { out.push( 0xc3 ); bytes( out, magnitude( m ) ); }
}

function list( out: number[], items: readonly Data[] ): void
{
    if( items.length === 0 ) { out.push( 0x80 ); return; }
    out.push( 0x9f );
    for( const item of items ) write( out, item );
    out.push( 0xff );
}

function write( out: number[], d: Data ): void
{
    if( d instanceof DataConstr )
    {
        const index = BigInt( d.constr );
        if( index < 7n ) head( out, 6, 121n + index );
        else if( index < 128n ) head( out, 6, 1280n + index - 7n );
        else { head( out, 6, 102n ); out.push( 0x82 ); head( out, 0, index ); }
        list( out, d.fields );
        return;
    }
    if( d instanceof DataMap )
    {
        head( out, 5, BigInt( d.map.length ) );
        for( const { fst, snd } of d.map ) { write( out, fst ); write( out, snd ); }
        return;
    }
    if( d instanceof DataList ) { list( out, d.list ); return; }
    if( d instanceof DataI ) { integer( out, BigInt( d.int ) ); return; }
    if( d instanceof DataB ) { bytes( out, d.bytes ); return; }
    throw new TypeError( "serialiseData: not a Data value" );
}

/** the bytes the `serialiseData` builtin gives for `data` */
export function serialiseData( data: Data ): Uint8Array
{
    const out: number[] = [];
    write( out, data );
    return Uint8Array.from( out );
}
