// ===========================================================================
//  The whole life of a vault, on a real ledger
// ===========================================================================
//
//      npm run e2e                 against the local devnet ( devnet/bootstrap.sh )
//      npm run e2e -- preprod      against preprod, with the wallet in .vault/preprod
//
//      VAULT_SCRIPT=aiken|plinth|int-switch npm run e2e
//                                  the same, with one of the other builds of the
//                                  contract instead of the Pebble one (devnet only)
//
//    1. genesis: mint the key NFT under key 0, publish the script
//    2. deposits: plain payments, with no datum, the unit datum, and a datum
//       that reads as a key
//    3. spend with key 0: pay out, gather the deposits, rotate to key 1
//    4. spend with key 1: pay out, rotate to key 2
//    5. a spend whose collateral is spent before it is sent: the same
//       signature goes on with another collateral
//    6. what the node must refuse: a replayed spend, a spend whose outputs
//       were changed after signing, deposits spent without the key
//
//  On the devnet every budget buildooor computed is also checked against what
//  the node computes for the same transaction.
// ===========================================================================

import { DataConstr, Tx, TxBody, TxOut, TxRedeemer, TxRedeemerTag, Value, type UTxO } from "@harmoniclabs/buildooor";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { awaitTx, type Chain } from "../offchain/src/chain/chain.ts";
import { Devnet } from "../offchain/src/chain/devnet.ts";
import { Koios } from "../offchain/src/chain/koios.ts";
import { readFileSync } from "node:fs";
import { withIntSwitch } from "../bench/int-switch.ts";
import { allowSpendRedeemer, keyDatum, pebbleProgram, programFromCborHex, type VaultProgram } from "../offchain/src/contract.ts";
import { compareInputs } from "../offchain/src/message.ts";
import { VaultSession, unitDatum } from "../offchain/src/session.ts";
import { buildSpend, type SpendResult } from "../offchain/src/tx.ts";
import { toHex } from "../offchain/src/wots.ts";

const ADA = 1_000_000n;
const ROOT = fileURLToPath( new URL( "../", import.meta.url ) );
const target = process.argv[2] ?? "devnet";

const ada = ( lovelaces: bigint ) => ( Number( lovelaces ) / 1e6 ).toFixed( 6 );

/** how a node (or Koios relaying one) words a script that did not return */
const SCRIPT_FAILED = /PlutusFailure|ScriptFailure|ValidationTagMismatch|script.{0,40}fail|evaluation.{0,20}fail/i;

/**
 * Submits a transaction that must not be accepted. `because` is what the
 * node's reason has to mention: a refusal for any other reason (a malformed
 * transaction, say) would prove nothing about the script.
 */
async function mustBeRefused( label: string, chain: Chain, tx: Tx, because: RegExp ): Promise<void>
{
    let why: string;
    try { await chain.submit( tx ); throw undefined; }
    catch( e ) {
        if( e === undefined ) throw new Error( `${label}: the node ACCEPTED it` );
        why = String( ( e as Error ).message ).replace( /\s+/g, " " );
    }
    const reason = because.exec( why )?.[0];
    if( reason === undefined ) throw new Error( `${label}: refused, but not for the expected reason:\n${why}` );
    if( process.env.E2E_VERBOSE ) console.log( "      " + why.slice( 0, 600 ) );
    console.log( `   ${label}: refused by the node (${reason})` );
}

function report( label: string, s: SpendResult & { txHash: string } ): void
{
    console.log( `   ${label}: ${s.txHash}` );
    console.log( `      fee ${ada( s.fee )} ada, ${s.tx.toCborBytes().length} bytes, ${s.tx.body.inputs.length} inputs` );
    console.log( `      signature: ${s.chainSteps} chain steps (allowance ${s.maxChainSteps}, ${s.tries} message${s.tries === 1 ? "" : "s"} tried)` );
    s.spent.forEach( ( b, i ) => console.log(
        `      input ${i} ${i === s.keyInputIdx ? "unlock    " : "allowSpend"}  ${b.cpu} cpu  ${b.mem} mem` +
        ( i === s.keyInputIdx ? `   (declared ${s.declared[i].cpu} / ${s.declared[i].mem})` : "" )
    ) );
}

/** the build of the contract to run: Pebble's unless `VAULT_SCRIPT` names another */
function program(): { name: string, program: VaultProgram }
{
    const which = process.env.VAULT_SCRIPT ?? "pebble";
    switch( which )
    {
        case "pebble": return { name: "Pebble", program: pebbleProgram() };
        case "int-switch": return { name: "Pebble, walk patched into one case", program: { flat: withIntSwitch( pebbleProgram().flat ), paramAs: "data" } };
        case "aiken": {
            const { validators } = JSON.parse( readFileSync( join( ROOT, "onchain/aiken/plutus.json" ), "utf8" ) );
            return { name: "Aiken", program: programFromCborHex( validators[0].compiledCode ) };
        }
        case "plinth": return {
            name: "Plinth",
            program: programFromCborHex( readFileSync( join( ROOT, "onchain/plutus/out/winternitz_vault.hex" ), "utf8" ).trim() ),
        };
        default: throw new Error( "VAULT_SCRIPT must be pebble, aiken, plinth or int-switch" );
    }
}

