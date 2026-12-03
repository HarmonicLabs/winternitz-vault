// ===========================================================================
//  What the vault needs from a chain
// ===========================================================================
//  buildooor builds, evaluates and signs; a `Chain` only answers "what is at
//  this address" and takes the signed bytes. Two of them: a local devnet
//  reached through cardano-cli, and preprod through Blockfrost.
// ===========================================================================

import type { Address, Tx, TxBuilder, UTxO } from "@harmoniclabs/buildooor";

export interface Chain {
    readonly name: string;
    /** a builder with this chain's protocol parameters and clock */
    txBuilder(): Promise<TxBuilder>;
    utxosAt( address: Address ): Promise<UTxO[]>;
    /** submits a signed transaction; resolves to its hash */
    submit( tx: Tx ): Promise<string>;
}

export const sleep = ( ms: number ): Promise<void> => new Promise( resolve => setTimeout( resolve, ms ) );

/** waits until outputs of `txHash` show up at `address`, and returns the address' UTxOs */
export async function awaitTx( chain: Chain, txHash: string, address: Address, tries = 180 ): Promise<UTxO[]>
{
    for( let i = 0; i < tries; i++ )
    {
        const utxos = await chain.utxosAt( address );
        if( utxos.some( u => u.utxoRef.id.toString() === txHash ) ) return utxos;
        await sleep( 2000 );
    }
    throw new Error( `transaction ${txHash} did not show up at ${address.toString()}` );
}

/** the outputs of `txHash` among `utxos` */
export const outputsOf = ( utxos: readonly UTxO[], txHash: string ): UTxO[] =>
    utxos.filter( u => u.utxoRef.id.toString() === txHash );
