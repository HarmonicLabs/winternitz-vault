// ===========================================================================
//  What would an integer `switch` be worth to the Pebble contract?
// ===========================================================================
//
//      npx tsx bench/int-switch.ts
//
//  The verifier turns a digit into "hash 15 - digit times". Pebble 0.6.1 has
//  no way to branch on an integer other than comparing it, so `walk` in
//  onchain/pebble/src/wots.pebble is a tree of four comparisons. UPLC itself,
//  since protocol version 11, can `case` on an integer: one step picks one of
//  sixteen branches.
//
//  This script takes the compiled contract, replaces the body of `walk` with
//  that single `case` (sixteen branches, the hashes written out), and writes
//  the result to bench/out/pebble-int-switch.flat. Nothing else changes, so
//  the difference it makes is what a `match` on an `int` compiled to a UPLC
//  `case` would buy. The patched program is checked by the same conformance
//  suite ( test/int-switch.test.ts ) and measured by bench/bench.ts.
// ===========================================================================

import {
    Application, Builtin, Case, Lambda, UPLCProgram, UPLCVar, compileUPLC, parseUPLC,
    type UPLCTerm,
} from "@harmoniclabs/buildooor";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PEBBLE_FLAT } from "../offchain/src/contract.ts";

export const INT_SWITCH_FLAT = fileURLToPath( new URL( "./out/pebble-int-switch.flat", import.meta.url ) );

const BLAKE2B_256 = ( Builtin.blake2b_256 as unknown as { builtinTag: number } ).builtinTag;

function children( t: UPLCTerm ): UPLCTerm[]
{
    if( t instanceof Lambda ) return [ t.body ];
    if( t instanceof Application ) return [ t.func, t.arg ];
    if( t instanceof Case ) return [ t.constrTerm, ...t.continuations ];
    const any = t as unknown as Record<string, unknown>;
    const out: UPLCTerm[] = [];
    for( const key of [ "delayedTerm", "termToForce", "terms" ] )
    {
        const v = any[ key ];
        if( Array.isArray( v ) ) out.push( ...v as UPLCTerm[] );
        else if( v && typeof v === "object" ) out.push( v as UPLCTerm );
    }
    return out;
}

function count( t: UPLCTerm, pred: ( t: UPLCTerm ) => boolean ): number
{
    return ( pred( t ) ? 1 : 0 ) + children( t ).reduce( ( n, c ) => n + count( c, pred ), 0 );
}

const isHash = ( t: UPLCTerm ) => t instanceof Builtin && ( t as unknown as { builtinTag: number } ).builtinTag === BLAKE2B_256;

/** `walk`: the one function of two arguments whose body is a tree of `case`s over 32 hashes and nothing else */
function findWalk( t: UPLCTerm, found: Lambda[] = [] ): Lambda[]
{
    if(
        t instanceof Lambda && t.body instanceof Lambda && t.body.body instanceof Case
        && count( t.body.body, isHash ) === 32
        && count( t.body.body, x => x instanceof Lambda ) === 0
    ) found.push( t );
    for( const c of children( t ) ) findWalk( c, found );
    return found;
}

export function withIntSwitch( flat: Uint8Array ): Uint8Array
{
    const program = parseUPLC( flat, "flat" );
    const walks = findWalk( program.body );
    if( walks.length !== 1 ) throw new Error( `expected to find walk once in the compiled contract, found it ${walks.length} times` );

    // inside `lam d ( lam x ... )`: x is variable 0, d is variable 1
    const hashed = ( times: number ): UPLCTerm => {
        let term: UPLCTerm = new UPLCVar( 0 );
        for( let i = 0; i < times; i++ ) term = new Application( Builtin.blake2b_256, term );
        return term;
    };
    const inner = walks[0].body as Lambda;
    ( inner as { body: UPLCTerm } ).body = new Case(
        new UPLCVar( 1 ),
        Array.from( { length: 16 }, ( _, digit ) => hashed( 15 - digit ) )
    );
    return new Uint8Array( compileUPLC( new UPLCProgram( program.version, program.body ) ) );
}

if( process.argv[1] === fileURLToPath( import.meta.url ) )
{
    const original = new Uint8Array( readFileSync( PEBBLE_FLAT ) );
    const patched = withIntSwitch( original );
    mkdirSync( fileURLToPath( new URL( "./out/", import.meta.url ) ), { recursive: true } );
    writeFileSync( INT_SWITCH_FLAT, patched );
    console.log( `written: bench/out/pebble-int-switch.flat  (${original.length} -> ${patched.length} bytes)` );
}
