// The builders, on a ledger kept in memory: what `buildGenesis` and `buildSpend`
// return must be valid as it is, and a key must never sign twice.

import { test } from "node:test";
import assert from "node:assert/strict";
import { TxOut, UTxO, type Tx } from "@harmoniclabs/buildooor";
import { findKeyUtxo, holdsKeyNft } from "../offchain/src/contract.ts";
import { DoubleSignError, KeyLedger, VaultKeychain } from "../offchain/src/keychain.ts";
import { vaultMessageOfTx } from "../offchain/src/message.ts";
import { buildGenesis, buildSpend, cheapestChainSteps, scriptFee, withCollateral } from "../offchain/src/tx.ts";
import { MAX_VERIFIER_CHAIN_STEPS, toHex, verifierChainSteps } from "../offchain/src/wots.ts";
import { ada, keyAddress, newTxBuilder, txId, utxo } from "./harness.ts";

const txBuilder = newTxBuilder();
const wallet = keyAddress( 1 );
const walletUtxos = [ utxo( txId( 0xaa ), 0, wallet, ada( 500 ) ), utxo( txId( 0xab ), 1, wallet, ada( 20 ) ) ];
const collateral = utxo( txId( 0xdd ), 0, wallet, ada( 5 ) );
const keychain = new VaultKeychain( new Uint8Array( 32 ).fill( 7 ) );

const outputsOf = ( tx: Tx ): UTxO[] => tx.body.outputs.map( ( resolved, index ) =>
    new UTxO( { utxoRef: { id: tx.hash.toString(), index }, resolved } ) );

// the key UTxO starts with 50 ada, so that it can be spent on its own
const genesis = buildGenesis( txBuilder, {
    walletUtxos, changeAddress: wallet, firstKeyHash: keychain.keyHash( 0 ), keyUtxoLovelaces: 50_000_000n,
} );
const { vault } = genesis;
const genesisOutputs = outputsOf( genesis.tx );
const keyUtxo0 = genesisOutputs[ genesis.keyOutIdx ];
const scriptUtxo = genesisOutputs[ genesis.scriptOutIdx! ];
const deposits = [ utxo( txId( 0xc1 ), 0, vault.address, ada( 100 ) ), utxo( txId( 0xc2 ), 3, vault.address, ada( 50 ) ) ];
const pay = ( n: number ) => new TxOut( { address: keyAddress( 9 ), value: ada( n ) } );

test( "genesis: a valid transaction that puts key 0 under the NFT and publishes the script", () => {
    assert.ok( txBuilder.validatePhaseTwo( genesis.tx ) );
    assert.ok( holdsKeyNft( vault, keyUtxo0 ) );
    assert.equal( toHex( findKeyUtxo( vault, genesisOutputs )!.keyHash ), toHex( keychain.keyHash( 0 ) ) );
    assert.equal( scriptUtxo.resolved.refScript?.hash.toString(), vault.hash.toString() );
    assert.equal( scriptUtxo.resolved.address.toString(), vault.address.toString() );
    assert.equal( genesis.tx.body.mint?.get( vault.hash, new TextEncoder().encode( "key" ) ), 1n );
} );

test( "genesis: the vault is another one for every genesis UTxO", () => {
    const other = buildGenesis( txBuilder, { walletUtxos, genesisUtxo: walletUtxos[1], changeAddress: wallet, firstKeyHash: keychain.keyHash( 0 ) } );
    assert.notEqual( other.vault.hash.toString(), vault.hash.toString() );
    assert.ok( txBuilder.validatePhaseTwo( other.tx ) );
} );

