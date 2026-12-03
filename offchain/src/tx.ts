// ===========================================================================
//  The vault's two transactions, built with buildooor
// ===========================================================================
//
//  `buildGenesis` is an ordinary transaction: it mints the key NFT into the
//  first key UTxO, and `TxBuilder` does everything.
//
//  `buildSpend` cannot be: its redeemer holds a signature of the
//  transaction's own inputs and outputs, and those are not known until the
//  fee is. So it goes the other way round:
//
//    1. `TxBuilder` builds a DRAFT with an all-zero signature, for its shape:
//       inputs in ledger order, the script, the collateral, the change;
//    2. the execution budget is decided BEFORE signing, as "what checking a
//       signature of at most `maxChainSteps` chain steps costs". Two test
//       signatures (never released) give the cost per step exactly, since
//       the verifier's cost is linear in the steps;
//    3. that budget fixes the fee, the fee fixes the change, and so the
//       outputs: now there is a message to sign;
//    4. if the message happens to need more steps than budgeted, the fee is
//       raised by one lovelace and the message is another one. Each try is a
//       hash, and cheap messages are common enough that a low budget pays
//       for the few lovelaces it takes to find one;
//    5. the key signs ONCE, the signer records it, and only then does the
//       transaction leave this function.
//
//  The collateral is the only place an ordinary key is involved: Cardano
//  wants one for any script transaction. Its owner signs the transaction,
//  and that signature authorises nothing in the vault.
// ===========================================================================

import {
    CEKConst, ConstTyTag, ExBudget, Tx, TxBody, TxOut, TxRedeemer, TxRedeemerTag, TxWitnessSet, Value,
    type Address, type ITxBuildArgs, type ITxBuildInput, type NetworkT, type TxBuilder, type UTxO,
} from "@harmoniclabs/buildooor";
import {
    KEY_NFT_NAME, allowSpendRedeemer, genesisRedeemer, holdsKeyNft, keyDatum, keyHashOfDatum, unlockRedeemer, vaultOf,
    type Vault, type VaultProgram,
} from "./contract.ts";
import { compareInputs, vaultMessage } from "./message.ts";
import { type VaultSigner } from "./keychain.ts";
import {
    MAX_VERIFIER_CHAIN_STEPS, N, SIG_SIZE, chainStepsDistribution, eqBytes, toHex, verifierChainSteps,
    type Bytes,
} from "./wots.ts";

// ---------------------------------------------------------------------------
//  genesis
// ---------------------------------------------------------------------------

export interface GenesisArgs {
    /** UTxOs of an ordinary wallet, paying for the transaction */
    walletUtxos: UTxO[];
    /** the one that makes the vault unique; default: the first of `walletUtxos` */
    genesisUtxo?: UTxO;
    /** where the wallet's change goes */
    changeAddress: Address;
    /** the hash of the first key of the vault */
    firstKeyHash: Bytes;
    /** lovelaces to start the key UTxO with; default: the least it can hold */
    keyUtxoLovelaces?: bigint;
    /**
     * Also put the script in a UTxO of the vault, for spends to reference
     * instead of carrying it (default `true`). It costs that UTxO's deposit
     * once, and only the vault's key can ever take it back.
     */
    publishScript?: boolean;
    network?: NetworkT;
    program?: VaultProgram;
}

export interface GenesisResult {
    vault: Vault;
    /** to be signed by the wallet that owns `walletUtxos` */
    tx: Tx;
    /** the index of the key UTxO among the transaction's outputs */
    keyOutIdx: number;
    /** the index of the UTxO holding the script, if published */
    scriptOutIdx: number | undefined;
}

