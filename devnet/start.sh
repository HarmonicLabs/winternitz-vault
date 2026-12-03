#!/usr/bin/env bash
# Starts again the devnet that devnet/bootstrap.sh made and devnet/stop.sh
# stopped: same chain, same keys, same vaults. Takes a few seconds.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEV="$ROOT/.devnet"
D="$DEV/data"
MAGIC=42
export CARDANO_NODE_SOCKET_PATH="$D/socket/node1/sock"

[ -d "$D/node-data/node1/db" ] || { echo "no devnet to start: run devnet/bootstrap.sh first"; exit 1; }
bash "$ROOT/devnet/stop.sh" >/dev/null 2>&1 || true
sleep 2

run_node() { # node name, then any forging arguments
  local n="$1"; shift
  rm -f "$D/socket/$n/sock"
  nohup cardano-node run --config "$D/configuration.yaml" --topology "$D/node-data/$n/topology.json" \
    --database-path "$D/node-data/$n/db" --socket-path "$D/socket/$n/sock" \
    --port "$(cat "$D/node-data/$n/port")" --host-addr 127.0.0.1 "$@" > "$DEV/$n.log" 2>&1 &
}
run_node node2
run_node node3
run_node node1 \
  --shelley-kes-key "$D/pools-keys/pool1/kes.skey" \
  --shelley-vrf-key "$D/pools-keys/pool1/vrf.skey" \
  --shelley-operational-certificate "$D/pools-keys/pool1/opcert.cert" \
  --byron-delegation-certificate "$D/pools-keys/pool1/byron-delegation.cert" \
  --byron-signing-key "$D/pools-keys/pool1/byron-delegate.key"

block() { cardano-cli query tip --testnet-magic $MAGIC 2>/dev/null | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).block)}catch(e){console.log('')}})"; }
for _ in $(seq 1 60); do sleep 2; FIRST=$(block); [ -n "$FIRST" ] && break; done
[ -n "${FIRST:-}" ] || { echo "the nodes did not come up; see $DEV/node1.log"; exit 1; }
# it is forging again when the tip moves
for _ in $(seq 1 90); do sleep 2; NOW=$(block); [ -n "$NOW" ] && [ "$NOW" -gt "$FIRST" ] && { echo "== devnet running again: block $NOW"; exit 0; }; done
echo "the nodes are up but no new block was made; see $DEV/node1.log"; exit 1