test( "spend: valid, balanced, within its budget and its fee", () => {
    const s = buildSpend( txBuilder, {
        vault, keyUtxo: keyUtxo0, deposits, signer: keychain.unsafeSigner( 0 ), nextKeyHash: keychain.keyHash( 1 ),
        outputs: [ pay( 30 ) ], scriptUtxo, collateral,
    } );
    assert.ok( txBuilder.validatePhaseTwo( s.tx ) );

    // what goes in comes out
    const input = [ keyUtxo0, ...deposits ].reduce( ( sum, u ) => sum + u.resolved.value.lovelaces, 0n );
    const output = s.tx.body.outputs.reduce( ( sum, o ) => sum + o.value.lovelaces, 0n );
    assert.equal( input, output + s.fee );
    assert.equal( s.tx.body.fee, s.fee );

    // the fee covers the size and the declared budgets
    assert.ok( s.fee >= txBuilder.calcMinFee( s.tx ) + scriptFee( txBuilder, s.declared ) );
    assert.ok( s.fee - ( txBuilder.calcMinFee( s.tx ) + scriptFee( txBuilder, s.declared ) ) < BigInt( s.tries ) + 200n );

    // the message is the one of the transaction, and cheap enough to check
    assert.equal( toHex( s.message ), toHex( vaultMessageOfTx( s.tx ) ) );
    assert.equal( verifierChainSteps( s.message ), s.chainSteps );
    assert.ok( s.chainSteps <= s.maxChainSteps );
    s.spent.forEach( ( b, i ) => assert.ok( b.cpu <= s.declared[i].cpu && b.mem <= s.declared[i].mem ) );

    // the next key UTxO holds the NFT, the next key, and everything that was not paid out
    const next = findKeyUtxo( vault, outputsOf( s.tx ) )!;
    assert.equal( toHex( next.keyHash ), toHex( keychain.keyHash( 1 ) ) );
    assert.equal( next.utxo.resolved.value.lovelaces, input - 30_000_000n - s.fee );
    assert.equal( next.utxo.resolved.address.toString(), keyUtxo0.resolved.address.toString() );

    // collateral: 150% of the fee at stake, the rest returned
    assert.equal( s.tx.body.totCollateral, ( s.fee * 150n + 99n ) / 100n );
    assert.equal( s.tx.body.collateralReturn!.value.lovelaces, 5_000_000n - s.tx.body.totCollateral! );
} );

test( "spend: the cost of the verifier is linear in the chain steps, so any allowance can be budgeted", () => {
    for( const maxChainSteps of [ 380, 450, MAX_VERIFIER_CHAIN_STEPS ] )
    {
        const s = buildSpend( txBuilder, {
            vault, keyUtxo: keyUtxo0, signer: keychain.unsafeSigner( 0 ), nextKeyHash: keychain.keyHash( 1 ),
            scriptUtxo, collateral, maxChainSteps,
        } );
        assert.ok( txBuilder.validatePhaseTwo( s.tx ) );
        assert.ok( s.chainSteps <= maxChainSteps );
        // declared = measured + the steps the allowance left unused, exactly
        const unused = BigInt( maxChainSteps - s.chainSteps );
        assert.equal( s.declared[ s.keyInputIdx ].cpu, s.spent[ s.keyInputIdx ].cpu + unused * s.perChainStep.cpu );
        assert.equal( s.declared[ s.keyInputIdx ].mem, s.spent[ s.keyInputIdx ].mem + unused * s.perChainStep.mem );
        if( maxChainSteps === MAX_VERIFIER_CHAIN_STEPS ) assert.equal( s.tries, 1 );
    }
} );

test( "spend: with the script in the witnesses when no UTxO holds it", () => {
    const s = buildSpend( txBuilder, {
        vault, keyUtxo: keyUtxo0, deposits, signer: keychain.unsafeSigner( 0 ), nextKeyHash: keychain.keyHash( 1 ),
        outputs: [ pay( 1 ) ], collateral,
    } );
    assert.ok( txBuilder.validatePhaseTwo( s.tx ) );
    assert.equal( s.tx.witnesses.plutusV3Scripts?.length, 1 );
    assert.equal( s.tx.body.refInputs, undefined );
} );

test( "spend: key after key", () => {
    let key = keyUtxo0;
    for( let i = 0; i < 3; i++ )
    {
        const s = buildSpend( txBuilder, {
            vault, keyUtxo: key, signer: keychain.unsafeSigner( i ), nextKeyHash: keychain.keyHash( i + 1 ),
            outputs: [ pay( 1 ) ], scriptUtxo, collateral,
        } );
        assert.ok( txBuilder.validatePhaseTwo( s.tx ) );
        key = findKeyUtxo( vault, outputsOf( s.tx ) )!.utxo;
    }
} );