export function buildGenesis( txBuilder: TxBuilder, args: GenesisArgs ): GenesisResult
{
    const genesisUtxo = args.genesisUtxo ?? args.walletUtxos[0];
    if( genesisUtxo === undefined ) throw new Error( "no UTxO to create the vault from" );
    if( !args.walletUtxos.some( u => compareInputs( u, genesisUtxo ) === 0 ) )
    throw new Error( "the genesis UTxO must be one of the wallet's" );

    const vault = vaultOf( genesisUtxo.utxoRef, args.network, args.program );

    const keyOut = withAtLeastMinLovelaces( txBuilder, new TxOut( {
        address: vault.address,
        value: Value.add( Value.lovelaces( args.keyUtxoLovelaces ?? 0n ), vault.keyNft ),
        datum: keyDatum( args.firstKeyHash ),
    } ) );

    const outputs: TxOut[] = [ keyOut ];
    if( args.publishScript !== false )
    outputs.push( withAtLeastMinLovelaces( txBuilder, new TxOut( {
        address: vault.address,
        value: Value.lovelaces( 0n ),
        refScript: vault.script,
    } ) ) );

    const genesisInputIdx = args.walletUtxos.slice().sort( compareInputs )
        .findIndex( u => compareInputs( u, genesisUtxo ) === 0 );

    const tx = txBuilder.buildSync( {
        inputs: args.walletUtxos.map( utxo => ( { utxo } ) ),
        mints: [ { value: vault.keyNft, script: { inline: vault.script, redeemer: genesisRedeemer( genesisInputIdx, 0 ) } } ],
        outputs,
        collaterals: [ pickCollateral( args.walletUtxos ) ],
        changeAddress: args.changeAddress,
    } );

    return { vault, tx, keyOutIdx: 0, scriptOutIdx: args.publishScript !== false ? 1 : undefined };
}

/** the same output, holding at least the lovelaces the ledger asks of it */
function withAtLeastMinLovelaces( txBuilder: TxBuilder, out: TxOut ): TxOut
{
    // the minimum depends on the output's size, and the amount is part of it:
    // measure it with an amount of the size it will have
    const probe = new TxOut( { ...outFields( out ), value: Value.add( out.value, Value.lovelaces( 5_000_000n ) ) } );
    const min = txBuilder.getMinimumOutputLovelaces( probe );
    if( out.value.lovelaces >= min ) return out;
    return new TxOut( { ...outFields( out ), value: Value.add( out.value, Value.lovelaces( min - out.value.lovelaces ) ) } );
}

const outFields = ( out: TxOut ) => ( { address: out.address, value: out.value, datum: out.datum, refScript: out.refScript } );

/** an ada-only UTxO to forfeit if a script fails: the largest one */
function pickCollateral( utxos: readonly UTxO[] ): UTxO
{
    const adaOnly = utxos.filter( u => Value.isAdaOnly( u.resolved.value ) && u.resolved.refScript === undefined );
    if( adaOnly.length === 0 ) throw new Error( "no ada-only UTxO to use as collateral" );
    return adaOnly.reduce( ( best, u ) => u.resolved.value.lovelaces > best.resolved.value.lovelaces ? u : best );
}

// ---------------------------------------------------------------------------
//  spend
// ---------------------------------------------------------------------------

export interface SpendArgs {
    vault: Vault;
    /** the key UTxO: the one that holds the vault's NFT */
    keyUtxo: UTxO;
    /** other UTxOs of the vault to spend along with it */
    deposits?: UTxO[];
    /** signs with the vault's CURRENT key */
    signer: VaultSigner;
    /** the hash of the key that will sign the NEXT spend: a fresh one */
    nextKeyHash: Bytes;
    /** the payments; whatever they leave stays in the vault, in the next key UTxO */
    outputs?: TxOut[];
    /** the UTxO that holds the script; without one the script travels in the transaction */
    scriptUtxo?: UTxO;
    /**
     * An ada-only UTxO of an ORDINARY key. It is taken only if a script fails;
     * its owner must sign the returned transaction.
     */
    collateral: UTxO;
    /**
     * The most chain steps the signature may take to check. The budget, and so
     * the fee, is fixed for this many; a message that needs more is skipped
     * for the next one. Default: the allowance that makes the transaction
     * cheapest at the current prices (405; a random message needs 506 on average).
     */
    maxChainSteps?: number;
    /** messages to try before giving up (default 100000) */
    maxTries?: number;
}

export interface SpendResult {
    /** complete except for the signature of the collateral's owner */
    tx: Tx;
    /** the 32 bytes the vault's key signed */
    message: Bytes;
    fee: bigint;
    /** chain steps the signature takes to check, and the allowance it had */
    chainSteps: number;
    maxChainSteps: number;
    /** messages tried: each one lovelace of fee more than the one before */
    tries: number;
    /** what each script was measured to spend, in the order of the transaction's inputs */
    spent: ExBudget[];
    /** what each redeemer declares: `spent`, with the key's rounded up to `maxChainSteps` steps */
    declared: ExBudget[];
    /** what one chain step costs the verifier */
    perChainStep: ExBudget;
    /** the position of the key UTxO among the inputs, and of the next one among the outputs */
    keyInputIdx: number;
    nextKeyOutIdx: number;
}

