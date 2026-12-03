// ===========================================================================
//  What a vault script must accept and what it must refuse
// ===========================================================================
//
//  One suite for the three implementations: they take the same parameter,
//  datum and redeemers, so the same transactions are shown to each of them.
//  Every case is a whole transaction; it "passes" if every script in it
//  returns, as a node requires.
// ===========================================================================

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    Address, Credential, DataB, DataConstr, DataI, Hash28, Hash32, StakeCredentials, TxOut, TxRedeemerTag, Value,
    type Data, type Tx, type UTxO,
} from "@harmoniclabs/buildooor";
import {
    KEY_NFT_NAME, allowSpendRedeemer, genesisRedeemer, keyDatum, unlockRedeemer, vaultOf,
    type Vault, type VaultProgram,
} from "../offchain/src/contract.ts";
import { vaultMessage } from "../offchain/src/message.ts";
import { H, SIG_SIZE, concat, keyPairFromSeed, sign, type Bytes, type WotsKeyPair } from "../offchain/src/wots.ts";
import { ada, handMadeTx, inputIndex, keyAddress, runScripts, txId, utxo } from "./harness.ts";

const key = ( n: number ): WotsKeyPair => keyPairFromSeed( H( Uint8Array.of( n ) ) );

export function runConformance( name: string, program: VaultProgram ): void
{
    const wallet = keyAddress( 1 );
    const genesisUtxo = utxo( txId( 0xa0 ), 0, wallet, ada( 500 ) );
    const otherWalletUtxo = utxo( txId( 0xa1 ), 0, wallet, ada( 50 ) );
    const vault = vaultOf( genesisUtxo.utxoRef, "testnet", program );
    const k0 = key( 0 ), k1 = key( 1 );

    const keyValue = Value.add( ada( 2 ), vault.keyNft );
    const keyOut = ( keyHash: Bytes, o: { address?: Address, value?: Value, datum?: Data | Hash32 | null } = {} ): TxOut =>
        new TxOut( {
            address: o.address ?? vault.address,
            value: o.value ?? keyValue,
            datum: o.datum === null ? undefined : ( o.datum ?? keyDatum( keyHash ) ),
        } );
    const pay = ( lovelaces: number, to = keyAddress( 7 ) ) => new TxOut( { address: to, value: ada( lovelaces ) } );

    // the vault's UTxOs
    const K = utxo( txId( 0x10 ), 0, vault.address, keyValue, keyDatum( k0.publicKeyHash ) );
    const plain = utxo( txId( 0x20 ), 0, vault.address, ada( 10 ) );
    const first = utxo( txId( 0x05 ), 2, vault.address, ada( 3 ), new DataI( 42 ) );         // sorts before the key
    const unitDatum = utxo( txId( 0x30 ), 1, vault.address, ada( 5 ), new DataConstr( 0, [] ) );
    const keyShaped = utxo( txId( 0x40 ), 0, vault.address, ada( 7 ), keyDatum( new Uint8Array( 32 ).fill( 9 ) ) );
    const otherStake = utxo( txId( 0x50 ), 0,
        Address.testnet( Credential.script( vault.hash ), StakeCredentials.keyHash( new Hash28( new Uint8Array( 28 ).fill( 4 ) ) ) ),
        ada( 8 ) );

    // ---- genesis ------------------------------------------------------------

    interface Genesis { inputs?: UTxO[], outputs?: TxOut[], mint?: Value, genesisInputIdx?: number, keyOutIdx?: number }
    const genesisTx = ( g: Genesis = {} ): Tx => {
        const inputs = g.inputs ?? [ genesisUtxo, otherWalletUtxo ];
        const probe = handMadeTx( { inputs, outputs: [], redeemers: [] } );
        const at = inputs.includes( genesisUtxo ) ? inputIndex( probe, genesisUtxo ) : 0;
        return handMadeTx( {
            inputs,
            outputs: g.outputs ?? [ keyOut( k0.publicKeyHash ), pay( 540 ) ],
            mint: g.mint ?? vault.keyNft,
            scripts: [ vault.script ],
            redeemers: [ { tag: TxRedeemerTag.Mint, index: 0, data: genesisRedeemer( g.genesisInputIdx ?? at, g.keyOutIdx ?? 0 ) } ],
        } );
    };

    // ---- spends -------------------------------------------------------------

    interface Spend {
        inputs: UTxO[];
        outputs: TxOut[];
        /** redeemers by input; default: `unlock` for the key UTxO, `allowSpend` for the rest */
        redeemers?: ( at: ( u: UTxO ) => number, signature: Bytes ) => Map<UTxO, Data>;
        signWith?: WotsKeyPair;
        nextKeyHash?: Bytes;
        outIdx?: number;
        /** changes made AFTER signing: the signature is of the transaction before them */
        thenInputs?: UTxO[];
        thenOutputs?: TxOut[];
        signature?: ( s: Bytes ) => Bytes;
    }
    const spendTx = ( s: Spend ): Tx => {
        const signedShape = handMadeTx( { inputs: s.inputs, outputs: s.outputs, redeemers: [] } );
        const message = vaultMessage( signedShape.body.inputs, signedShape.body.outputs );
        let signature = sign( ( s.signWith ?? k0 ).secretKey, message );
        if( s.signature ) signature = s.signature( signature );

        const inputs = s.thenInputs ?? s.inputs;
        const outputs = s.thenOutputs ?? s.outputs;
        const shape = handMadeTx( { inputs, outputs, redeemers: [] } );
        const at = ( u: UTxO ) => inputIndex( shape, u );
        const redeemers = s.redeemers?.( at, signature ) ?? new Map<UTxO, Data>( inputs.map( u => [
            u,
            u === K
                ? unlockRedeemer( signature, at( K ), s.outIdx ?? 0, s.nextKeyHash ?? k1.publicKeyHash )
                : allowSpendRedeemer( at( u ), at( K ) ),
        ] ) );
        return handMadeTx( {
            inputs, outputs, scripts: [ vault.script ],
            redeemers: [ ...redeemers ].map( ( [ u, data ] ) => ( { tag: TxRedeemerTag.Spend, index: at( u ), data } ) ),
        } );
    };

    const accepts = ( tx: Tx ) => { const runs = runScripts( tx ); return runs.length > 0 && runs.every( r => r.ok ); };
    const mustAccept = ( tx: Tx ) => assert.ok( accepts( tx ), "refused a transaction it must accept" );
    const mustRefuse = ( tx: Tx ) => assert.ok( !accepts( tx ), "accepted a transaction it must refuse" );

    describe( name + ": genesis", () => {

        it( "mints the key NFT into a key UTxO of the vault", () => mustAccept( genesisTx() ) );

        it( "wherever the genesis UTxO and the key output are", () => {
            mustAccept( genesisTx( { outputs: [ pay( 540 ), keyOut( k0.publicKeyHash ) ], keyOutIdx: 1 } ) );
            mustAccept( genesisTx( { inputs: [ genesisUtxo ] } ) );
        } );

        it( "not without spending the genesis UTxO: never a second time", () => {
            mustRefuse( genesisTx( { inputs: [ otherWalletUtxo ] } ) );
            mustRefuse( genesisTx( { genesisInputIdx: 1 } ) );
        } );

        it( "one NFT: not two, and never burnt", () => {
            mustRefuse( genesisTx( { mint: Value.singleAsset( vault.hash, KEY_NFT_NAME, 2 ), outputs: [ keyOut( k0.publicKeyHash, { value: Value.add( ada( 2 ), Value.singleAsset( vault.hash, KEY_NFT_NAME, 2 ) ) } ) ] } ) );
            // a burn, later: the genesis UTxO is long gone
            mustRefuse( genesisTx( { inputs: [ K ], mint: Value.singleAsset( vault.hash, KEY_NFT_NAME, -1 ), outputs: [ pay( 2 ) ] } ) );
        } );

        it( "the NFT starts at the vault's script, in the output the redeemer names", () => {
            mustRefuse( genesisTx( { outputs: [ keyOut( k0.publicKeyHash, { address: wallet } ), pay( 540 ) ] } ) );
            mustRefuse( genesisTx( { keyOutIdx: 1 } ) );
        } );

        it( "under a well-formed key: an inline datum holding 32 bytes", () => {
            mustRefuse( genesisTx( { outputs: [ keyOut( k0.publicKeyHash, { datum: null } ) ] } ) );
            mustRefuse( genesisTx( { outputs: [ keyOut( k0.publicKeyHash, { datum: new DataI( 1 ) } ) ] } ) );
            mustRefuse( genesisTx( { outputs: [ keyOut( k0.publicKeyHash, { datum: new DataConstr( 0, [ new DataB( new Uint8Array( 31 ) ) ] ) } ) ] } ) );
            mustRefuse( genesisTx( { outputs: [ keyOut( k0.publicKeyHash, { datum: new Hash32( new Uint8Array( 32 ).fill( 1 ) ) } ) ] } ) );
            // a key hash and nothing else: not a second field, not another constructor
            mustRefuse( genesisTx( { outputs: [ keyOut( k0.publicKeyHash, { datum: new DataConstr( 0, [ new DataB( k0.publicKeyHash ), new DataI( 0 ) ] ) } ) ] } ) );
            mustRefuse( genesisTx( { outputs: [ keyOut( k0.publicKeyHash, { datum: new DataConstr( 1, [ new DataB( k0.publicKeyHash ) ] ) } ) ] } ) );
        } );
    } );

    describe( name + ": unlock", () => {

        it( "rotates the key", () => mustAccept( spendTx( { inputs: [ K ], outputs: [ keyOut( k1.publicKeyHash ) ] } ) ) );

        it( "pays out, with the next key UTxO at any index", () => {
            mustAccept( spendTx( { inputs: [ K ], outputs: [ keyOut( k1.publicKeyHash ), pay( 1 ) ] } ) );
            mustAccept( spendTx( { inputs: [ K ], outputs: [ pay( 1 ), keyOut( k1.publicKeyHash ) ], outIdx: 1 } ) );
        } );

        it( "refuses a signature by another key", () =>
            mustRefuse( spendTx( { inputs: [ K ], outputs: [ keyOut( k1.publicKeyHash ) ], signWith: k1 } ) ) );

        it( "refuses a signature of other outputs", () => {
            const signed = [ keyOut( k1.publicKeyHash ), pay( 1 ) ];
            mustRefuse( spendTx( { inputs: [ K ], outputs: signed, thenOutputs: [ signed[0], pay( 1, keyAddress( 8 ) ) ] } ) );
            mustRefuse( spendTx( { inputs: [ K ], outputs: signed, thenOutputs: [ signed[0], pay( 1.000001 ) ] } ) );
            mustRefuse( spendTx( { inputs: [ K ], outputs: signed, thenOutputs: [ signed[0] ] } ) );
        } );

        it( "refuses a signature of other inputs", () => {
            const outputs = [ keyOut( k1.publicKeyHash ) ];
            mustRefuse( spendTx( { inputs: [ K ], outputs, thenInputs: [ K, plain ] } ) );
            mustRefuse( spendTx( { inputs: [ K, plain ], outputs, thenInputs: [ K ] } ) );
            mustRefuse( spendTx( { inputs: [ K, plain ], outputs, thenInputs: [ K, first ] } ) );
        } );

        it( "refuses a damaged or short signature; bytes past the 2144th are not read", () => {
            // the redeemer as raw data: `unlockRedeemer` would not build one with a signature of another length
            const withSignature = ( change: ( s: Bytes ) => Bytes ) => spendTx( {
                inputs: [ K ], outputs: [ keyOut( k1.publicKeyHash ) ],
                redeemers: ( at, s ) => new Map<UTxO, Data>( [ [ K, new DataConstr( 1, [
                    new DataB( change( s ) ), new DataI( at( K ) ), new DataI( 0 ), new DataB( k1.publicKeyHash ),
                ] ) ] ] ),
            } );
            mustAccept( withSignature( s => s ) );
            mustRefuse( withSignature( s => { const bad = s.slice(); bad[ 100 ] ^= 1; return bad; } ) );
            mustRefuse( withSignature( s => { const bad = s.slice(); bad[ SIG_SIZE - 1 ] ^= 0x80; return bad; } ) );
            mustRefuse( withSignature( s => s.slice( 0, SIG_SIZE - 1 ) ) );
            mustRefuse( withSignature( s => s.slice( 1 ) ) );
            mustRefuse( withSignature( () => new Uint8Array( SIG_SIZE ) ) );
            mustRefuse( withSignature( () => new Uint8Array( 0 ) ) );
            mustAccept( withSignature( s => concat( s, Uint8Array.of( 1, 2, 3 ) ) ) );
        } );

        it( "keeps the NFT at its address", () => {
            // to a key address
            mustRefuse( spendTx( { inputs: [ K ], outputs: [ keyOut( k1.publicKeyHash, { address: wallet } ) ] } ) );
            // to the same script with another stake part
            mustRefuse( spendTx( { inputs: [ K ], outputs: [ keyOut( k1.publicKeyHash, { address: otherStake.resolved.address } ) ] } ) );
            // the named output is the vault's, but the NFT went elsewhere
            mustRefuse( spendTx( { inputs: [ K ], outputs: [ keyOut( k1.publicKeyHash, { value: ada( 2 ) } ), new TxOut( { address: wallet, value: keyValue } ) ] } ) );
            // the wrong output is named
            mustRefuse( spendTx( { inputs: [ K ], outputs: [ keyOut( k1.publicKeyHash ), pay( 1 ) ], outIdx: 1 } ) );
        } );

        it( "puts the next key, a new one of 32 bytes, in the datum", () => {
            const tx = { inputs: [ K ] };
            // the datum holds another key than the redeemer says
            mustRefuse( spendTx( { ...tx, outputs: [ keyOut( key( 2 ).publicKeyHash ) ] } ) );
            // the key that is signing
            mustRefuse( spendTx( { ...tx, outputs: [ keyOut( k0.publicKeyHash ) ], nextKeyHash: k0.publicKeyHash } ) );
            // 31 bytes
            const short = k1.publicKeyHash.slice( 0, 31 );
            mustRefuse( spendTx( {
                ...tx, outputs: [ keyOut( short, { datum: new DataConstr( 0, [ new DataB( short ) ] ) } ) ],
                redeemers: ( at, s ) => new Map( [ [ K, new DataConstr( 1, [ new DataB( s ), new DataI( at( K ) ), new DataI( 0 ), new DataB( short ) ] ) as Data ] ] ),
            } ) );
            // no datum, a datum hash, a datum with more in it
            mustRefuse( spendTx( { ...tx, outputs: [ keyOut( k1.publicKeyHash, { datum: null } ) ] } ) );
            mustRefuse( spendTx( { ...tx, outputs: [ keyOut( k1.publicKeyHash, { datum: new Hash32( new Uint8Array( 32 ).fill( 1 ) ) } ) ] } ) );
            mustRefuse( spendTx( { ...tx, outputs: [ keyOut( k1.publicKeyHash, { datum: new DataConstr( 0, [ new DataB( k1.publicKeyHash ), new DataI( 0 ) ] ) } ) ] } ) );
            mustRefuse( spendTx( { ...tx, outputs: [ keyOut( k1.publicKeyHash, { datum: new DataConstr( 1, [ new DataB( k1.publicKeyHash ) ] ) } ) ] } ) );
        } );

        it( "refuses an own index that is another input", () =>
            mustRefuse( spendTx( {
                inputs: [ K, plain ], outputs: [ keyOut( k1.publicKeyHash ) ],
                redeemers: ( at, s ) => new Map<UTxO, Data>( [
                    [ K, unlockRedeemer( s, at( plain ), 0, k1.publicKeyHash ) ],
                    [ plain, allowSpendRedeemer( at( plain ), at( K ) ) ],
                ] ),
            } ) ) );
    } );

    describe( name + ": allowSpend", () => {

        const next = [ keyOut( k1.publicKeyHash ) ];

        it( "spends other UTxOs of the vault along with the key UTxO", () => {
            mustAccept( spendTx( { inputs: [ K, plain ], outputs: next } ) );
            mustAccept( spendTx( { inputs: [ K, plain, first, otherStake ], outputs: [ pay( 20 ), ...next ], outIdx: 1 } ) );
        } );

        it( "whatever their datum: none, the unit, any data, even one that reads as a key", () => {
            mustAccept( spendTx( { inputs: [ K, unitDatum ], outputs: next } ) );
            mustAccept( spendTx( { inputs: [ K, keyShaped ], outputs: next } ) );
            mustAccept( spendTx( { inputs: [ K, first, unitDatum, keyShaped, plain ], outputs: next } ) );
        } );

        it( "not without the key UTxO", () => {
            const alone = ( u: UTxO, keyIdx: ( at: ( u: UTxO ) => number ) => number ) => spendTx( {
                inputs: [ u ], outputs: [ pay( 1 ) ],
                redeemers: at => new Map<UTxO, Data>( [ [ u, allowSpendRedeemer( at( u ), keyIdx( at ) ) ] ] ),
            } );
            for( const u of [ plain, unitDatum, keyShaped ] )
            {
                mustRefuse( alone( u, at => at( u ) ) );
                mustRefuse( alone( u, () => -1 ) );
                mustRefuse( alone( u, () => 1 ) );
            }
            // two deposits vouching for each other
            mustRefuse( spendTx( {
                inputs: [ plain, first ], outputs: [ pay( 1 ) ],
                redeemers: at => new Map<UTxO, Data>( [
                    [ plain, allowSpendRedeemer( at( plain ), at( first ) ) ],
                    [ first, allowSpendRedeemer( at( first ), at( plain ) ) ],
                ] ),
            } ) );
        } );

        it( "the key UTxO cannot allow itself", () => {
            for( const keyIdx of [ 0, -1 ] )
            mustRefuse( spendTx( {
                inputs: [ K ], outputs: [ pay( 1 ) ],
                redeemers: at => new Map<UTxO, Data>( [ [ K, allowSpendRedeemer( at( K ), keyIdx ) ] ] ),
            } ) );
            // nor ride on a deposit
            mustRefuse( spendTx( {
                inputs: [ K, plain ], outputs: [ pay( 1 ) ],
                redeemers: at => new Map<UTxO, Data>( [
                    [ K, allowSpendRedeemer( at( K ), at( plain ) ) ],
                    [ plain, allowSpendRedeemer( at( plain ), at( K ) ) ],
                ] ),
            } ) );
        } );

        it( "refuses an own index that is another input, and a key index that is not the key", () => {
            mustRefuse( spendTx( {
                inputs: [ K, plain, first ], outputs: next,
                redeemers: ( at, s ) => new Map<UTxO, Data>( [
                    [ K, unlockRedeemer( s, at( K ), 0, k1.publicKeyHash ) ],
                    [ plain, allowSpendRedeemer( at( first ), at( K ) ) ],
                    [ first, allowSpendRedeemer( at( first ), at( K ) ) ],
                ] ),
            } ) );
            mustRefuse( spendTx( {
                inputs: [ K, plain, first ], outputs: next,
                redeemers: ( at, s ) => new Map<UTxO, Data>( [
                    [ K, unlockRedeemer( s, at( K ), 0, k1.publicKeyHash ) ],
                    [ plain, allowSpendRedeemer( at( plain ), at( first ) ) ],
                    [ first, allowSpendRedeemer( at( first ), at( K ) ) ],
                ] ),
            } ) );
        } );

        it( "a spend is not a mint: the genesis redeemer opens nothing", () => {
            for( const u of [ plain, unitDatum, K ] )
            mustRefuse( spendTx( {
                inputs: [ u ], outputs: [ pay( 1 ) ],
                redeemers: at => new Map<UTxO, Data>( [ [ u, genesisRedeemer( at( u ), 0 ) ] ] ),
            } ) );
        } );

        it( "the key of ANOTHER vault opens nothing here", () => {
            // the attacker's own vault: same program, their genesis UTxO, their key
            const theirGenesis = utxo( txId( 0xb0 ), 0, keyAddress( 2 ), ada( 100 ) );
            const theirs: Vault = vaultOf( theirGenesis.utxoRef, "testnet", program );
            const theirKey = key( 66 ), theirNext = key( 67 );
            const theirKeyValue = Value.add( ada( 2 ), theirs.keyNft );
            const theirK = utxo( txId( 0x11 ), 0, theirs.address, theirKeyValue, keyDatum( theirKey.publicKeyHash ) );
            const theirNextOut = new TxOut( { address: theirs.address, value: theirKeyValue, datum: keyDatum( theirNext.publicKeyHash ) } );

            const inputs = [ theirK, plain ], outputs = [ theirNextOut, pay( 10, keyAddress( 2 ) ) ];
            const shape = handMadeTx( { inputs, outputs, redeemers: [] } );
            const at = ( u: UTxO ) => inputIndex( shape, u );
            const signature = sign( theirKey.secretKey, vaultMessage( shape.body.inputs, shape.body.outputs ) );
            const tx = handMadeTx( {
                inputs, outputs, scripts: [ theirs.script, vault.script ],
                redeemers: [
                    { tag: TxRedeemerTag.Spend, index: at( theirK ), data: unlockRedeemer( signature, at( theirK ), 0, theirNext.publicKeyHash ) },
                    { tag: TxRedeemerTag.Spend, index: at( plain ), data: allowSpendRedeemer( at( plain ), at( theirK ) ) },
                ],
            } );
            const runs = runScripts( tx );
            assert.ok( runs.find( r => r.index === at( theirK ) )!.ok, "their own vault opens for them" );
            assert.ok( !runs.find( r => r.index === at( plain ) )!.ok, "ours does not" );
        } );
    } );
}