test( "spend: refuses what the script would refuse, before signing anything", () => {
    const base = { vault, keyUtxo: keyUtxo0, scriptUtxo, collateral };
    // the signer of another key
    assert.throws( () => buildSpend( txBuilder, { ...base, signer: keychain.unsafeSigner( 1 ), nextKeyHash: keychain.keyHash( 2 ) } ), /current key/ );
    // rotating to the key that signs
    assert.throws( () => buildSpend( txBuilder, { ...base, signer: keychain.unsafeSigner( 0 ), nextKeyHash: keychain.keyHash( 0 ) } ), /new one/ );
    // a UTxO that is not the vault's
    assert.throws( () => buildSpend( txBuilder, { ...base, deposits: [ walletUtxos[0] ], signer: keychain.unsafeSigner( 0 ), nextKeyHash: keychain.keyHash( 1 ) } ), /not a UTxO of this vault/ );
    // a deposit as the key UTxO
    assert.throws( () => buildSpend( txBuilder, { ...base, keyUtxo: deposits[0], signer: keychain.unsafeSigner( 0 ), nextKeyHash: keychain.keyHash( 1 ) } ), /NFT/ );
    // paying out more than there is
    assert.throws( () => buildSpend( txBuilder, { ...base, signer: keychain.unsafeSigner( 0 ), nextKeyHash: keychain.keyHash( 1 ), outputs: [ pay( 1000 ) ] } ), /must cover the fee/ );
} );

test( "a key signs once: the ledger refuses a second message, and allows the same one again", () => {
    const ledger = KeyLedger.inMemory();
    const args = {
        vault, keyUtxo: keyUtxo0, nextKeyHash: keychain.keyHash( 1 ), scriptUtxo, collateral,
        signer: keychain.signer( 0, ledger ),
    };
    assert.ok( !ledger.hasSigned( 0 ) );
    const first = buildSpend( txBuilder, { ...args, outputs: [ pay( 1 ) ] } );
    assert.ok( ledger.hasSigned( 0 ) );
    assert.equal( toHex( ledger.signedMessage( 0 )! ), toHex( first.message ) );

    // other payments: another message
    assert.throws( () => buildSpend( txBuilder, { ...args, outputs: [ pay( 2 ) ] } ), DoubleSignError );
    // the same request builds the same transaction: the same message, no second signature
    const again = buildSpend( txBuilder, { ...args, outputs: [ pay( 1 ) ] } );
    assert.equal( toHex( again.message ), toHex( first.message ) );
    assert.equal( toHex( again.tx.toCborBytes() ), toHex( first.tx.toCborBytes() ) );
} );

test( "a signed spend takes another collateral without another signature", () => {
    const s = buildSpend( txBuilder, {
        vault, keyUtxo: keyUtxo0, deposits, signer: keychain.unsafeSigner( 0 ), nextKeyHash: keychain.keyHash( 1 ),
        outputs: [ pay( 30 ) ], scriptUtxo, collateral,
    } );
    const other = utxo( txId( 0xde ), 4, keyAddress( 5 ), ada( 8 ) );
    const again = withCollateral( txBuilder, s.tx, other );

    assert.ok( txBuilder.validatePhaseTwo( again ) );
    assert.equal( again.body.collateralInputs![0].utxoRef.toString(), other.utxoRef.toString() );
    assert.equal( again.body.collateralReturn!.address.toString(), keyAddress( 5 ).toString() );
    assert.equal( again.body.collateralReturn!.value.lovelaces, 8_000_000n - again.body.totCollateral! );
    assert.notEqual( again.hash.toString(), s.tx.hash.toString() );
    // what the key signed is untouched: the message, the redeemers, the fee
    assert.equal( toHex( vaultMessageOfTx( again ) ), toHex( s.message ) );
    assert.equal( again.body.fee, s.fee );
    assert.deepEqual( again.witnesses.redeemers!.map( r => toHex( r.toCborBytes() ) ), s.tx.witnesses.redeemers!.map( r => toHex( r.toCborBytes() ) ) );
    assert.equal( again.body.scriptDataHash!.toString(), s.tx.body.scriptDataHash!.toString() );

    // a collateral too small to cover 150% of the fee and its own change is refused
    assert.throws( () => withCollateral( txBuilder, s.tx, utxo( txId( 0xdf ), 0, keyAddress( 5 ), ada( 1 ) ) ), /must hold at least/ );
} );

test( "the cheapest step allowance: lower when steps cost more", () => {
    const usual = cheapestChainSteps( 31n );
    assert.ok( usual > 380 && usual < 430, String( usual ) );
    assert.ok( cheapestChainSteps( 300n ) < usual );
    assert.ok( cheapestChainSteps( 1n ) > usual );
} );
