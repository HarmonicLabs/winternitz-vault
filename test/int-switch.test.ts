// The Pebble contract with `walk` patched into a single `case` on the digit
// ( bench/int-switch.ts ): it must still be the same contract.

import { readFileSync } from "node:fs";
import { PEBBLE_FLAT } from "../offchain/src/contract.ts";
import { withIntSwitch } from "../bench/int-switch.ts";
import { runConformance } from "./conformance.ts";

runConformance( "Pebble with an integer switch (patched)", {
    flat: withIntSwitch( new Uint8Array( readFileSync( PEBBLE_FLAT ) ) ),
    paramAs: "data",
} );
