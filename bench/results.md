### Script

|  | Pebble<br>pebble 0.6.1 | Aiken<br>aiken 1.1.24 | Plinth<br>plutus-tx-plugin 1.72.0.0 |
|---|---:|---:|---:|
| size on chain (bytes) | 1,501 | 1,967 (+31.0%) | 1,545 (+2.9%) |
| fee to reference it, per transaction (lovelace) | 22,665 | 29,655 (+30.8%) | 23,325 (+2.9%) |

### `unlock`: one signature of 405 chain steps, key UTxO alone, one payment

|  | Pebble<br>pebble 0.6.1 | Aiken<br>aiken 1.1.24 | Plinth<br>plutus-tx-plugin 1.72.0.0 |
|---|---:|---:|---:|
| CPU steps | 287,281,470 | 353,277,044 (+23.0%) | 289,311,756 (+0.7%) |
| memory units | 514,515 | 756,268 (+47.0%) | 574,208 (+11.6%) |
| execution fee (lovelace) | 50,401 | 69,108 (+37.1%) | 53,992 (+7.1%) |
| — of which fixed: CPU | 179,256,225 | 245,251,799 (+36.8%) | 181,286,511 (+1.1%) |
| — of which fixed: memory | 431,895 | 673,648 (+56.0%) | 491,588 (+13.8%) |
| — per chain step: CPU | 266,729 | 266,729 | 266,729 |
| — per chain step: memory | 204 | 204 | 204 |

### `allowSpend`: each further UTxO of the vault in the same transaction

|  | Pebble<br>pebble 0.6.1 | Aiken<br>aiken 1.1.24 | Plinth<br>plutus-tx-plugin 1.72.0.0 |
|---|---:|---:|---:|
| CPU steps | 14,728,286 | 25,429,858 (+72.7%) | 11,721,042 (−20.4%) |
| memory units | 45,466 | 74,663 (+64.2%) | 45,873 (+0.9%) |
| execution fee (lovelace) | 3,686 | 6,142 (+66.6%) | 3,492 (−5.3%) |

### `genesis`: minting the key NFT

|  | Pebble<br>pebble 0.6.1 | Aiken<br>aiken 1.1.24 | Plinth<br>plutus-tx-plugin 1.72.0.0 |
|---|---:|---:|---:|
| CPU steps | 18,044,851 | 29,082,109 (+61.2%) | 16,814,480 (−6.8%) |
| memory units | 52,558 | 87,926 (+67.3%) | 66,234 (+26.0%) |
| transaction fee (lovelace) | 316,400 | 360,244 (+13.9%) | 320,972 (+1.4%) |

### Whole spend transactions (script referenced, preprod prices)

|  | Pebble<br>pebble 0.6.1 | Aiken<br>aiken 1.1.24 | Plinth<br>plutus-tx-plugin 1.72.0.0 |
|---|---:|---:|---:|
| 1 input: fee (lovelace) | 350,413 | 375,507 (+7.2%) | 354,098 (+1.1%) |
| 1 input: transaction size (bytes) | 2,641 | 2,641 | 2,641 |
| 2 inputs: fee (lovelace) | 357,047 | 385,277 (+7.9%) | 360,943 (+1.1%) |
| 2 inputs: transaction size (bytes) | 2,695 | 2,697 (+0.1%) | 2,695 |
| 6 inputs: fee (lovelace) | 385,842 | 432,798 (+12.2%) | 389,125 (+0.9%) |
| 6 inputs: transaction size (bytes) | 2,911 | 2,921 (+0.3%) | 2,911 |

### Experiment: what an integer `switch` would be worth to Pebble

Pebble 0.6.1 can only branch on an integer by comparing it, so the verifier picks
how many times to hash with a tree of four comparisons per digit. UPLC can `case`
on an integer directly. Below, the compiled Pebble contract as it is, and with that
tree replaced by one `case` of sixteen branches (`bench/int-switch.ts`); the patched
script passes the same conformance suite. The patch leaves the fifteen now unused
comparison closures in the script, so a compiler doing this natively would save a
little more in size and at start-up.

|  | Pebble 0.6.1 | with `walk` as one `case` |
|---|---:|---:|
| script size (bytes) | 1,501 | 1,605 (+6.9%) |
| `unlock`, 405 chain steps: CPU steps | 287,281,470 | 260,525,154 (−9.3%) |
| `unlock`, 405 chain steps: memory units | 514,515 | 420,447 (−18.3%) |
| `unlock`: execution fee (lovelace) | 50,401 | 43,044 (−14.6%) |
| spend, key UTxO alone: fee (lovelace) | 350,413 | 344,052 (−1.8%) |

