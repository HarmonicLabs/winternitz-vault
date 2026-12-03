// ===========================================================================
//  Pebble, Aiken, Plinth: the same vault, the same transactions, measured
// ===========================================================================
//
//      npm run bench
//
//  The three scripts take the same parameter, datum and redeemers, so the
//  transactions below are built for each of them by the same code
//  ( offchain/src/tx.ts ) and differ only in the script. They are evaluated by
//  the machine buildooor builds transactions with, under preprod's protocol
//  parameters; `npm run e2e` checks that machine against a node, to the unit.
//
//  A signature costs more or less to check depending on the message, and the
//  message depends on the script (its hash is in the addresses). To compare
//  like with like every `unlock` is reported for the SAME number of chain
//  steps, 405: the spend builder's default allowance. That is exact, not an
//  estimate: the verifier's cost is linear in the steps, and the builder
//  declares, and pays for, precisely this budget.
// ===========================================================================

import { ExBudget, TxOut, UTxO, type Tx, type TxBuilder } from "@harmoniclabs/buildooor";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PEBBLE_FLAT, pebbleProgram, programFromCborHex, type VaultProgram } from "../offchain/src/contract.ts";
import { VaultKeychain } from "../offchain/src/keychain.ts";
import { buildGenesis, buildSpend, scriptFee } from "../offchain/src/tx.ts";
import { ada, keyAddress, newTxBuilder, txId, utxo } from "../test/harness.ts";
import { withIntSwitch } from "./int-switch.ts";

const CHAIN_STEPS = 405;
const root = ( path: string ) => fileURLToPath( new URL( "../" + path, import.meta.url ) );

interface Implementation { name: string; compiler: string; program: VaultProgram }

function version( command: string, args: string[], pick: RegExp ): string
{
    try { return pick.exec( execFileSync( command, args, { encoding: "utf8", stdio: [ "ignore", "pipe", "pipe" ] } ) )?.[1] ?? "?"; }
    catch { return "?"; }
}

function implementations(): Implementation[]
{
    const found: Implementation[] = [];
    if( existsSync( PEBBLE_FLAT ) ) found.push( {
        name: "Pebble",
        compiler: "pebble " + JSON.parse( readFileSync( root( "node_modules/@harmoniclabs/pebble/package.json" ), "utf8" ) ).version,
        program: pebbleProgram(),
    } );
    const blueprint = root( "onchain/aiken/plutus.json" );
    if( existsSync( blueprint ) )
    {
        const { preamble, validators } = JSON.parse( readFileSync( blueprint, "utf8" ) );
        found.push( {
            name: "Aiken",
            compiler: "aiken " + String( preamble.compiler.version ).replace( /^v/, "" ).replace( /\+.*$/, "" ),
            program: programFromCborHex( validators[0].compiledCode ),
        } );
    }
    const plinth = root( "onchain/plutus/out/winternitz_vault.hex" );
    if( existsSync( plinth ) )
    {
        // the Plinth compiler is the plutus-tx-plugin package: its version is pinned in cabal.project
        const pinned = /plutus-tx-plugin\s*==\s*([\d.]+)/.exec( readFileSync( root( "onchain/plutus/cabal.project" ), "utf8" ) );
        found.push( {
            name: "Plinth",
            compiler: "plutus-tx-plugin " + ( pinned?.[1] ?? "?" ),
            program: programFromCborHex( readFileSync( plinth, "utf8" ).trim() ),
        } );
    }
    return found;
}

interface Measured {
    name: string;
    compiler: string;
    /** bytes of the script as it sits on chain, the genesis UTxO applied */
    scriptBytes: number;
    genesis: { budget: ExBudget, fee: bigint, txBytes: number };
    /** one chain step of the verifier */
    perChainStep: ExBudget;
    /** `unlock` at CHAIN_STEPS steps, key UTxO alone, one payment */
    unlock: ExBudget;
    /** `unlock` with no chain steps at all: everything that is not hashing chains */
    unlockBase: ExBudget;
    /** one `allowSpend` */
    allowSpend: ExBudget;
    /** whole transactions, script referenced, at preprod's prices */
    spend: { inputs: number, fee: bigint, txBytes: number, cpu: bigint, mem: bigint }[];
}

const sum = ( budgets: readonly ExBudget[] ) => budgets.reduce(
    ( acc, b ) => new ExBudget( { cpu: acc.cpu + b.cpu, mem: acc.mem + b.mem } ),
    new ExBudget( { cpu: 0, mem: 0 } )
);

