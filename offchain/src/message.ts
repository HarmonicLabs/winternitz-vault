// ===========================================================================
//  What a vault signature signs
// ===========================================================================
//
//      message = blake2b_256( serialiseData( tx.inputs ) ++ serialiseData( tx.outputs ) )
//
//  with `tx.inputs` and `tx.outputs` the two lists a PlutusV3 script finds in
//  its script context: the inputs resolved and in the ledger's order (by
//  transaction id, then output index), the outputs in the transaction's order.
// ===========================================================================

import { DataList, type Tx, type TxOut, type UTxO } from "@harmoniclabs/buildooor";
import { serialiseData } from "./serialiseData.ts";
import { H, concat, type Bytes } from "./wots.ts";

/** compares two inputs as the ledger orders them */
export function compareInputs( a: UTxO, b: UTxO ): number
{
    const x = a.utxoRef.id.toBuffer();
    const y = b.utxoRef.id.toBuffer();
    for( let i = 0; i < x.length; i++ ) if( x[i] !== y[i] ) return x[i] - y[i];
    return a.utxoRef.index - b.utxoRef.index;
}

export function sortInputs( inputs: readonly UTxO[] ): UTxO[]
{
    return inputs.slice().sort( compareInputs );
}

/** the bytes that are hashed: the two lists, serialised one after the other */
export function vaultMessagePreimage( inputs: readonly UTxO[], outputs: readonly TxOut[] ): Bytes
{
    return concat(
        serialiseData( new DataList( sortInputs( inputs ).map( input => input.toData( "v3" ) ) ) ),
        serialiseData( new DataList( outputs.map( output => output.toData( "v3" ) ) ) )
    );
}

/** the 32-byte digest a vault's Winternitz key signs to spend `inputs` into `outputs` */
export function vaultMessage( inputs: readonly UTxO[], outputs: readonly TxOut[] ): Bytes
{
    return H( vaultMessagePreimage( inputs, outputs ) );
}

export function vaultMessageOfTx( tx: Tx ): Bytes
{
    return vaultMessage( tx.body.inputs, tx.body.outputs );
}
