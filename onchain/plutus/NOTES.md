# Plinth (PlutusTx) skeleton: notes

A minimal cabal project that compiles a PlutusV3 validator written in Haskell
to UPLC 1.1.0 and writes it to a file. Target: Cardano preprod at protocol
version 11.

## Build and run

```sh
cd onchain/plutus
export PKG_CONFIG_PATH="$HOME/.local/opt/blst-0.3.15/lib/pkgconfig:/usr/local/lib/pkgconfig"
cabal build all -j
cabal run -v0 export-script -- out/placeholder.hex
```

The last command prints:

```
wrote out/placeholder.hex
  UPLC version : 1.1.0
  script size  : 30 bytes
  script hash  : 88aeaefcb285fe5d3e1155ef25583cd03f0161cd4a03c99f8b0f7b2e
```

`out/placeholder.hex` holds the hex of the `serialiseCompiledCode` bytes: the
flat-encoded UPLC program wrapped in one CBOR byte string (`581c 010100...`).
The script hash is `blake2b_224(0x03 ++ bytes)`. `export-script` refuses to
write a script that is not UPLC 1.1.0, or that the ledger would reject as
malformed at protocol version 11 (for example one that uses a builtin not yet
available).

On a machine without the cabal package index, run `cabal update` once first.

## Versions resolved

| Package | Version |
|---|---|
| GHC | 9.6.6 (ghcup, pinned with `with-compiler`) |
| cabal-install | 3.12.1.0 |
| plutus-core, plutus-tx, plutus-tx-plugin, plutus-ledger-api | 1.72.0.0 |
| plutus-metatheory | 1.72.0.0 (the certifier, a dependency of the plugin) |
| cardano-crypto-class | 2.5.1.0 |
| index-state | Hackage 2025-10-17T00:26:22Z, CHaP 2026-10-17T12:00:00Z |

The version is chosen in one place, `constraints:` in `cabal.project`.
1.71.0.0 is also built in the store; the comment there says how to go back.

## Build time (16 cores)

- plutus 1.72.0.0 from nothing: 19 min for its 15 packages (plutus-core,
  plutus-tx, plutus-ledger-api, plutus-metatheory, plutus-tx-plugin and their
  Cardano dependencies) on a busy machine, then 27 s for this package. About
  160 Hackage packages were already in `~/.cabal/store` and were reused.
- The first build of this project, on 1.71.0.0 with plutus-core, plutus-tx and
  plutus-ledger-api already in the store, took 8 min 26 s (451 s for 29
  dependencies, 55 s for this package).
- Later builds: about 10 s to recompile one Plinth module and relink, 1 s when
  nothing changed.

## Plinth compiler options

Set once in the `plinth` stanza of `winternitz-plutus.cabal`, as
`-fplugin-opt Plinth.Plugin:<option>`:

| Option | Default | Why it is set |
|---|---|---|
| `target-version=1.1.0` | 1.2.0 | UPLC 1.2.0 is only accepted from protocol version 12 |
| `remove-trace` | off | Drops every `trace` call and its message, also inside `check` and `traceError` |

Every optimisation pass is on by default (`optimize`, the PIR and UPLC
simplifiers with 12 iterations each, CSE with 4, `inline-constants`,
`inline-fix`, `apply-to-case`, `hoist-polymorphic-builtins`,
`datatypes=SumsOfProducts`). `datatypes=SumsOfProducts` is what turns matches on
Bool, Integer, List and Pair into a UPLC `case`.

The same stanza sets the `Strict` extension and the eight GHC flags the Plinth
docs ask for (`-fno-ignore-interface-pragmas`, `-fno-omit-interface-pragmas`,
`-fno-full-laziness`, `-fno-spec-constr`, `-fno-specialise`, `-fno-strictness`,
`-fno-unbox-strict-fields`, `-fno-unbox-small-strict-fields`), plus
`-fobject-code` for `cabal repl`.

## Gotchas