function measure( txBuilder: TxBuilder, impl: Implementation ): Measured
{
    const wallet = keyAddress( 1 );
    const walletUtxos = [ utxo( txId( 0xaa ), 0, wallet, ada( 500 ) ), utxo( txId( 0xab ), 1, wallet, ada( 20 ) ) ];
    const collateral = utxo( txId( 0xdd ), 0, wallet, ada( 5 ) );
    const keychain = new VaultKeychain( new Uint8Array( 32 ).fill( 7 ) );
    const outputsOf = ( tx: Tx ): UTxO[] => tx.body.outputs.map( ( resolved, index ) =>
        new UTxO( { utxoRef: { id: tx.hash.toString(), index }, resolved } ) );

    const genesis = buildGenesis( txBuilder, {
        walletUtxos, changeAddress: wallet, firstKeyHash: keychain.keyHash( 0 ),
        keyUtxoLovelaces: 100_000_000n, program: impl.program,
    } );
    const { vault } = genesis;
    const [ keyUtxo, scriptUtxo ] = outputsOf( genesis.tx );
    const deposit = ( n: number ) => utxo( txId( 0xc0 + n ), n, vault.address, ada( 10 ) );
    const payment = new TxOut( { address: keyAddress( 9 ), value: ada( 30 ) } );

    const spends = [ 0, 1, 5 ].map( deposits => buildSpend( txBuilder, {
        vault, keyUtxo, scriptUtxo, collateral,
        deposits: Array.from( { length: deposits }, ( _, i ) => deposit( i ) ),
        signer: keychain.unsafeSigner( 0 ),
        nextKeyHash: keychain.keyHash( 1 ),
        outputs: [ payment ],
        maxChainSteps: CHAIN_STEPS,
    } ) );
    for( const s of spends ) if( !txBuilder.validatePhaseTwo( s.tx ) ) throw new Error( impl.name + ": an invalid spend" );

    const alone = spends[0], withOne = spends[1];
    const unlock = alone.declared[ alone.keyInputIdx ];
    const steps = BigInt( CHAIN_STEPS );
    return {
        name: impl.name,
        compiler: impl.compiler,
        scriptBytes: vault.script.bytes.length,
        genesis: {
            budget: sum( genesis.tx.witnesses.redeemers!.map( r => r.execUnits ) ),
            fee: genesis.tx.body.fee,
            txBytes: genesis.tx.toCborBytes().length,
        },
        perChainStep: alone.perChainStep,
        unlock,
        unlockBase: new ExBudget( {
            cpu: unlock.cpu - steps * alone.perChainStep.cpu,
            mem: unlock.mem - steps * alone.perChainStep.mem,
        } ),
        allowSpend: withOne.declared[ 1 - withOne.keyInputIdx ],
        spend: spends.map( s => ( {
            inputs: s.tx.body.inputs.length,
            fee: s.fee,
            txBytes: s.tx.toCborBytes().length,
            cpu: sum( s.declared ).cpu,
            mem: sum( s.declared ).mem,
        } ) ),
    };
}

// ---- report -------------------------------------------------------------------

const n = ( x: bigint | number ) => x.toLocaleString( "en-US" );
const vs = ( x: bigint | number, base: bigint | number ) => {
    const ratio = Number( x ) / Number( base );
    return ratio === 1 ? "" : ` (${ratio > 1 ? "+" : "−"}${( Math.abs( ratio - 1 ) * 100 ).toFixed( 1 )}%)`;
};

function table( header: string[], rows: string[][] ): string
{
    return [
        "| " + header.join( " | " ) + " |",
        "|" + header.map( ( _, i ) => i === 0 ? "---" : "---:" ).join( "|" ) + "|",
        ...rows.map( r => "| " + r.join( " | " ) + " |" ),
    ].join( "\n" );
}

