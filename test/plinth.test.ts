import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { programFromCborHex } from "../offchain/src/contract.ts";
import { runConformance } from "./conformance.ts";

const hex = fileURLToPath( new URL( "../onchain/plutus/out/winternitz_vault.hex", import.meta.url ) );

if( existsSync( hex ) ) runConformance( "Plinth", programFromCborHex( readFileSync( hex, "utf8" ).trim() ) );
else test( "Plinth: not built (npm run build:plinth)", { skip: true }, () => {} );
