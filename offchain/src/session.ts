// ===========================================================================
//  A vault and what its owner keeps on disk
// ===========================================================================
//
//  Everything the owner of a vault needs is in one directory:
//
//      wallet.skey    an ordinary Ed25519 key: pays for the genesis and puts
//                     up the collateral of each spend. It has no say over
//                     what the vault holds.
//      master.seed    32 bytes: every Winternitz key of the vault, in order.
//                     Key 0 is the genesis key, and key i + 1 follows key i.
//      vault.json     which vault this is: its genesis UTxO, and its script.
//                     A vault is the script it was created with, so that is
//                     what is loaded, whatever the contract has become since.
//      ledger.json    which keys have signed, and what (see keychain.ts).
//      signed/        every spend transaction, written BEFORE it is submitted.
//
//  The last two are what make a one-time key safe to use from a script that
//  can be interrupted: a key that signed is on record before its signature
//  leaves the process, and the signed transaction is there to submit again.
// ===========================================================================

import {
    Address, DataConstr, Script, Tx, TxOut, TxOutRef, Value,
    type Data, type NetworkT, type UTxO,
} from "@harmoniclabs/buildooor";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { awaitTx, type Chain } from "./chain/chain.ts";
import {
    findKeyUtxo, holdsKeyNft, pebbleProgram, vaultOf, vaultOfScript,
    type KeyUtxo, type Vault, type VaultProgram,
} from "./contract.ts";
import { KeyLedger, VaultKeychain } from "./keychain.ts";
import { buildGenesis, buildSpend, withCollateral, type SpendResult } from "./tx.ts";
import { loadOrCreateWallet, type Wallet } from "./wallet.ts";
import { fromHex, toHex } from "./wots.ts";

/** how many keys past the last one known to look at, to find the vault's current key */
const KEY_SEARCH_WINDOW = 64;

export interface VaultStatus {
    vault: Vault;
    /** the UTxO holding the NFT and the current key hash */
    key: KeyUtxo;
    /** which key of the keychain is current */
    keyIndex: number;
    /** true if the current key has already signed: its spend is waiting to confirm */
    keySigned: boolean;
    /** the UTxO holding the script for spends to reference, if one was published */
    scriptUtxo: UTxO | undefined;
    /** every other UTxO of the vault */
    deposits: UTxO[];
    /** lovelaces in the key UTxO and the deposits */
    lovelaces: bigint;
}

export interface Payment { address: Address | string; lovelaces: bigint; datum?: Data }

export class VaultSession
{
    readonly wallet: Wallet;
    readonly keychain: VaultKeychain;
    readonly ledger: KeyLedger;
    private _vault: Vault | undefined;

    private constructor(
        readonly chain: Chain,
        readonly home: string,
        readonly network: NetworkT,
        readonly program: VaultProgram
    ) {
        mkdirSync( join( home, "signed" ), { recursive: true } );
        this.wallet = loadOrCreateWallet( join( home, "wallet.skey" ), network );

        const seedFile = join( home, "master.seed" );
        if( !existsSync( seedFile ) )
        writeFileSync( seedFile, toHex( VaultKeychain.generate().masterSeed ) + "\n", { mode: 0o600 } );
        this.keychain = new VaultKeychain( fromHex( readFileSync( seedFile, "utf8" ).trim() ) );

        this.ledger = KeyLedger.open( join( home, "ledger.json" ) );

        const vaultFile = join( home, "vault.json" );
        if( existsSync( vaultFile ) )
        {
            const saved = JSON.parse( readFileSync( vaultFile, "utf8" ) ) as { genesisUtxoRef: string, scriptHash: string, script?: string };
            const [ id, index ] = saved.genesisUtxoRef.split( "#" );
            const genesisUtxoRef = new TxOutRef( { id, index: Number( index ) } );
            // the script the vault was created with; a file from before it was kept can only be derived again
            const vault = saved.script !== undefined
                ? vaultOfScript( genesisUtxoRef, Script.plutusV3( fromHex( saved.script ) ), network )
                : vaultOf( genesisUtxoRef, network, program );
            if( vault.hash.toString() !== saved.scriptHash )
            throw new Error(
                `${vaultFile} is the vault of script ${saved.scriptHash}, and the contract as it is built now gives ` +
                `${vault.hash.toString()}: this vault was created with another build of the contract, and only that build can spend it`
            );
            this._vault = vault;
        }
    }

    /** opens the directory, creating a wallet key and a master seed if it has none */
    static open( chain: Chain, home: string, network: NetworkT = "testnet", program: VaultProgram = pebbleProgram() ): VaultSession
    {
        return new VaultSession( chain, home, network, program );
    }

    get vault(): Vault
    {
        if( this._vault === undefined ) throw new Error( "no vault yet: create one with `genesis`" );
        return this._vault;
    }