1. **The system libblst is too old.** `/usr/local` has libblst 0.3.10, and
   cardano-crypto-class needs 0.3.14 or newer. Without the `PKG_CONFIG_PATH`
   line above the solver fails with `pkg-config package libblst>=0.3.14, not
   found in the pkg-config database`. blst 0.3.15 is already installed under
   `~/.local/opt/blst-0.3.15`, and the plutus packages in the store were built
   against it. The variable is needed whenever cabal re-solves: on the first
   build, and after any change to `cabal.project` or to the `.cabal` file, even
   adding a module. Keep it exported.

2. **Reusing the store needs these exact index-states.** The plutus packages
   in `~/.cabal/store` were built against Hackage as of 2025-10-17. With a
   newer Hackage state (2026-10-07 was tried) the plan picks newer dependencies
   and rebuilds plutus-core, plutus-tx and plutus-ledger-api.

3. **The plugin module is `Plinth.Plugin`.** `PlutusTx.Plugin` was removed in
   1.63. GHC silently ignores `-fplugin-opt PlutusTx.Plugin:...`: no warning,
   and the option has no effect.

4. **The plugin targets UPLC 1.2.0 by default** since 1.71. The chain rejects
   such a script at protocol version 11 (`PlutusCoreLanguageNotAvailableError`).
   The options table in the 1.71 docs still says 1.1.0.

5. **Do not use plutus-tx-plugin 1.71.0.0 for this target.** It emits `case`
   on `Data` even when targeting UPLC 1.1.0. The chain only supports that from
   protocol version 12 with UPLC 1.2.0, so the script compiles, passes the
   well-formedness check, and then fails at run time with `Casing on data is
   not supported`. On 1.71.0.0 this hit `caseData`, every `unsafeFromBuiltinData`
   derived by `makeIsDataIndexed` / `unstableMakeIsData` (so `Maybe` and the
   whole typed `PlutusLedgerApi.V3` context), and in `PlutusLedgerApi.Data.V3`
   the field accessor functions and patterns such as
   `SpendingScript _ (Just datum)`. 1.72.0.0 fixes it; all of these were
   re-run on 1.72.0.0 and pass. This is why the project is on 1.72.0.0.

6. **`$$(compile [|| ... ||])` only installs the plugin's compilation pass.**
   The automatic `Strict`, GHC flags and `INLINEABLE` pragmas of recent plugin
   versions need `-fplugin Plinth.Plugin`, so here they are set by hand: flags
   and `Strict` in the cabal file, `INLINEABLE` on every on-chain function.

7. **`asData` also generates a function `match<Type>`** (for `data Action` it
   is `matchAction`), so do not use that name yourself.

## Verified at protocol version 11

Compiled with this project's options and evaluated as PlutusV3 at protocol
version 11 with plutus-ledger-api 1.72.0.0 (`evaluateScriptCounting`, builtin
semantics variant E), against a sample spending and minting context. The same
scripts gave the same results in `@harmoniclabs/plutus-machine` 3.1.0. Budgets
use plutus-core's default cost model, not preprod's protocol parameters.

- `PlutusLedgerApi.Data.V3` record patterns: `txInfoInputs`, `txInfoOutputs`,
  `txInfoMint`, the redeemer, `SpendingScript (TxOutRef id ix) (Just (Datum d))`
  and `MintingScript cs`. Use record patterns, not the accessor functions: for
  the same two fields the accessors cost 7.0M CPU and 198 bytes against 1.05M
  and 51 bytes.
- Fields as raw `BuiltinData`: walk the constructor fields with
  `BI.casePair (BI.unsafeDataAsConstr d)` and `BI.unsafeCaseList`, then pass the
  field straight to `BI.serialiseData`. List casing is cheaper than
  `BI.head`/`BI.tail` (529k against 808k CPU to reach field 2).
- A two-constructor type declared with `asData`, matched with its pattern
  synonyms or with the generated `match<Type>`.
- List indexing: `BI.head (BI.drop i xs)` (the `dropList` builtin) or
  `BI.indexArray (BI.listToArray xs) i`. `PlutusTx.Data.List.(!!)` walks the
  list and cost about twice as much for index 7.
- Token quantity: `valueOf value cs tn`, or the `lookupCoin` builtin on the raw
  value.
- `caseInteger i [b0, .., b15]` compiles to one UPLC `case` with 16 branches.
  The list has to be a literal; an index outside it fails the script.