async function main(): Promise<void>
{
    const script = program();
    if( target !== "devnet" && script.name !== "Pebble" ) throw new Error( "only the Pebble contract goes to a public network" );
    const devnet = target === "devnet" ? new Devnet() : undefined;
    const chain: Chain = devnet ?? new Koios( { network: target as "preprod" } );
    const home = devnet
        ? join( ROOT, ".vault", `devnet-${Date.now()}` )      // a fresh vault every run
        : join( ROOT, ".vault", target );
    const session = VaultSession.open( chain, home, "testnet", script.program );
    const { wallet } = session;

    console.log( `Winternitz vault (${script.name}), end to end on ${chain.name}` );
    console.log( `   files   ${home}` );
    console.log( `   wallet  ${wallet.address.toString()}` );

    // ---- funds ----------------------------------------------------------------
    if( devnet )
    {
        const hash = await devnet.fund( [
            { address: wallet.address, lovelaces: 1000n * ADA },
            { address: wallet.address, lovelaces: 10n * ADA },     // collateral
        ] );
        await awaitTx( chain, hash, wallet.address );
    }
    const funds = ( await chain.utxosAt( wallet.address ) ).reduce( ( sum, u ) => sum + u.resolved.value.lovelaces, 0n );
    if( funds < 300n * ADA ) throw new Error( `the wallet holds ${ada( funds )} ada; this run needs 300: fund ${wallet.address.toString()}` );

    // ---- 1. genesis -------------------------------------------------------------
    console.log( "\n1. genesis" );
    const genesis = session.hasVault ? undefined : await session.genesis();
    const vault = session.vault;
    if( genesis ) console.log( `   ${genesis.txHash}  (fee ${ada( genesis.tx.body.fee )} ada, ${genesis.tx.toCborBytes().length} bytes)` );
    console.log( `   vault   ${vault.address.toString()}` );
    console.log( `   script  ${vault.hash.toString()}  (${vault.script.bytes.length} bytes)` );
    let status = await session.status();
    console.log( `   key ${status.keyIndex}: ${toHex( status.key.keyHash )}` );

    // ---- 2. deposits ------------------------------------------------------------
    console.log( "\n2. deposits: plain payments to the address" );
    console.log( `   no datum            ${await session.deposit( 100n * ADA )}` );
    console.log( `   the unit datum      ${await session.deposit( 50n * ADA, unitDatum() )}` );
    console.log( `   a datum like a key  ${await session.deposit( 25n * ADA, keyDatum( new Uint8Array( 32 ).fill( 9 ) ) )}` );
    status = await session.status();
    console.log( `   the vault holds ${ada( status.lovelaces )} ada in ${status.deposits.length + 1} UTxOs` );

    // ---- 3. spend with key 0 ----------------------------------------------------
    console.log( "\n3. spend: key 0 signs, key 1 takes over" );
    const first = await session.spend( [ { address: wallet.address, lovelaces: 30n * ADA } ] );
    report( "pay 30 ada, gather 3 deposits", first );
    status = await session.status();
    console.log( `   now key ${status.keyIndex}: ${toHex( status.key.keyHash )}; the vault holds ${ada( status.lovelaces )} ada in ${status.deposits.length + 1} UTxO` );
    if( status.keyIndex !== first.keyIndex + 1 ) throw new Error( "the key did not rotate" );

    // ---- 4. spend with key 1 ----------------------------------------------------
    console.log( "\n4. spend: key 1 signs, key 2 takes over" );
    await session.deposit( 10n * ADA );
    const second = await session.spend( [
        { address: wallet.address, lovelaces: 5n * ADA },
        { address: wallet.address, lovelaces: 7n * ADA, datum: new DataConstr( 0, [] ) },
    ] );
    report( "two payments, one deposit", second );
    status = await session.status();
    console.log( `   now key ${status.keyIndex}: ${toHex( status.key.keyHash )}; the vault holds ${ada( status.lovelaces )} ada` );
    if( status.keyIndex !== second.keyIndex + 1 ) throw new Error( "the key did not rotate" );

    // ---- 5. a spend that outlives its collateral ------------------------------------
    console.log( "\n5. spend: signed by key 2, its collateral spent before it is sent" );
    const prepared = await session.spend( [ { address: wallet.address, lovelaces: 2n * ADA } ], { submit: false } );
    console.log( `   signed and kept, not sent: ${prepared.txHash}` );
    // a deposit takes every UTxO of the wallet as input, the collateral with them
    await session.deposit( 15n * ADA );
    await mustBeRefused( "the spend as signed", chain, prepared.tx, /collateral|BadInputsUTxO|NoCollateral|InsufficientCollateral/i );
    const resent = await session.resubmit();
    console.log( `   the same signature, another collateral: ${resent}` );
    status = await session.status();
    if( status.keyIndex !== prepared.keyIndex + 1 ) throw new Error( "the key did not rotate" );
    console.log( `   now key ${status.keyIndex}; the 15 ada deposited meanwhile are still there, under the new key: ${status.deposits.length} deposit` );

    // ---- 6. what must not work ----------------------------------------------------
    console.log( "\n6. what the node must refuse" );
    const txBuilder = await chain.txBuilder();

    // the first spend again: its signature is public by now
    await mustBeRefused( "the first spend, submitted again", chain, first.tx, /BadInputsUTxO|inputs are spent|already been included/i );

    // a spend the current key really signed, with one lovelace moved between two outputs afterwards
    await session.deposit( 20n * ADA );
    await session.deposit( 21n * ADA );
    status = await session.status();
    const collateral = ( await chain.utxosAt( wallet.address ) )
        .filter( u => Value.isAdaOnly( u.resolved.value ) && u.resolved.value.lovelaces >= 5n * ADA )
        .sort( ( a, b ) => Number( a.resolved.value.lovelaces - b.resolved.value.lovelaces ) )[0];
    const honest = buildSpend( txBuilder, {
        vault, keyUtxo: status.key.utxo, deposits: status.deposits,
        // signs without recording: this transaction is tampered with below and never becomes valid
        signer: session.keychain.unsafeSigner( status.keyIndex ),
        nextKeyHash: session.keychain.keyHash( status.keyIndex + 1 ),
        outputs: [ new TxOut( { address: wallet.address, value: Value.lovelaces( 3n * ADA ) } ) ],
        scriptUtxo: status.scriptUtxo, collateral,
    } );
    const [ payment, nextKey ] = honest.tx.body.outputs;
    const tampered = new Tx( {
        ...honest.tx,
        body: new TxBody( {
            ...honest.tx.body,
            outputs: [
                new TxOut( { address: payment.address, value: Value.add( payment.value, Value.lovelaces( 1n ) ) } ),
                new TxOut( { address: nextKey.address, value: Value.sub( nextKey.value, Value.lovelaces( 1n ) ), datum: nextKey.datum } ),
            ],
        } ),
    } );
    tampered.signWith( wallet.prv );
    await mustBeRefused( "a signed spend with one lovelace moved", chain, tampered, SCRIPT_FAILED );

    // deposits, taken without the key UTxO: one that points at itself, two that point at each other
    const [ deposit, another ]: UTxO[] = status.deposits;
    for( const [ label, other ] of [ [ "a deposit that allows itself", undefined ], [ "two deposits that allow each other", another ] ] as const )
    {
        const inputs = [ deposit, ...( other ? [ other ] : [] ) ].sort( compareInputs );
        const at = ( u: UTxO ) => inputs.indexOf( u );
        /** each names, as the key UTxO, the other one (or itself) */
        const redeemer = ( utxo: UTxO ) => allowSpendRedeemer( at( utxo ), at( other === undefined || utxo === other ? deposit : other ) );
        const draft = txBuilder.buildSync( {
            inputs: inputs.map( utxo => ( { utxo, inputScript: { script: vault.script, redeemer: redeemer( utxo ) } } ) ),
            collaterals: [ collateral ],
            changeAddress: wallet.address,
        }, { onScriptInvalid: () => {} } );
        // the node would reject a budget of zero before running anything: declare a generous one
        const theft = txBuilder.overrideTxRedeemers( draft, inputs.map( ( utxo, i ) => new TxRedeemer( {
            tag: TxRedeemerTag.Spend, index: i,
            data: redeemer( utxo ),
            execUnits: draft.witnesses.redeemers![i].execUnits,
        } ) ) );
        theft.signWith( wallet.prv );
        await mustBeRefused( label, chain, theft, SCRIPT_FAILED );
    }

    // ---- the node's own arithmetic ------------------------------------------------
    if( devnet )
    {
        console.log( "\n7. budgets: buildooor's against the node's" );
        // the honest spend above was never submitted and is still valid: ask the node what it costs
        honest.tx.signWith( wallet.prv );
        const theirs = devnet.scriptCosts( honest.tx );
        const ours = honest.spent.slice().sort( ( a, b ) => Number( a.cpu - b.cpu ) );
        let same = theirs.length === ours.length;
        theirs.forEach( ( t, i ) => {
            const eq = t.cpu === ours[i]?.cpu && t.mem === ours[i]?.mem;
            same &&= eq;
            console.log( `   node ${t.cpu} cpu / ${t.mem} mem   buildooor ${ours[i]?.cpu} / ${ours[i]?.mem}   ${eq ? "equal" : "DIFFERENT"}` );
        } );
        if( !same ) throw new Error( "buildooor and the node disagree on what the scripts cost" );
    }

    console.log( `\nend to end on ${chain.name}: PASS` );
}

main().catch( e => { console.error( "\nFAILED:", e ); process.exit( 1 ); } );