    get hasVault(): boolean { return this._vault !== undefined; }

    /** signs with the wallet key, submits, and waits for the transaction to be on chain */
    private async submit( tx: Tx, seenAt: Address ): Promise<string>
    {
        tx.signWith( this.wallet.prv );
        const hash = await this.chain.submit( tx );
        await awaitTx( this.chain, hash, seenAt );
        return hash;
    }

    // ---- genesis ------------------------------------------------------------

    /**
     * Creates the vault: mints its key NFT under key 0, and (by default)
     * publishes its script.
     *
     * The vault is on record, with its signed genesis transaction, before
     * anything is submitted: if the submission is interrupted, calling this
     * again sends that same transaction.
     */
    async genesis( options: { publishScript?: boolean, keyUtxoLovelaces?: bigint } = {} ): Promise<{ vault: Vault, txHash: string, tx: Tx }>
    {
        const genesisFile = join( this.home, "signed", "genesis.tx" );

        if( this._vault !== undefined )
        {
            const vault = this._vault;
            if( findKeyUtxo( vault, await this.chain.utxosAt( vault.address ) ) !== undefined )
            throw new Error( "this directory already has a vault: " + vault.address.toString() );
            if( !existsSync( genesisFile ) )
            throw new Error( "vault.json names a vault that is not on chain, and its genesis transaction was not kept" );

            const tx = Tx.fromCbor( readFileSync( genesisFile, "utf8" ).trim() );
            let txHash: string;
            try { txHash = await this.chain.submit( tx ); }
            catch( e ) {
                throw new Error(
                    "the genesis transaction on record is no longer valid (was its genesis UTxO spent?); " +
                    `to start another vault remove ${join( this.home, "vault.json" )}\n${( e as Error ).message}`
                );
            }
            await awaitTx( this.chain, txHash, vault.address );
            return { vault, txHash, tx };
        }

        const walletUtxos = await this.chain.utxosAt( this.wallet.address );
        if( walletUtxos.length === 0 ) throw new Error( "the wallet is empty: fund " + this.wallet.address.toString() );

        const { vault, tx } = buildGenesis( await this.chain.txBuilder(), {
            walletUtxos,
            changeAddress: this.wallet.address,
            firstKeyHash: this.keychain.keyHash( 0 ),
            publishScript: options.publishScript,
            keyUtxoLovelaces: options.keyUtxoLovelaces,
            network: this.network,
            program: this.program,
        } );
        tx.signWith( this.wallet.prv );

        writeFileSync( genesisFile, toHex( tx.toCborBytes() ) + "\n" );
        writeFileSync( join( this.home, "vault.json" ), JSON.stringify( {
            genesisUtxoRef: vault.genesisUtxoRef.toString(),
            scriptHash: vault.hash.toString(),
            address: vault.address.toString(),
            script: toHex( vault.script.bytes ),
        }, null, 2 ) + "\n" );
        this._vault = vault;

        const txHash = await this.chain.submit( tx );
        await awaitTx( this.chain, txHash, vault.address );
        return { vault, txHash, tx };
    }

    // ---- reading ------------------------------------------------------------

    async status(): Promise<VaultStatus>
    {
        const vault = this.vault;
        const utxos = await this.chain.utxosAt( vault.address );
        const key = findKeyUtxo( vault, utxos );
        if( key === undefined ) throw new Error( "the vault's key UTxO is not on chain (yet?)" );

        const known = this.ledger.records.reduce( ( max, r ) => Math.max( max, r.index ), 0 );
        const keyIndex = this.keychain.indexOf( key.keyHash, known + KEY_SEARCH_WINDOW );
        if( keyIndex === undefined )
        throw new Error( `the vault's current key ${toHex( key.keyHash )} is none of this seed's first ${known + KEY_SEARCH_WINDOW}` );

        const others = utxos.filter( u => !holdsKeyNft( vault, u ) );
        const scriptUtxo = others.find( u => u.resolved.refScript?.hash.toString() === vault.hash.toString() );
        const deposits = others.filter( u => u !== scriptUtxo );
        return {
            vault, key, keyIndex,
            keySigned: this.ledger.hasSigned( keyIndex ),
            scriptUtxo, deposits,
            lovelaces: [ key.utxo, ...deposits ].reduce( ( sum, u ) => sum + u.resolved.value.lovelaces, 0n ),
        };
    }

    // ---- deposit ------------------------------------------------------------

    /** a plain payment from the wallet to the vault: what anyone can do, from any wallet */
    async deposit( lovelaces: bigint, datum?: Data ): Promise<string>
    {
        const walletUtxos = await this.chain.utxosAt( this.wallet.address );
        const tx = ( await this.chain.txBuilder() ).buildSync( {
            inputs: walletUtxos.map( utxo => ( { utxo } ) ),
            outputs: [ new TxOut( { address: this.vault.address, value: Value.lovelaces( lovelaces ), datum } ) ],
            changeAddress: this.wallet.address,
        } );
        return this.submit( tx, this.vault.address );
    }

