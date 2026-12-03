// ===========================================================================
//  A vault from the command line
// ===========================================================================
//
//      npm run vault -- <command> [options]
//
//      init                          make the wallet key and the master seed; print what to fund
//      genesis [--no-script]         create the vault (mint its key NFT, publish its script)
//      status                        what the vault holds, and which key is current
//      deposit <ada> [--unit-datum]  pay into the vault from the wallet
//      spend <address> <ada> [...]   pay out of the vault: the current key signs, the next takes over
//      resubmit                      send again the spend the current key already signed
//
//      --network preprod|devnet      default preprod (through Koios: no key needed)
//      --home <dir>                  default .vault/<network>
//
//  Preprod can also be reached through Blockfrost: set BLOCKFROST_PROJECT_ID
//  (or BLOCKFROST_URL for a proxy) and it is used instead of Koios.
// ===========================================================================

import { Address } from "@harmoniclabs/buildooor";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Blockfrost } from "../offchain/src/chain/blockfrost.ts";
import type { Chain } from "../offchain/src/chain/chain.ts";
import { Devnet } from "../offchain/src/chain/devnet.ts";
import { Koios } from "../offchain/src/chain/koios.ts";
import { VaultSession, unitDatum, type Payment } from "../offchain/src/session.ts";
import { toHex } from "../offchain/src/wots.ts";

const ROOT = fileURLToPath( new URL( "../", import.meta.url ) );

function usage( problem?: string ): never
{
    if( problem ) console.error( "error: " + problem + "\n" );
    console.error( [
        "usage: npm run vault -- <command> [options]",
        "",
        "  init                          make the wallet key and the master seed; print what to fund",
        "  genesis [--no-script]         create the vault (mint its key NFT, publish its script)",
        "  status                        what the vault holds, and which key is current",
        "  deposit <ada> [--unit-datum]  pay into the vault from the wallet",
        "  spend <address> <ada> [...]   pay out of the vault: the current key signs, the next takes over",
        "  resubmit                      send again the spend the current key already signed",
        "",
        "  --network preprod|devnet      default preprod",
        "  --home <dir>                  default .vault/<network>",
    ].join( "\n" ) );
    process.exit( problem ? 2 : 0 );
}

/** takes `--name value` out of the arguments */
function option( args: string[], name: string ): string | undefined
{
    const at = args.indexOf( name );
    if( at < 0 ) return undefined;
    const [ , value ] = args.splice( at, 2 );
    if( value === undefined ) usage( name + " needs a value" );
    return value;
}

/** takes `--name` out of the arguments */
function flag( args: string[], name: string ): boolean
{
    const at = args.indexOf( name );
    if( at < 0 ) return false;
    args.splice( at, 1 );
    return true;
}

function lovelaces( amount: string ): bigint
{
    if( !/^\d+(\.\d{1,6})?$/.test( amount ) ) usage( `not an amount of ada: ${amount}` );
    const [ whole, fraction = "" ] = amount.split( "." );
    return BigInt( whole ) * 1_000_000n + BigInt( fraction.padEnd( 6, "0" ) );
}

const ada = ( n: bigint ) => `${n / 1_000_000n}.${String( n % 1_000_000n ).padStart( 6, "0" )} ada`;

function chainOf( network: string ): Chain
{
    if( network === "devnet" ) return new Devnet();
    if( network !== "preprod" && network !== "preview" && network !== "mainnet" ) usage( "unknown network: " + network );
    if( network === "mainnet" )
    usage( "this has run on a devnet and on preprod only, and has not been audited: it will not touch mainnet" );
    return process.env.BLOCKFROST_PROJECT_ID || process.env.BLOCKFROST_URL
        ? new Blockfrost( { network } )
        : new Koios( { network } );
}