const DEFAULT_MAX_TRIES = 100_000;

export function buildSpend( txBuilder: TxBuilder, args: SpendArgs ): SpendResult
{
    const { vault, keyUtxo, signer, nextKeyHash, collateral } = args;
    const deposits = args.deposits ?? [];
    const payments = args.outputs ?? [];

    // ---- what is being asked ----------------------------------------------

    if( !holdsKeyNft( vault, keyUtxo ) ) throw new Error( "the key UTxO does not hold the vault's NFT" );
    const currentKeyHash = keyHashOfDatum( keyUtxo.resolved.datum as never );
    if( currentKeyHash === undefined ) throw new Error( "the key UTxO has no key hash in its datum" );
    if( !eqBytes( currentKeyHash, signer.keyHash ) )
    throw new Error( `the vault's current key is ${toHex( currentKeyHash )}, the signer's is ${toHex( signer.keyHash )}` );
    if( nextKeyHash.length !== N ) throw new RangeError( "a key hash is 32 bytes" );
    if( eqBytes( nextKeyHash, currentKeyHash ) ) throw new Error( "the next key must be a new one: this one is about to sign" );

    for( const u of [ keyUtxo, ...deposits ] )
    if( !isLockedBy( vault, u ) ) throw new Error( "not a UTxO of this vault: " + u.utxoRef.toString() );
    if( deposits.some( u => holdsKeyNft( vault, u ) ) ) throw new Error( "the key UTxO is not a deposit" );
    if( !Value.isAdaOnly( collateral.resolved.value ) ) throw new Error( "the collateral must hold ada only" );

    // ---- 1. the draft -------------------------------------------------------

    const spent = [ keyUtxo, ...deposits ].sort( compareInputs );
    const keyInputIdx = spent.findIndex( u => compareInputs( u, keyUtxo ) === 0 );
    const nextKeyOutIdx = payments.length;      // the change output, which buildooor puts last

    const redeemerOf = ( inputIdx: number, signature: Bytes ) => inputIdx === keyInputIdx
        ? unlockRedeemer( signature, inputIdx, nextKeyOutIdx, nextKeyHash )
        : allowSpendRedeemer( inputIdx, keyInputIdx );

    const collateralAddress = collateral.resolved.address;
    const unsigned = new Uint8Array( SIG_SIZE );
    const draftArgs: ITxBuildArgs = {
        inputs: spent.map( ( utxo, i ): ITxBuildInput => {
            const datum = utxo.resolved.datum === undefined ? undefined : "inline" as const;
            const redeemer = redeemerOf( i, unsigned );
            return args.scriptUtxo !== undefined
                ? { utxo, referenceScript: { refUtxo: args.scriptUtxo, datum, redeemer } }
                : { utxo, inputScript: { script: vault.script, datum, redeemer } };
        } ),
        outputs: payments,
        // what the payments leave goes back under the NFT, with the next key
        change: { address: keyUtxo.resolved.address, datum: keyDatum( nextKeyHash ) },
        collaterals: [ collateral ],
        collateralReturn: { address: collateralAddress, value: collateral.resolved.value },
    };
    // the zero signature fails, as it must: only the shape of the draft is used
    let draft: Tx;
    try { draft = txBuilder.buildSync( draftArgs, { onScriptInvalid: () => {} } ); }
    catch( e ) {
        const held = spent.reduce( ( sum, u ) => sum + u.resolved.value.lovelaces, 0n );
        const paid = payments.reduce( ( sum, o ) => sum + o.value.lovelaces, 0n );
        throw new Error(
            `the inputs hold ${held} lovelaces and the payments take ${paid}: what is left must cover the fee ` +
            `and the least the next key UTxO may hold (${( e as Error ).message.split( "\n" )[0]})`
        );
    }

    const draftChange = draft.body.outputs[ nextKeyOutIdx ];
    if( draft.body.outputs.length !== payments.length + 1 || !holdsNft( vault, draftChange ) )
    throw new Error( "the payments take the key NFT out of the vault" );
    /** what the next key UTxO holds when the fee is zero */
    const changeBeforeFee = Value.add( draftChange.value, Value.lovelaces( draft.body.fee ) );

    const collateralPercentage = BigInt( txBuilder.protocolParamters.collateralPercentage as number | bigint );
    /** the least the collateral's change may hold */
    const minReturned = txBuilder.getMinimumOutputLovelaces(
        new TxOut( { address: collateralAddress, value: collateral.resolved.value } )
    );

    /** the draft with this fee: the change and the collateral follow */
    const withFee = ( fee: bigint ): Tx => {
        const outputs = draft.body.outputs.slice();
        outputs[ nextKeyOutIdx ] = new TxOut( {
            ...outFields( draftChange ),
            value: Value.sub( changeBeforeFee, Value.lovelaces( fee ) ),
        } );
        const atStake = ( fee * collateralPercentage + 99n ) / 100n;
        const returned = collateral.resolved.value.lovelaces - atStake;
        if( returned < minReturned )
        throw new Error( `the collateral must hold at least ${atStake + minReturned} lovelaces` );
        return new Tx( {
            ...draft,
            body: new TxBody( {
                ...draft.body,
                outputs,
                fee,
                collateralReturn: new TxOut( { address: collateralAddress, value: Value.lovelaces( returned ) } ),
                totCollateral: atStake,
            } ),
        } );
    };

    /** the transaction with this fee, these budgets, and a signature of what it then is */
    const candidate = ( fee: bigint, budgets: ExBudget[], sign: ( message: Bytes ) => Bytes ) => {
        const shaped = withFee( fee );
        const message = vaultMessage( shaped.body.inputs, shaped.body.outputs );
        const signature = sign( message );
        const tx = txBuilder.overrideTxRedeemers( shaped, spent.map( ( _, i ) => new TxRedeemer( {
            tag: TxRedeemerTag.Spend,
            index: i,
            data: redeemerOf( i, signature ),
            execUnits: budgets[i],
        } ) ) );
        return { tx, message };
    };

    // ---- 2. what a chain step costs -----------------------------------------

    const unlimited = spent.map( () => maxTxBudget( txBuilder ) );
    const probeA = candidate( draft.body.fee, unlimited, signer.sign );
    const stepsA = verifierChainSteps( probeA.message );
    const costA = measure( txBuilder, probeA.tx );

    let probeB = probeA, stepsB = stepsA, costB = costA;
    for( let bump = 1n; stepsB === stepsA; bump++ )
    {
        probeB = candidate( draft.body.fee + bump, unlimited, signer.sign );
        stepsB = verifierChainSteps( probeB.message );
        if( stepsB !== stepsA ) costB = measure( txBuilder, probeB.tx );
    }

    const perChainStep = new ExBudget( {
        cpu: exactDiv( costA[ keyInputIdx ].cpu - costB[ keyInputIdx ].cpu, BigInt( stepsA - stepsB ) ),
        mem: exactDiv( costA[ keyInputIdx ].mem - costB[ keyInputIdx ].mem, BigInt( stepsA - stepsB ) ),
    } );
    /** what input `i`'s script spends when the signature takes `steps` chain steps */
    const costAt = ( i: number, steps: number ): ExBudget => i !== keyInputIdx ? maxOf( costA[i], costB[i] ) : new ExBudget( {
        cpu: costA[i].cpu + BigInt( steps - stepsA ) * perChainStep.cpu,
        mem: costA[i].mem + BigInt( steps - stepsA ) * perChainStep.mem,
    } );

    // ---- 3. the budget, hence the fee ---------------------------------------

    const maxChainSteps = args.maxChainSteps ?? cheapestChainSteps( scriptFee( txBuilder, [ perChainStep ] ) );
    if( !Number.isInteger( maxChainSteps ) || maxChainSteps < 45 || maxChainSteps > MAX_VERIFIER_CHAIN_STEPS )
    throw new RangeError( "maxChainSteps must be between 45 and " + MAX_VERIFIER_CHAIN_STEPS );

    const declared = spent.map( ( _, i ) => costAt( i, maxChainSteps ) );
    const limit = maxTxBudget( txBuilder );
    if(
        declared.reduce( ( sum, b ) => sum + b.cpu, 0n ) > limit.cpu ||
        declared.reduce( ( sum, b ) => sum + b.mem, 0n ) > limit.mem
    ) throw new Error( "too many inputs: the scripts would spend more than a transaction may" );
    const feeOf = ( tx: Tx ): bigint => txBuilder.calcMinFee( tx ) + scriptFee( txBuilder, declared );

    // the fee depends on the size, and the size, by a byte or two, on the fee
    let fee = feeOf( candidate( draft.body.fee, declared, () => unsigned ).tx );
    for( let round = 0; round < 8; round++ )
    {
        const needed = feeOf( candidate( fee, declared, () => unsigned ).tx );
        if( needed <= fee ) break;
        fee = needed;
    }

    // ---- 4. a message within the budget -------------------------------------

    const maxTries = args.maxTries ?? DEFAULT_MAX_TRIES;
    let tries = 0;
    for( ;; fee++ )
    {
        if( ++tries > maxTries )
        throw new Error( `no message of at most ${maxChainSteps} chain steps in ${maxTries} tries: raise maxChainSteps` );

        const shaped = withFee( fee );
        const steps = verifierChainSteps( vaultMessage( shaped.body.inputs, shaped.body.outputs ) );
        if( steps > maxChainSteps ) continue;

        // ---- 5. sign, check, record, release --------------------------------

        const { tx, message } = candidate( fee, declared, signer.sign );
        if( feeOf( tx ) > fee ) continue;     // its size grew by a byte: the next fee covers it

        const spentNow = measure( txBuilder, tx );
        if( spentNow.some( ( b, i ) => b.cpu > declared[i].cpu || b.mem > declared[i].mem ) )
        throw new Error( "internal error: the signed transaction spends more than was budgeted for it" );

        signer.commit?.( message );

        return {
            tx, message, fee,
            chainSteps: steps, maxChainSteps, tries,
            spent: spentNow, declared, perChainStep,
            keyInputIdx, nextKeyOutIdx,
        };
    }
}

