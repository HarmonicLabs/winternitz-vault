import { pebbleProgram } from "../offchain/src/contract.ts";
import { runConformance } from "./conformance.ts";

runConformance( "Pebble", pebbleProgram() );
