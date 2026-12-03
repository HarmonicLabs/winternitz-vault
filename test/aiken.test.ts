import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { programFromCborHex } from "../offchain/src/contract.ts";
import { runConformance } from "./conformance.ts";

const blueprint = fileURLToPath( new URL( "../onchain/aiken/plutus.json", import.meta.url ) );

if( existsSync( blueprint ) )
{
    const { validators } = JSON.parse( readFileSync( blueprint, "utf8" ) );
    runConformance( "Aiken", programFromCborHex( validators[0].compiledCode ) );
}
else test( "Aiken: not built (npm run build:aiken)", { skip: true }, () => {} );
