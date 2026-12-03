import { test } from "node:test";
import assert from "node:assert/strict";
import {
    CHAIN_LEN, H, LEN, LEN1, MAX_VERIFIER_CHAIN_STEPS, N, SIG_SIZE,
    chain, chainStepsDistribution, digitsOf, keyPairFromSeed, recoverPublicKeyHash, sign, toHex,
    verifierChainSteps, verify,
} from "../offchain/src/wots.ts";

const text = ( s: string ) => new TextEncoder().encode( s );
const key = keyPairFromSeed( H( text( "wots test key" ) ) );
const msg = H( text( "a message" ) );
const sig = sign( key.secretKey, msg );

test( "a key is 67 chains of 32 bytes, a signature 2144 bytes", () => {
    assert.equal( key.secretKey.length, LEN );
    assert.equal( key.publicKey.length, LEN );
    assert.equal( key.publicKeyHash.length, N );
    assert.equal( sig.length, SIG_SIZE );
    assert.equal( SIG_SIZE, 2144 );
} );

test( "a signature verifies, and leads back to the key hash", () => {
    assert.ok( verify( key.publicKeyHash, msg, sig ) );
    assert.equal( toHex( recoverPublicKeyHash( msg, sig ) ), toHex( key.publicKeyHash ) );
} );

test( "another message, another key or a changed signature do not verify", () => {
    assert.ok( !verify( key.publicKeyHash, H( text( "another message" ) ), sig ) );
    assert.ok( !verify( keyPairFromSeed( H( text( "other" ) ) ).publicKeyHash, msg, sig ) );
    for( const at of [ 0, 31, 32, 1000, SIG_SIZE - 1 ] )
    {
        const bad = sig.slice(); bad[ at ] ^= 0x80;
        assert.ok( !verify( key.publicKeyHash, msg, bad ), "flipped bit in byte " + at );
    }
    assert.ok( !verify( key.publicKeyHash, msg, sig.slice( 0, SIG_SIZE - 1 ) ) );
} );

test( "the digits are the hex digits of the digest, then those of the checksum", () => {
    const digits = digitsOf( msg );
    assert.equal( digits.length, LEN );
    assert.equal( digits.slice( 0, LEN1 ).map( d => d.toString( 16 ) ).join( "" ), toHex( msg ) );
    const checksum = digits.slice( 0, LEN1 ).reduce( ( sum, d ) => sum + CHAIN_LEN - d, 0 );
    assert.equal( digits[64] * 256 + digits[65] * 16 + digits[66], checksum );
} );

test( "raising a digit of the message lowers the checksum: no second message from one signature", () => {
    // what a forger can do with one signature is walk chains forward. For 200 other
    // messages, check that at least one of the 67 chains would have to go backwards.
    const signed = digitsOf( msg );
    for( let i = 0; i < 200; i++ )
    {
        const other = digitsOf( H( text( "forgery " + i ) ) );
        assert.ok( other.some( ( d, at ) => d < signed[ at ] ) );
    }
} );

test( "each chain element of a signature is the digit-th hash of the secret", () => {
    const digits = digitsOf( msg );
    for( const i of [ 0, 1, 33, 63, 64, 65, 66 ] )
    {
        assert.equal(
            toHex( sig.subarray( i * N, ( i + 1 ) * N ) ),
            toHex( chain( key.secretKey[i], digits[i] ) )
        );
        assert.equal(
            toHex( chain( sig.subarray( i * N, ( i + 1 ) * N ), CHAIN_LEN - digits[i] ) ),
            toHex( key.publicKey[i] )
        );
    }
} );

test( "the cost of a verification: between 45 and 990 chain steps", () => {
    assert.equal( MAX_VERIFIER_CHAIN_STEPS, 990 );
    assert.equal( verifierChainSteps( new Uint8Array( N ) ), 990 );                // every digit 0
    assert.equal( verifierChainSteps( new Uint8Array( N ).fill( 0xff ) ), 45 );    // every digit 15
    const pmf = chainStepsDistribution();
    assert.equal( pmf.length, 991 );
    assert.ok( Math.abs( pmf.reduce( ( a, b ) => a + b, 0 ) - 1 ) < 1e-9 );
    const mean = pmf.reduce( ( a, p, steps ) => a + p * steps, 0 );
    assert.ok( mean > 500 && mean < 512, "mean " + mean );
    // and the distribution is the one of real digests
    let total = 0;
    for( let i = 0; i < 2000; i++ ) total += verifierChainSteps( H( text( "sample " + i ) ) );
    assert.ok( Math.abs( total / 2000 - mean ) < 4, "sampled mean " + total / 2000 );
} );