    // ---- spend --------------------------------------------------------------

    private signedFile( keyIndex: number ): string { return join( this.home, "signed", `key-${keyIndex}.tx` ); }

    /**
     * Pays out of the vault. The current key signs, key + 1 becomes current,
     * every deposit is gathered into the new key UTxO.
     *
     * If the current key has already signed (a spend that was built but is not
     * on chain), nothing new is signed: this throws, and `resubmit` sends that
     * same transaction again.
     *
     * With `submit: false` the spend is signed, recorded and kept, but not
     * sent: `resubmit` sends it, whenever.
     */
    async spend(
        payments: Payment[],
        options: { maxChainSteps?: number, deposits?: UTxO[], submit?: boolean } = {}
    ): Promise<SpendResult & { txHash: string, keyIndex: number }>
    {
        const status = await this.status();
        const { vault, key, keyIndex } = status;
        if( status.keySigned )
        throw new Error(
            `key ${keyIndex} has already signed a spend that is not on chain; ` +
            "a Winternitz key signs once: submit that transaction again (`resubmit`) instead"
        );

        const collateral = await this.collateral();

        const result = buildSpend( await this.chain.txBuilder(), {
            vault,
            keyUtxo: key.utxo,
            deposits: options.deposits ?? status.deposits,
            signer: this.keychain.signer( keyIndex, this.ledger ),
            nextKeyHash: this.keychain.keyHash( keyIndex + 1 ),
            outputs: payments.map( p => new TxOut( {
                address: typeof p.address === "string" ? Address.fromString( p.address ) : p.address,
                value: Value.lovelaces( p.lovelaces ),
                datum: p.datum,
            } ) ),
            scriptUtxo: status.scriptUtxo,
            collateral,
            maxChainSteps: options.maxChainSteps,
        } );

        // the key has signed and the ledger says so: keep the transaction before trying to send it
        result.tx.signWith( this.wallet.prv );
        writeFileSync( this.signedFile( keyIndex ), toHex( result.tx.toCborBytes() ) + "\n" );

        if( options.submit === false ) return { ...result, txHash: result.tx.hash.toString(), keyIndex };

        const txHash = await this.chain.submit( result.tx );
        await awaitTx( this.chain, txHash, vault.address );
        return { ...result, txHash, keyIndex };
    }

    /** the spend the current key signed, if it signed one */
    signedSpend( keyIndex: number ): Tx | undefined
    {
        const file = this.signedFile( keyIndex );
        return existsSync( file ) ? Tx.fromCbor( readFileSync( file, "utf8" ).trim() ) : undefined;
    }

    /** an ada-only UTxO of the wallet to put up as collateral: the smallest of 5 ada or more */
    private async collateral( not?: UTxO ): Promise<UTxO>
    {
        const taken = not?.utxoRef.toString();
        const collateral = ( await this.chain.utxosAt( this.wallet.address ) )
            .filter( u => Value.isAdaOnly( u.resolved.value ) && u.resolved.value.lovelaces >= 5_000_000n && u.utxoRef.toString() !== taken )
            .sort( ( a, b ) => Number( a.resolved.value.lovelaces - b.resolved.value.lovelaces ) )[0];
        if( collateral === undefined )
        throw new Error( "the wallet needs an ada-only UTxO of 5 ada or more as collateral: " + this.wallet.address.toString() );
        return collateral;
    }

    /**
     * Submits again the spend the current key already signed.
     *
     * If its collateral is gone (the wallet spent it meanwhile), the spend is
     * given another one: the collateral is not part of what the key signed,
     * so the same Winternitz signature still authorises it.
     */
    async resubmit(): Promise<string>
    {
        const { keyIndex, vault } = await this.status();
        let tx = this.signedSpend( keyIndex );
        if( tx === undefined ) throw new Error( `key ${keyIndex} has signed nothing that is kept here` );

        const collateral = tx.body.collateralInputs?.[0];
        const walletUtxos = await this.chain.utxosAt( this.wallet.address );
        if( collateral !== undefined && !walletUtxos.some( u => u.utxoRef.toString() === collateral.utxoRef.toString() ) )
        {
            tx = withCollateral( await this.chain.txBuilder(), tx, await this.collateral() );
            tx.signWith( this.wallet.prv );
            writeFileSync( this.signedFile( keyIndex ), toHex( tx.toCborBytes() ) + "\n" );
        }

        const txHash = await this.chain.submit( tx );
        await awaitTx( this.chain, txHash, vault.address );
        return txHash;
    }
}

/** the unit datum many wallets attach to a payment to a script */
export const unitDatum = (): DataConstr => new DataConstr( 0, [] );