// ---------------------------------------------------------------------------
//  the same spend, with another collateral
// ---------------------------------------------------------------------------

/**
 * A signed spend, with its collateral replaced.
 *
 * The collateral is not part of what the vault's key signed (nor is anything
 * the script cannot see), so if it was spent before the transaction landed
 * the SAME Winternitz signature goes on: inputs, outputs, fee and redeemers
 * are untouched. Only the owner of the new collateral has to sign again.
 */
export function withCollateral( txBuilder: TxBuilder, tx: Tx, collateral: UTxO ): Tx
{
    if( !Value.isAdaOnly( collateral.resolved.value ) ) throw new Error( "the collateral must hold ada only" );
    const fee = tx.body.fee;
    const atStake = ( fee * BigInt( txBuilder.protocolParamters.collateralPercentage as number | bigint ) + 99n ) / 100n;
    const address = collateral.resolved.address;
    const returned = collateral.resolved.value.lovelaces - atStake;
    const minReturned = txBuilder.getMinimumOutputLovelaces( new TxOut( { address, value: collateral.resolved.value } ) );
    if( returned < minReturned ) throw new Error( `the collateral must hold at least ${atStake + minReturned} lovelaces` );

    const rebuilt = new Tx( {
        ...tx,
        body: new TxBody( {
            ...tx.body,
            collateralInputs: [ collateral ],
            collateralReturn: new TxOut( { address, value: Value.lovelaces( returned ) } ),
            totCollateral: atStake,
        } ),
        // the signatures of the old collateral's owner were of another body
        witnesses: new TxWitnessSet( { ...tx.witnesses, vkeyWitnesses: [] } ),
    } );

    // the fee is signed for: it cannot grow with the transaction
    const declared = ( rebuilt.witnesses.redeemers ?? [] ).map( r => r.execUnits );
    if( txBuilder.calcMinFee( rebuilt ) + scriptFee( txBuilder, declared ) > fee )
    throw new Error( "with this collateral the transaction is larger than its signed fee pays for: use another UTxO" );
    return rebuilt;
}

