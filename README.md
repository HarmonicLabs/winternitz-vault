# Winternitz Vault

**Post-quantum smart wallets for Cardano, today, with no hard fork.**

A Winternitz vault is a Cardano address whose funds move only with a
hash-based one-time signature, checked by a Plutus script. No elliptic-curve
key has any say over what it holds, so an attacker who can forge Ed25519
signatures (the thing a large quantum computer would make possible) gains
nothing against it.

It needs nothing from the ledger that is not already there. The signature
scheme lives in the script, not in the protocol: the contract is an ordinary
PlutusV3 script that runs under protocol version 11, which is what mainnet and
preprod run now.

> **Status.** Experimental and unaudited: testnets only. The contract has been
> run end to end against a real `cardano-node` 11.0 on a local devnet at
> protocol version 11: genesis, deposits, key-rotating spends, a signed spend
> given another collateral, hostile transactions refused, and script budgets
> equal to the node's. It has not been deployed to preprod yet; the commands
> to do so are [below](#on-preprod).

## Why

Every Cardano address is ultimately controlled by an Ed25519 key, and Shor's
algorithm breaks Ed25519. Replacing it in the ledger means a hard fork, new
address formats and a migration of every wallet.

Hash-based signatures need nothing but a hash function, and Plutus has
`blake2b_256`. A script can therefore verify one, and an address locked by
that script is as safe as the hash. The [Winternitz one-time
signature](https://en.wikipedia.org/wiki/Hash-based_cryptography) is the
smallest scheme of the family to verify: 67 short hash chains and a
2,144-byte signature.

## How it works

```
                 ┌─────────────────── the vault's address ───────────────────┐
  any wallet ───►│  deposit    deposit    …     key UTxO:  NFT + Key{ keyHash } │
 (plain payment) └─────┬──────────┬───────────────────┬───────────────────────┘
                       │allowSpend│allowSpend          │unlock( signature, … )
                       ▼          ▼                    ▼
                 ┌──────────────────── one transaction ───────────────────────┐
                 │  payments …           key UTxO:  NFT + Key{ nextKeyHash }   │
                 └────────────────────────────────────────────────────────────┘
```

A Winternitz key signs **once**, so a vault cannot simply be "the address of a
key". Instead the address is permanent and the key rotates:

- The vault keeps the hash of its *current* key in the datum of one UTxO, the
  **key UTxO**, marked by an NFT that exists once and never leaves the address.
- **`genesis`** mints that NFT into the first key UTxO. It requires a given
  UTxO to be spent, so it runs exactly once, and it makes the script, the
  address and the NFT unique to one vault.
- **`unlock`** spends the key UTxO. It checks the Winternitz signature against
  the current key hash, and requires the NFT to go back to the same address
  under the hash of the *next* key, which must differ from the current one.
- **`allowSpend`** spends any other UTxO of the address, whatever its datum,
  provided the key UTxO is spent in the same transaction. One signature
  therefore authorises a whole transaction, however many UTxOs it gathers.

So a vault is funded by **plain payments to its address, from any wallet,
with no datum**, as many times as you like; and every spend rotates the key.

### What is signed

The signature travels in the redeemer, and the transaction hash commits to
the redeemers, so a signature cannot cover the transaction hash. The vault
signs what decides where the value goes, exactly as the script sees it:

```
message = blake2b_256( serialiseData( tx.inputs ) ++ serialiseData( tx.outputs ) )
```

Every recipient, amount and datum is fixed by the owner, the next key
included; the signature is good for these inputs only. Anyone who sees it in
the mempool can do no more than submit the same payments. With inputs and
outputs fixed, value conservation fixes the fee and the mint too.

Collateral, reference inputs and the validity interval are deliberately *not*
signed. If the collateral gets spent before the transaction lands, the same
signature authorises a rebuilt transaction, and the key does not have to sign
a second time.

### The scheme

| | |
|---|---|
| Hash | blake2b-256 |
| Winternitz parameter | w = 16: one hex digit of the message per chain |
| Chains | 64 for the message digest + 3 for the checksum |
| Signature | 67 × 32 = 2,144 bytes |
| Key hash (the datum) | blake2b-256 of the 67 chain ends, 32 bytes |

Whoever sees a signature can walk any chain forward, that is, sign a larger
digit. The checksum (the sum of `15 - digit` over the message) is what stops
them: a message with a larger digit has a smaller checksum, and one of its
three chains would have to go backwards.

## What you can and cannot rely on

**The script guarantees**

- Nothing leaves the vault's address without a valid Winternitz signature, by
  the key currently in the key UTxO, of the transaction's inputs and outputs.
- The NFT stays at the address, under a well-formed key that differs from the
  one that just signed. It cannot be minted again or burnt.
- No Ed25519 signature is ever checked.

**What is still classical**

- Cardano requires collateral, from an ordinary key, for any script
  transaction. Its owner signs the transaction, but that signature authorises
  nothing in the vault, and collateral is only taken if a script fails.
- The wallet that pays for the genesis transaction.
- The chain itself: block production and the script hash of the address
  (224 bits, so about 112 bits against a quantum preimage search) are
  Cardano's, not the vault's. This protects *custody*; it does not make
  Cardano post-quantum.

**What the owner must do**

- **Never sign twice with one key.** One signature leaves a forgery as hard as
  inverting the hash. A second one, of another message, reveals more of the
  key: forging a third then takes about 2^61 hashes in the typical case, and
  2^36 or less (minutes on a GPU) one time in ten; after three signatures it
  is about 2^31. None of this needs a quantum computer. The script enforces
  rotation on chain; off chain, the tooling here records every signed message
  in a ledger file *before* releasing the signature, keeps the signed
  transaction, and refuses to sign a different message with a used key
  (`resubmit` sends the same transaction again).
- Keep the master seed. Keys are derived from it in order (key 0 is the
  genesis key, key *i* + 1 follows key *i*), so the seed alone finds the
  vault's current key.

**Known limits**

- A signed transaction commits to an exact fee. If protocol parameters change
  between signing and inclusion so that the fee no longer suffices, the key
  has signed and the transaction cannot land.
- A deposit that carries only a datum *hash* cannot be gathered unless the
  datum itself is known.
- The UTxO that holds the published script, and the minimum ada of the key
  UTxO, stay in the vault: there is no "close" operation.

## What it costs

At preprod's (and mainnet's) current prices, with the script referenced:

| | |
|---|---:|
| Spend: key UTxO alone, one payment | 0.350 ada |
| Each further UTxO gathered in the same transaction | ≈ 0.007 ada |
| Genesis transaction | 0.316 ada |
| Script | 1,501 bytes |
| `unlock`, 405 chain steps | 287M CPU steps, 0.51M memory units (3% of a transaction's limits) |
| `allowSpend`, per UTxO | 14.7M CPU steps, 45K memory units |

How much a signature costs to check depends on the message: between 45 and
990 hash-chain steps, 506 on average. The fee has to be known before the
message is, so the builder fixes a step allowance first (405 by default) and
then looks for a message within it, raising the fee by one lovelace per try.
At that allowance about one message in 230 qualifies, and the saving on the
execution budget is more than ten times what the search costs.

## Try it

```sh
npm install
npm run build          # compiles the Pebble contract (and the Aiken port: needs aiken 1.1.24)
npm test               # pebble tests, then the TypeScript ones
```

### On a local devnet

Needs `cardano-node`, `cardano-cli` and `cardano-testnet` 11.x on `PATH`.

```sh
npm run devnet         # a 3-node devnet at protocol version 11, about four minutes
npm run e2e            # genesis, deposits, three spends, what the node must refuse
npm run devnet:stop    # and `npm run devnet:start` brings the same chain back in seconds
```

`npm run e2e` also asks the node what each script costs and compares it with
what buildooor computed: they must be equal to the unit.

### On preprod

No account or API key is needed: chain access goes through Koios' public
endpoint (set `BLOCKFROST_PROJECT_ID` to use Blockfrost instead).

```sh
npm run vault -- init                        # makes .vault/preprod, prints the wallet address
# send the wallet ~20 test ada from the preprod faucet, then:
npm run vault -- genesis                     # creates the vault
npm run vault -- deposit 50                  # or pay to the vault address from any wallet
npm run vault -- status
npm run vault -- spend addr_test1... 10      # key 0 signs, key 1 takes over
```

`.vault/` holds the wallet key, the master seed, the record of what each key
signed, and the vault's own script. It is git-ignored. Back up the seed, and
never restore an old ledger file next to a newer chain state.

A vault *is* its script: recompiling the contract, with any change or another
compiler version, gives another script and another address for the same
genesis UTxO. So an existing vault is always loaded from the script saved in
its `vault.json`, never from the current build.

## How it is tested

- **`pebble test`** (13 tests): the verifier's parts against plain loops, and
  whole signatures made by the TypeScript reference implementation, the
  cheapest and the costliest included.
- **A conformance suite** (`test/conformance.ts`, 22 cases) of whole
  transactions, honest and hostile, evaluated as a node evaluates them: a
  second genesis, a burn, the NFT leaving the address, a reused or malformed
  next key, a signature of other inputs or outputs, inputs that vouch for
  themselves or for each other, the key of another vault. The same suite runs
  against every build of the contract.
- **The builders** (`test/tx.test.ts`): what `buildGenesis` and `buildSpend`
  return is valid as it is, balanced, within its declared budget and fee; a
  key refuses a second message; a signed spend takes another collateral.
- **`serialiseData`** off chain against Plutus' own test vector and against
  the machine's builtin, since a signature depends on those exact bytes.
- **End to end on a real ledger** (`npm run e2e`): everything above is checked
  by plutus-machine, a JavaScript evaluator, so the whole flow is also run
  against `cardano-node`. The node must accept what should work, must refuse
  what should not *for the right reason* (a failed script, not a malformed
  transaction), and must compute the same script budgets, to the unit.

## Layout

```
onchain/pebble/     the contract: src/index.pebble, the verifier: src/wots.pebble
onchain/aiken/      the same contract in Aiken, for comparison
onchain/plutus/     the same contract in Plinth (PlutusTx), for comparison
offchain/src/       TypeScript on @harmoniclabs/buildooor
  wots.ts             the reference signer and verifier
  message.ts          what a signature signs; serialiseData.ts: the node's exact encoding
  contract.ts         parameter, address, datum, redeemers
  tx.ts               buildGenesis, buildSpend
  keychain.ts         keys from a seed, and the ledger of what they signed
  session.ts          a vault on disk and on a chain
  chain/              devnet (cardano-cli), Koios, Blockfrost
scripts/            vault.ts (the CLI), e2e.ts, gen-pebble-vectors.ts
test/               conformance.ts: one suite of honest and hostile transactions for all three scripts
bench/              bench.ts and its results
devnet/             bootstrap.sh, stop.sh
```

## Pebble, Aiken, Plinth

The contract that is deployed is the Pebble one. It is also written in Aiken
and in Plinth (PlutusTx), with the same parameter, datum and redeemers, so
that the same off-chain code, the same conformance suite and the same
benchmark run against all three.

<!-- bench:begin -->
| | Pebble 0.6.1 | Aiken 1.1.24 | Plinth 1.72.0.0 |
|---|---:|---:|---:|
| Script size (bytes) | 1,501 | 1,967 | 1,545 |
| `unlock`, 405 chain steps: CPU steps | 287.3M | 353.3M | 289.3M |
| `unlock`, 405 chain steps: memory units | 514.5K | 756.3K | 574.2K |
| — one chain step: CPU / memory | 266,729 / 204 | 266,729 / 204 | 266,729 / 204 |
| `allowSpend`, per UTxO: CPU steps | 14.7M | 25.4M | 11.7M |
| `allowSpend`, per UTxO: memory units | 45.5K | 74.7K | 45.9K |
| `genesis`: CPU steps | 18.0M | 29.1M | 16.8M |
| `genesis`: memory units | 52.6K | 87.9K | 66.2K |
| Spend, key UTxO alone: fee (lovelace) | 350,413 | 375,507 | 354,098 |
| Spend gathering 5 more UTxOs: fee (lovelace) | 385,842 | 432,798 | 389,125 |

Full tables: [bench/results.md](bench/results.md) (`npm run bench`).
<!-- bench:end -->

How they are compared:

- **Same algorithm, written the same way.** The verifier is the same in the
  three languages, down to the shape of its loops; so is the contract logic.
  Each uses its language's ordinary constructs and default compiler settings:
  Pebble's `contract` and `state`, Aiken's typed validator and standard
  library, Plinth's data-backed ledger API (`PlutusLedgerApi.Data.V3`) and
  `asData` types. The hot loop calls builtins directly in all three.
- **Same transactions.** `bench/bench.ts` builds real transactions with the
  off-chain code, and only the script differs.
- **Same signature cost.** The message depends on the script's hash, and a
  signature's cost on the message, so every `unlock` is reported for the same
  405 chain steps. This is exact: the verifier's cost is linear in the steps.
- **Same evaluator**, with preprod's cost model: the machine buildooor uses.
  Each build was also run end to end on the devnet
  (`VAULT_SCRIPT=aiken npm run e2e`, `VAULT_SCRIPT=plinth npm run e2e`), where
  the node computed the same budgets.

What the numbers say:

- The hashing itself costs the same everywhere: a chain step is one builtin
  call in all three. The differences are in everything around it: reading the
  script context, the loop over the digits, and how a conditional compiles.
- Pebble and Plinth end up within about 1% of each other on the fee of a
  spend. Pebble is ahead on memory in `unlock` and on script size, Plinth on
  CPU in `allowSpend` and `genesis`.
- Aiken is about 7% above Pebble on the fee of a simple spend and 12% when
  five more UTxOs are gathered. Two things show: its conditionals compile to
  `ifThenElse` with delayed branches where Pebble and Plinth emit a UPLC
  `case` on the boolean (available since protocol version 11), and its
  standard library walks a list to index it where the other two call the
  `dropList` builtin, so its `allowSpend` also grows with the input's
  position.

`bench/results.md` ends with an experiment: the compiled Pebble contract with
its four-comparison digit dispatch patched into a single UPLC `case` on the
integer, which Pebble cannot express yet (Plinth can, with `caseInteger`). It
saves a further 9% CPU and 18% memory in `unlock`, and the node accepts it
(`VAULT_SCRIPT=int-switch npm run e2e`).

## License

[Apache-2.0](LICENSE)
