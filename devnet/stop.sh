#!/usr/bin/env bash
# Stops the nodes of this project's devnet (and nothing else on the machine).
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
D="$ROOT/.devnet/data"
pgrep -f "cardano-testnet cardano .*--output-dir $D" | xargs -r kill 2>/dev/null
pgrep -f "cardano-node run .*$D/" | xargs -r kill 2>/dev/null
exit 0