/** true if the UTxO is at the vault's script, whatever the stake part of its address */
function isLockedBy( vault: Vault, utxo: UTxO ): boolean
{
    const creds = utxo.resolved.address.paymentCreds;
    return creds.type === vault.address.paymentCreds.type && creds.hash.toString() === vault.hash.toString();
}

const holdsNft = ( vault: Vault, out: TxOut ): boolean =>
    out.value.get( vault.hash, KEY_NFT_NAME ) === 1n;

function maxTxBudget( txBuilder: TxBuilder ): ExBudget
{
    const max = txBuilder.protocolParamters.maxTxExecutionUnits as unknown as { cpu?: bigint, mem?: bigint, steps?: bigint, memory?: bigint };
    return new ExBudget( {
        cpu: BigInt( max.cpu ?? max.steps ?? 10_000_000_000n ),
        mem: BigInt( max.mem ?? max.memory ?? 14_000_000n ),
    } );
}

/** what every script of the transaction spends, in the order of its redeemers; throws if one fails */
function measure( txBuilder: TxBuilder, tx: Tx ): ExBudget[]
{
    return txBuilder.validatePhaseTwoVerbose( tx ).map( ( { result, budgetSpent, logs, rdmr } ) => {
        if( !isUnit( result ) )
        throw new Error(
            `the vault script rejected input ${rdmr.index}` + ( logs.length > 0 ? ": " + logs.join( "; " ) : "" )
        );
        return budgetSpent;
    } );
}

