# The Plinth (PlutusTx) port: notes

`src/WinternitzVault.hs` and `src/Wots.hs` are the Winternitz vault of
`onchain/pebble`, written in Plinth with the same parameter, datum and
redeemers. They exist for comparison: the contract that is deployed is the
Pebble one. This is a plain cabal project (no nix) that compiles them to UPLC
1.1.0 for PlutusV3 at protocol version 11.

## Build and run

```sh
cd onchain/plutus
cabal update                     # once, on a machine without the package indexes
cabal build all -j
cabal run -v0 export-script -- out/winternitz_vault.hex
```

The last command prints:

```
wrote out/winternitz_vault.hex
  UPLC version : 1.1.0
  script size  : 1504 bytes
  script hash  : 59c0128f9010e0993b7c0f576bae108596b06e12cc5144cf4e0d03d2
```

`out/winternitz_vault.hex` holds the hex of the `serialiseCompiledCode` bytes:
the flat-encoded UPLC program wrapped in one CBOR byte string. It is the
script still waiting for its parameter, the genesis UTxO; the off-chain code
applies it (`offchain/src/contract.ts`), and the tests, the benchmark and
`VAULT_SCRIPT=plinth npm run e2e` read this file. `export-script` refuses to
write a script that is not UPLC 1.1.0, or that the ledger would reject as
malformed at protocol version 11 (for example one that uses a builtin not yet
available).

cardano-crypto-class needs libblst 0.3.14 or newer, found through pkg-config.
If the system's is older, build a newer one and point `PKG_CONFIG_PATH` at it
whenever cabal re-solves (the first build, and after any change to
`cabal.project` or the `.cabal` file):

```sh
export PKG_CONFIG_PATH="/path/to/blst/lib/pkgconfig:$PKG_CONFIG_PATH"
```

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

## Build time (16 cores)

- plutus 1.72.0.0 from nothing: about 19 minutes for its 15 packages
  (plutus-core, plutus-tx, plutus-ledger-api, plutus-metatheory,
  plutus-tx-plugin and their Cardano dependencies), with the Hackage
  dependencies already built.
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

1. **libblst.** cardano-crypto-class needs 0.3.14 or newer; with an older
   one the solver fails with `pkg-config package libblst>=0.3.14, not found in
   the pkg-config database`. See "Build and run" above.

2. **The index-states are pinned** in `cabal.project`, so that the build plan
   is reproducible. A newer Hackage state also solves; it only picks newer
   dependencies.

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
   (1.73.0.0 was released on 2026-11-30 and has not been tried here.)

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
