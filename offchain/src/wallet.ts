// ===========================================================================
//  An ordinary Ed25519 wallet
// ===========================================================================
//  The vault needs one twice, and never for authority over what it holds:
//  to pay for its genesis, and to put up the collateral of each spend.
//  Keys are read and written as cardano-cli payment signing key files.
// ===========================================================================

import { Address, Credential, PrivateKey, type NetworkT, type PubKeyHash, type PublicKey } from "@harmoniclabs/buildooor";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fromHex, toHex } from "./wots.ts";

export interface Wallet {
    prv: PrivateKey;
    pub: PublicKey;
    pkh: PubKeyHash;
    address: Address;
}

export function walletFromSeed( seed32: Uint8Array, network: NetworkT = "testnet" ): Wallet
{
    const prv = new PrivateKey( seed32 );
    const pub = prv.derivePublicKey();
    return { prv, pub, pkh: pub.hash, address: new Address( { network, paymentCreds: Credential.keyHash( pub.hash ) } ) };
}

/** reads a cardano-cli `PaymentSigningKeyShelley_ed25519` file */
export function loadWallet( skeyPath: string, network: NetworkT = "testnet" ): Wallet
{
    const raw = fromHex( JSON.parse( readFileSync( skeyPath, "utf8" ) ).cborHex );
    // the key is a CBOR byte string: 58 20 and then its 32 bytes
    return walletFromSeed( raw.length === 34 && raw[0] === 0x58 && raw[1] === 0x20 ? raw.slice( 2 ) : raw, network );
}

/** the wallet of the key file at `skeyPath`, made (with a fresh random key) if there is none */
export function loadOrCreateWallet( skeyPath: string, network: NetworkT = "testnet" ): Wallet
{
    if( !existsSync( skeyPath ) )
    {
        const seed = globalThis.crypto.getRandomValues( new Uint8Array( 32 ) );
        writeFileSync( skeyPath, JSON.stringify( {
            type: "PaymentSigningKeyShelley_ed25519",
            description: "Payment Signing Key",
            cborHex: "5820" + toHex( seed ),
        }, null, 4 ) + "\n", { mode: 0o600 } );
    }
    return loadWallet( skeyPath, network );
}
