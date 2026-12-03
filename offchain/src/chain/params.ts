// ===========================================================================
//  A TxBuilder from protocol parameters as cardano-cli prints them
// ===========================================================================
//  ( `cardano-cli query protocol-parameters`, and Koios' `cli_protocol_params` )
//
//  The cost models are taken from the node, number for number: the script
//  integrity hash of a transaction covers them, and the budgets buildooor
//  computes are only the node's if the model is.
// ===========================================================================

import { CborPositiveRational, ExBudget, TxBuilder, costModelV3Keys, defaultProtocolParameters } from "@harmoniclabs/buildooor";

export interface CliProtocolParameters {
    protocolVersion: { major: number, minor: number };
    txFeePerByte: number;
    txFeeFixed: number;
    utxoCostPerByte: number;
    maxTxSize: number;
    collateralPercentage: number;
    maxCollateralInputs: number;
    executionUnitPrices: { priceMemory: number, priceSteps: number };
    maxTxExecutionUnits: { memory: number, steps: number };
    minFeeRefScriptCostPerByte?: number;
    costModels: { PlutusV1?: number[], PlutusV2?: number[], PlutusV3: number[] };
}

/** how slots map to time: what a script sees of a validity interval */
export interface Clock {
    systemStartPosixMs: number;
    slotLengthMs: number;
}

export function txBuilderFromCli( pp: CliProtocolParameters, clock: Clock ): TxBuilder
{
    // the node lists the PlutusV3 parameters in the order buildooor names them
    const v3 = pp.costModels.PlutusV3;
    if( v3.length !== costModelV3Keys.length )
    throw new Error(
        `the chain's PlutusV3 cost model has ${v3.length} parameters and this buildooor knows ${costModelV3Keys.length}: ` +
        "budgets and the script integrity hash would not be the node's"
    );
    const plutusV3 = Object.fromEntries( costModelV3Keys.map( ( name, i ) => [ name, v3[i] ] ) );

    return new TxBuilder(
        {
            ...defaultProtocolParameters,
            protocolVersion: pp.protocolVersion,
            txFeePerByte: pp.txFeePerByte,
            txFeeFixed: pp.txFeeFixed,
            utxoCostPerByte: pp.utxoCostPerByte,
            maxTxSize: pp.maxTxSize,
            collateralPercentage: pp.collateralPercentage,
            maxCollateralInputs: pp.maxCollateralInputs,
            executionUnitPrices: [
                CborPositiveRational.fromNumber( pp.executionUnitPrices.priceMemory ),
                CborPositiveRational.fromNumber( pp.executionUnitPrices.priceSteps ),
            ],
            maxTxExecutionUnits: new ExBudget( { mem: pp.maxTxExecutionUnits.memory, cpu: pp.maxTxExecutionUnits.steps } ),
            minfeeRefScriptCostPerByte: CborPositiveRational.fromNumber( pp.minFeeRefScriptCostPerByte ?? 15 ),
            // the vault is PlutusV3 only: the other models never enter a transaction of its
            costModels: { ...defaultProtocolParameters.costModels, PlutusScriptV3: plutusV3 },
        } as never,
        { ...clock, startSlotNo: 0 }
    );
}