/** a PlutusV3 script accepts by returning the unit constant */
function isUnit( result: unknown ): boolean
{
    return result instanceof CEKConst
        && Array.isArray( result.type )
        && result.type.length === 1
        && result.type[0] === ConstTyTag.unit;
}

/** the lovelaces the ledger charges for these execution units, rounded up */
export function scriptFee( txBuilder: TxBuilder, budgets: readonly ExBudget[] ): bigint
{
    const prices = txBuilder.protocolParamters.executionUnitPrices as unknown;
    const [ mem, cpu ] = ( Array.isArray( prices )
        ? prices
        : [ ( prices as { priceMemory: unknown } ).priceMemory, ( prices as { priceSteps: unknown } ).priceSteps ]
    ).map( rational );
    let totMem = 0n, totCpu = 0n;
    for( const b of budgets ) { totMem += b.mem; totCpu += b.cpu; }
    const num = totMem * mem.num * cpu.den + totCpu * cpu.num * mem.den;
    const den = mem.den * cpu.den;
    return ( num + den - 1n ) / den;
}

function rational( price: unknown ): { num: bigint, den: bigint }
{
    if( typeof price === "number" )
    {
        // prices are short decimals ( 0.0577, 0.0000721 ): exact as a fraction of a power of ten
        const den = 10n ** 12n;
        return { num: BigInt( Math.round( price * 1e12 ) ), den };
    }
    const p = price as { num: bigint | number, den: bigint | number };
    return { num: BigInt( p.num ), den: BigInt( p.den ) };
}

const maxOf = ( a: ExBudget, b: ExBudget ): ExBudget =>
    new ExBudget( { cpu: a.cpu > b.cpu ? a.cpu : b.cpu, mem: a.mem > b.mem ? a.mem : b.mem } );

function exactDiv( a: bigint, b: bigint ): bigint
{
    if( b === 0n || a % b !== 0n )
    throw new Error( "internal error: the verifier's cost is not linear in its chain steps" );
    return a / b;
}

/**
 * The step allowance that makes a spend cheapest.
 *
 * Budgeting for fewer steps saves `lovelacesPerStep` each, but a message
 * within the allowance is rarer, and each message tried costs one lovelace
 * of fee more than the last. The best allowance minimises the sum.
 */
export function cheapestChainSteps( lovelacesPerStep: bigint ): number
{
    const pmf = chainStepsDistribution();
    const perStep = Number( lovelacesPerStep );
    let best = MAX_VERIFIER_CHAIN_STEPS, bestCost = Infinity, within = 0;
    for( let steps = 0; steps < pmf.length; steps++ )
    {
        within += pmf[ steps ];
        if( within < 1e-5 ) continue;      // never more than 100000 expected tries
        const cost = steps * perStep + ( 1 / within - 1 );
        if( cost < bestCost ) { bestCost = cost; best = steps; }
    }
    return best;
}
