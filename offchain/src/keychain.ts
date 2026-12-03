// ===========================================================================
//  One-time keys, and the record of which ones have signed
// ===========================================================================
//
//  A Winternitz key signs once. Sign two different messages with it and
//  anyone holding both signatures can search for a third message to sign: in
//  one case in ten with 2^36 hashes or fewer, and no quantum computer. So the
//  one thing that must never be lost is the knowledge that a key HAS signed,
//  and what.
//
//  `VaultKeychain` derives numbered keys from one master seed, so that a
//  backup of 32 bytes restores every key. `KeyLedger` is the record: a JSON
//  file with, for every key that signed, the message it signed. A signer made
//  from the two refuses a second, different message.
//
//  The ledger is written BEFORE a signature leaves `buildSpend`. A crash
//  between the two leaves a key marked as used that never signed anything
//  anyone saw: harmless. The other order would not be.
// ===========================================================================

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
    H, N, concat, eqBytes, fromHex, keyPairFromSeed, sign, toHex,
    type Bytes, type WotsKeyPair,
} from "./wots.ts";

/** signs for one key hash */
export interface VaultSigner {
    readonly keyHash: Bytes;
    /**
     * Signs a digest. `buildSpend` calls it for transactions it then throws
     * away (to measure them), so it must not record anything.
     */
    sign( message: Bytes ): Bytes;
    /**
     * Called once with the digest of the transaction `buildSpend` returns,
     * before it returns it. Throw to refuse: nothing signed is then released.
     */
    commit?( message: Bytes ): void;
}

const DOMAIN = new TextEncoder().encode( "winternitz-vault/v1/key" );

function u32be( n: number ): Bytes
{
    if( !Number.isInteger( n ) || n < 0 || n > 0xffffffff ) throw new RangeError( "key index out of range: " + n );
    return Uint8Array.of( n >>> 24, ( n >>> 16 ) & 0xff, ( n >>> 8 ) & 0xff, n & 0xff );
}

export class VaultKeychain
{
    readonly masterSeed: Bytes;
    private readonly cache = new Map<number, WotsKeyPair>();

    constructor( masterSeed: Bytes )
    {
        if( masterSeed.length !== N ) throw new RangeError( "the master seed is 32 bytes" );
        this.masterSeed = Uint8Array.from( masterSeed );
    }

    static generate(): VaultKeychain
    {
        return new VaultKeychain( globalThis.crypto.getRandomValues( new Uint8Array( N ) ) );
    }

    /** the seed of key number `index`: `H( domain || master seed || index )` */
    keySeed( index: number ): Bytes
    {
        return H( concat( DOMAIN, this.masterSeed, u32be( index ) ) );
    }

    key( index: number ): WotsKeyPair
    {
        let key = this.cache.get( index );
        if( key === undefined )
        {
            key = keyPairFromSeed( this.keySeed( index ) );
            this.cache.set( index, key );
        }
        return key;
    }

    keyHash( index: number ): Bytes
    {
        return this.key( index ).publicKeyHash;
    }

    /** the index, below `limit`, of the key with this hash */
    indexOf( keyHash: Bytes, limit: number ): number | undefined
    {
        for( let i = 0; i < limit; i++ ) if( eqBytes( this.keyHash( i ), keyHash ) ) return i;
        return undefined;
    }

    /** a signer with NO record of use: for tests and measurements only */
    unsafeSigner( index: number ): VaultSigner
    {
        const key = this.key( index );
        return { keyHash: key.publicKeyHash, sign: message => sign( key.secretKey, message ) };
    }

    /** a signer that records what it signs in `ledger`, and refuses a second message */
    signer( index: number, ledger: KeyLedger ): VaultSigner
    {
        const key = this.key( index );
        return {
            keyHash: key.publicKeyHash,
            sign: message => sign( key.secretKey, message ),
            commit: message => ledger.recordSigned( index, key.publicKeyHash, message ),
        };
    }
}

export interface KeyRecord {
    index: number;
    /** hex */
    keyHash: string;
    /** hex of the one message this key signed; absent while the key is fresh */
    signedMessage?: string;
    signedAt?: string;
    /** free text: what the key locks or what it signed */
    note?: string;
}

interface KeyLedgerFile {
    version: 1;
    /** the lowest index never handed out */
    next: number;
    keys: KeyRecord[];
}

export class DoubleSignError extends Error
{
    constructor( readonly index: number, readonly signedMessage: string, readonly refusedMessage: string )
    {
        super(
            `key ${index} already signed message ${signedMessage}; refusing to sign ${refusedMessage}. ` +
            "A second signature by a Winternitz key can make a third one forgeable. " +
            "If the first transaction is still valid, submit THAT one again."
        );
        this.name = "DoubleSignError";
    }
}

export class KeyLedger
{
    private state: KeyLedgerFile;

    private constructor( readonly path: string | undefined, state: KeyLedgerFile )
    {
        this.state = state;
    }

    /** a ledger kept in memory only: for tests */
    static inMemory(): KeyLedger
    {
        return new KeyLedger( undefined, { version: 1, next: 0, keys: [] } );
    }

    static open( path: string ): KeyLedger
    {
        if( !existsSync( path ) ) return new KeyLedger( path, { version: 1, next: 0, keys: [] } );
        const state = JSON.parse( readFileSync( path, "utf8" ) ) as KeyLedgerFile;
        if( state.version !== 1 || !Array.isArray( state.keys ) ) throw new Error( "not a key ledger: " + path );
        return new KeyLedger( path, state );
    }

    private save(): void
    {
        if( this.path === undefined ) return;
        // write aside and rename, so that a crash cannot leave half a ledger
        const tmp = this.path + ".tmp";
        writeFileSync( tmp, JSON.stringify( this.state, null, 2 ) + "\n", { mode: 0o600 } );
        renameSync( tmp, this.path );
    }

    get records(): readonly KeyRecord[] { return this.state.keys; }

    record( index: number ): KeyRecord | undefined
    {
        return this.state.keys.find( k => k.index === index );
    }

    /** hands out the next index that was never handed out, and remembers it */
    takeFresh( keychain: VaultKeychain, note?: string ): number
    {
        const index = this.state.next;
        this.state.next = index + 1;
        this.state.keys.push( { index, keyHash: toHex( keychain.keyHash( index ) ), note } );
        this.save();
        return index;
    }

    hasSigned( index: number ): boolean
    {
        return this.record( index )?.signedMessage !== undefined;
    }

    /** the message key `index` signed, if it signed */
    signedMessage( index: number ): Bytes | undefined
    {
        const hex = this.record( index )?.signedMessage;
        return hex === undefined ? undefined : fromHex( hex );
    }

    /**
     * Records that key `index` signs `message`. The same message again is
     * fine (it is the same signature); another one is refused.
     */
    recordSigned( index: number, keyHash: Bytes, message: Bytes ): void
    {
        let rec = this.record( index );
        if( rec === undefined )
        {
            rec = { index, keyHash: toHex( keyHash ) };
            this.state.keys.push( rec );
            if( index >= this.state.next ) this.state.next = index + 1;
        }
        const hex = toHex( message );
        if( rec.signedMessage !== undefined )
        {
            if( rec.signedMessage === hex ) return;
            throw new DoubleSignError( index, rec.signedMessage, hex );
        }
        rec.signedMessage = hex;
        rec.signedAt = new Date().toISOString();
        this.save();
    }
}