async function main(): Promise<void>
{
    const args = process.argv.slice( 2 );
    const network = option( args, "--network" ) ?? "preprod";
    const home = option( args, "--home" ) ?? join( ROOT, ".vault", network );
    const [ command, ...rest ] = args;
    if( command === undefined || command === "help" || command === "--help" ) usage();

    const chain = chainOf( network );
    const session = VaultSession.open( chain, home );
    const { wallet } = session;
    const walletLovelaces = async () =>
        ( await chain.utxosAt( wallet.address ) ).reduce( ( sum, u ) => sum + u.resolved.value.lovelaces, 0n );

    switch( command )
    {
        case "init": {
            console.log( `files    ${home}` );
            console.log( `         wallet.skey   an ordinary key: fees for the genesis, collateral for spends` );
            console.log( `         master.seed   every Winternitz key of the vault: BACK IT UP, and never copy a ledger.json without it` );
            console.log( `wallet   ${wallet.address.toString()}` );
            console.log( `         holds ${ada( await walletLovelaces() )}; send it about 20 ada (${chain.name} faucet) before \`genesis\`` );
            if( session.hasVault ) console.log( `vault    ${session.vault.address.toString()}` );
            return;
        }

        case "genesis": {
            const publishScript = !flag( rest, "--no-script" );
            const { vault, txHash, tx } = await session.genesis( { publishScript } );
            console.log( `genesis  ${txHash}  (fee ${ada( tx.body.fee )})` );
            console.log( `vault    ${vault.address.toString()}` );
            console.log( `script   ${vault.hash.toString()}  (${vault.script.bytes.length} bytes${publishScript ? ", published in a UTxO of the vault" : ""})` );
            console.log( `key 0    ${toHex( session.keychain.keyHash( 0 ) )}` );
            console.log( "fund it by paying to the vault address, from any wallet, with no datum needed" );
            return;
        }

        case "status": {
            const s = await session.status();
            console.log( `vault    ${s.vault.address.toString()}` );
            console.log( `holds    ${ada( s.lovelaces )} in ${s.deposits.length + 1} UTxO${s.deposits.length ? "s" : ""}` );
            console.log( `         key UTxO  ${s.key.utxo.utxoRef.toString()}  ${ada( s.key.utxo.resolved.value.lovelaces )}` );
            for( const d of s.deposits ) console.log( `         deposit   ${d.utxoRef.toString()}  ${ada( d.resolved.value.lovelaces )}` );
            if( s.scriptUtxo ) console.log( `script   ${s.scriptUtxo.utxoRef.toString()}  (${ada( s.scriptUtxo.resolved.value.lovelaces )} kept with it)` );
            console.log( `key ${s.keyIndex}    ${toHex( s.key.keyHash )}` + ( s.keySigned ? "  HAS SIGNED: its spend is not on chain yet (`resubmit`)" : "" ) );
            console.log( `wallet   ${wallet.address.toString()}  ${ada( await walletLovelaces() )}` );
            return;
        }

        case "deposit": {
            const withUnitDatum = flag( rest, "--unit-datum" );
            if( rest.length !== 1 ) usage( "deposit <ada>" );
            const txHash = await session.deposit( lovelaces( rest[0] ), withUnitDatum ? unitDatum() : undefined );
            console.log( `deposit  ${txHash}` );
            return;
        }

        case "spend": {
            if( rest.length === 0 || rest.length % 2 !== 0 ) usage( "spend <address> <ada> [<address> <ada> ...]" );
            const payments: Payment[] = [];
            for( let i = 0; i < rest.length; i += 2 )
            payments.push( { address: Address.fromString( rest[i] ), lovelaces: lovelaces( rest[ i + 1 ] ) } );

            const s = await session.spend( payments );
            console.log( `spend    ${s.txHash}` );
            console.log( `         fee ${ada( s.fee )}, ${s.tx.toCborBytes().length} bytes, ${s.tx.body.inputs.length} input${s.tx.body.inputs.length === 1 ? "" : "s"}` );
            console.log( `         signature of ${s.chainSteps} chain steps (allowance ${s.maxChainSteps}, ${s.tries} message${s.tries === 1 ? "" : "s"} tried)` );
            console.log( `key ${s.keyIndex} has signed and is spent; key ${s.keyIndex + 1} is current: ${toHex( session.keychain.keyHash( s.keyIndex + 1 ) )}` );
            return;
        }

        case "resubmit": {
            console.log( `resubmit ${await session.resubmit()}` );
            return;
        }

        default: usage( "unknown command: " + command );
    }
}

main().catch( e => { console.error( "error: " + ( e as Error ).message ); process.exit( 1 ); } );