function report( txBuilder: TxBuilder, all: Measured[] ): string
{
    const ref = all[0];
    const cols = [ "", ...all.map( m => `${m.name}<br>${m.compiler}` ) ];
    const row = ( label: string, pick: ( m: Measured ) => bigint | number, unit = "" ) =>
        [ label, ...all.map( m => n( pick( m ) ) + unit + vs( pick( m ), pick( ref ) ) ) ];
    const lovelaces = ( b: ExBudget ) => scriptFee( txBuilder, [ b ] );

    const out: string[] = [];
    out.push( "### Script", "" );
    out.push( table( cols, [
        row( "size on chain (bytes)", m => m.scriptBytes ),
        row( "fee to reference it, per transaction (lovelace)", m => BigInt( m.scriptBytes + 10 ) * 15n ),
    ] ), "" );

    out.push( `### \`unlock\`: one signature of ${CHAIN_STEPS} chain steps, key UTxO alone, one payment`, "" );
    out.push( table( cols, [
        row( "CPU steps", m => m.unlock.cpu ),
        row( "memory units", m => m.unlock.mem ),
        row( "execution fee (lovelace)", m => lovelaces( m.unlock ) ),
        row( "— of which fixed: CPU", m => m.unlockBase.cpu ),
        row( "— of which fixed: memory", m => m.unlockBase.mem ),
        row( "— per chain step: CPU", m => m.perChainStep.cpu ),
        row( "— per chain step: memory", m => m.perChainStep.mem ),
    ] ), "" );

    out.push( "### `allowSpend`: each further UTxO of the vault in the same transaction", "" );
    out.push( table( cols, [
        row( "CPU steps", m => m.allowSpend.cpu ),
        row( "memory units", m => m.allowSpend.mem ),
        row( "execution fee (lovelace)", m => lovelaces( m.allowSpend ) ),
    ] ), "" );

    out.push( "### `genesis`: minting the key NFT", "" );
    out.push( table( cols, [
        row( "CPU steps", m => m.genesis.budget.cpu ),
        row( "memory units", m => m.genesis.budget.mem ),
        row( "transaction fee (lovelace)", m => m.genesis.fee ),
    ] ), "" );

    out.push( "### Whole spend transactions (script referenced, preprod prices)", "" );
    out.push( table( cols, ref.spend.flatMap( ( s, i ) => [
        row( `${s.inputs} input${s.inputs === 1 ? "" : "s"}: fee (lovelace)`, m => m.spend[i].fee ),
        row( `${s.inputs} input${s.inputs === 1 ? "" : "s"}: transaction size (bytes)`, m => m.spend[i].txBytes ),
    ] ) ), "" );
    return out.join( "\n" );
}

/**
 * An experiment, not an implementation: the Pebble contract with its digit
 * dispatch patched into one UPLC `case` on the integer ( bench/int-switch.ts ).
 */
function intSwitchExperiment( txBuilder: TxBuilder, pebble: Measured ): string
{
    const patched = measure( txBuilder, {
        name: "Pebble, `walk` as one `case`",
        compiler: "patched UPLC",
        program: { flat: withIntSwitch( pebbleProgram().flat ), paramAs: "data" },
    } );
    const lovelaces = ( b: ExBudget ) => scriptFee( txBuilder, [ b ] );
    const row = ( label: string, pick: ( m: Measured ) => bigint | number ) =>
        [ label, n( pick( pebble ) ), n( pick( patched ) ) + vs( pick( patched ), pick( pebble ) ) ];
    return [
        "### Experiment: what an integer `switch` would be worth to Pebble",
        "",
        "Pebble 0.6.1 can only branch on an integer by comparing it, so the verifier picks",
        "how many times to hash with a tree of four comparisons per digit. UPLC can `case`",
        "on an integer directly. Below, the compiled Pebble contract as it is, and with that",
        "tree replaced by one `case` of sixteen branches (`bench/int-switch.ts`); the patched",
        "script passes the same conformance suite. The patch leaves the fifteen now unused",
        "comparison closures in the script, so a compiler doing this natively would save a",
        "little more in size and at start-up.",
        "",
        table( [ "", "Pebble 0.6.1", "with `walk` as one `case`" ], [
            row( "script size (bytes)", m => m.scriptBytes ),
            row( `\`unlock\`, ${CHAIN_STEPS} chain steps: CPU steps`, m => m.unlock.cpu ),
            row( `\`unlock\`, ${CHAIN_STEPS} chain steps: memory units`, m => m.unlock.mem ),
            row( "`unlock`: execution fee (lovelace)", m => lovelaces( m.unlock ) ),
            row( "spend, key UTxO alone: fee (lovelace)", m => m.spend[0].fee ),
        ] ),
        "",
    ].join( "\n" );
}

const txBuilder = newTxBuilder();
const found = implementations();
if( found.length === 0 ) throw new Error( "nothing to measure: build the scripts first (npm run build)" );
const all = found.map( impl => measure( txBuilder, impl ) );
const pebble = all.find( m => m.name === "Pebble" );
const text = report( txBuilder, all ) + ( pebble ? "\n" + intSwitchExperiment( txBuilder, pebble ) : "" );
console.log( text );

writeFileSync( root( "bench/results.md" ), text + "\n" );
writeFileSync( root( "bench/results.json" ), JSON.stringify(
    all, ( _, v ) => typeof v === "bigint" ? v.toString() : v instanceof ExBudget ? { cpu: v.cpu.toString(), mem: v.mem.toString() } : v, 2
) + "\n" );
console.log( "\nwritten: bench/results.md, bench/results.json" );
// versions of the tools on PATH, for the record
console.log( "tools:", version( "node", [ "--version" ], /(v[\d.]+)/ ), "| cardano-node", version( "cardano-node", [ "--version" ], /cardano-node ([\d.]+)/ ) );
