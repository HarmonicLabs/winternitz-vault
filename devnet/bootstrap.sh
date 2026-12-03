#!/usr/bin/env bash
# A local 3-node devnet at protocol version 11 with the full PlutusV3 cost
# model: the ledger preprod and mainnet run, on this machine, in about four
# minutes.
#
# Adapted from the Pebble examples (pebble/examples/devnet):
#   1. generate a cardano-testnet environment (keys, genesis, topologies);
#   2. restart it at protocol version 11;
#   3. install the 350-parameter PlutusV3 cost model by governance action
#      (without it the builtins added at PV11 are priced at ~2^63).
#
# Needs cardano-node, cardano-cli and cardano-testnet (11.x) on PATH.
# Everything it writes is under .devnet/ ; stop the nodes with devnet/stop.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEV="$ROOT/.devnet"
D="$DEV/data"
MAGIC=42
ANCHOR_PORT=8898
export CARDANO_CLI="${CARDANO_CLI:-$(command -v cardano-cli)}"
export CARDANO_NODE="${CARDANO_NODE:-$(command -v cardano-node)}"
export CARDANO_NODE_SOCKET_PATH="$D/socket/node1/sock"

bash "$ROOT/devnet/stop.sh" >/dev/null 2>&1 || true

echo "== 1/3  generate a cardano-testnet environment"
mkdir -p "$DEV"
if [ -d "$D" ]; then mv "$D" "$DEV/data.old.$(date +%s)"; fi
nohup cardano-testnet cardano --testnet-magic $MAGIC --output-dir "$D" > "$DEV/cardano-testnet.log" 2>&1 &
for _ in $(seq 1 90); do
  [ -f "$D/utxo-keys/utxo1/utxo.skey" ] && [ -f "$D/pools-keys/pool1/kes.skey" ] && break
  sleep 2
done
[ -f "$D/utxo-keys/utxo1/utxo.skey" ] || { echo "cardano-testnet wrote no environment; see $DEV/cardano-testnet.log"; exit 1; }
sleep 5

echo "== 2/3  restart it at protocol version 11"
bash "$ROOT/devnet/stop.sh" >/dev/null 2>&1 || true
sleep 3
SS=$(date -u -d '+25 seconds' +%Y-%m-%dT%H:%M:%SZ)
SS_POSIX=$(date -u -d "$SS" +%s)
node -e '
const fs=require("fs"), D=process.argv[1], ss=process.argv[2], posix=Number(process.argv[3]);
const sh=JSON.parse(fs.readFileSync(D+"/shelley-genesis.json"));
sh.systemStart=ss; sh.protocolParams.protocolVersion={major:11,minor:0};
fs.writeFileSync(D+"/shelley-genesis.json",JSON.stringify(sh,null,2));
// the byron start time (POSIX seconds) must be the shelley system start
const by=JSON.parse(fs.readFileSync(D+"/byron-genesis.json"));
by.startTime=posix;
fs.writeFileSync(D+"/byron-genesis.json",JSON.stringify(by,null,2));
const cfg=JSON.parse(fs.readFileSync(D+"/configuration.yaml"));
cfg.ExperimentalHardForksEnabled=true;
cfg.TestDijkstraHardForkAtEpoch=0;
cfg["LastKnownBlockVersion-Major"]=11;
fs.writeFileSync(D+"/configuration.yaml",JSON.stringify(cfg,null,2));
' "$D" "$SS" "$SS_POSIX"
SHH=$(cardano-cli hash genesis-file --genesis "$D/shelley-genesis.json")
BYH=$(cardano-cli byron genesis print-genesis-hash --genesis-json "$D/byron-genesis.json")
node -e 'const fs=require("fs"),D=process.argv[1];const c=JSON.parse(fs.readFileSync(D+"/configuration.yaml"));c.ShelleyGenesisHash=process.argv[2];c.ByronGenesisHash=process.argv[3];fs.writeFileSync(D+"/configuration.yaml",JSON.stringify(c,null,2));' "$D" "$SHH" "$BYH"

run_node() { # node name, then any forging arguments; the port is the one its peers' topologies name
  local n="$1"; shift
  rm -rf "$D/node-data/$n/db"; rm -f "$D/socket/$n/sock"
  nohup cardano-node run --config "$D/configuration.yaml" --topology "$D/node-data/$n/topology.json" \
    --database-path "$D/node-data/$n/db" --socket-path "$D/socket/$n/sock" \
    --port "$(cat "$D/node-data/$n/port")" --host-addr 127.0.0.1 "$@" > "$DEV/$n.log" 2>&1 &
  echo "   $n: pid $!, port $(cat "$D/node-data/$n/port")"
}
run_node node2
run_node node3
run_node node1 \
  --shelley-kes-key "$D/pools-keys/pool1/kes.skey" \
  --shelley-vrf-key "$D/pools-keys/pool1/vrf.skey" \
  --shelley-operational-certificate "$D/pools-keys/pool1/opcert.cert" \
  --byron-delegation-certificate "$D/pools-keys/pool1/byron-delegation.cert" \
  --byron-signing-key "$D/pools-keys/pool1/byron-delegate.key"

tip() { cardano-cli query tip --testnet-magic $MAGIC 2>/dev/null || true; }
field() { node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d)['$1'])}catch(e){console.log('')}})"; }
for _ in $(seq 1 80); do
  sleep 3
  BLOCK=$(tip | field block)
  [ -n "$BLOCK" ] && [ "$BLOCK" != "undefined" ] && [ "$BLOCK" -ge 1 ] && break
done
echo "   forging: block $(tip | field block), era $(tip | field era)"
cardano-cli query protocol-parameters --testnet-magic $MAGIC --out-file "$D/pparams.json"

echo "== 3/3  install the full PlutusV3 cost model by governance action"
W="$DEV/gov"; rm -rf "$W"; mkdir -p "$W"
GEN_SKEY="$D/utxo-keys/utxo1/utxo.skey"
GEN_ADDR=$(cardano-cli address build --payment-verification-key-file "$D/utxo-keys/utxo1/utxo.vkey" --testnet-magic $MAGIC)
node -e '
const fs=require("fs");
const B=require(process.argv[1]+"/node_modules/@harmoniclabs/buildooor");
const pp=JSON.parse(fs.readFileSync(process.argv[2]+"/pparams.json"));
const def=B.defaultProtocolParameters.costModels.PlutusScriptV3;
const v3=B.costModelV3Keys.map(k=>Number(def[k]));
fs.writeFileSync(process.argv[3]+"/costmodel.json", JSON.stringify({PlutusV1:pp.costModels.PlutusV1, PlutusV2:pp.costModels.PlutusV2, PlutusV3:v3}));
console.log("   PlutusV3 cost model:", pp.costModels.PlutusV3.length, "->", v3.length, "parameters");
' "$ROOT" "$D" "$W"

if [ "$(node -e "console.log(require('$D/pparams.json').costModels.PlutusV3.length)")" -lt 350 ]; then
  echo '{"body":{"title":"install the full PV11 PlutusV3 cost model"}}' > "$W/anchor.json"
  AHASH=$(cardano-cli hash anchor-data --file-binary "$W/anchor.json")
  ( cd "$W" && python3 -m http.server $ANCHOR_PORT >/dev/null 2>&1 & echo $! > "$W/httpd.pid" )
  trap 'kill $(cat "$W/httpd.pid") 2>/dev/null || true' EXIT
  sleep 1

  cardano-cli conway governance action create-protocol-parameters-update --testnet \
    --governance-action-deposit 1000000 \
    --deposit-return-stake-verification-key-file "$D/stake-delegators/delegator1/staking.vkey" \
    --anchor-url "http://127.0.0.1:$ANCHOR_PORT/anchor.json" --anchor-data-hash "$AHASH" \
    --cost-model-file "$W/costmodel.json" --out-file "$W/action.gov"

  first_utxo() { cardano-cli query utxo --address "$GEN_ADDR" --testnet-magic $MAGIC --out-file "$W/g.json"; node -e "console.log(Object.keys(require('$W/g.json'))[0])"; }
  txid() { cardano-cli conway transaction txid --tx-file "$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const s=d.trim();try{console.log(JSON.parse(s).txhash)}catch(e){console.log(s)}})"; }

  cardano-cli conway transaction build --testnet-magic $MAGIC --tx-in "$(first_utxo)" --change-address "$GEN_ADDR" \
    --proposal-file "$W/action.gov" --out-file "$W/act.raw"
  cardano-cli conway transaction sign --testnet-magic $MAGIC --tx-body-file "$W/act.raw" --signing-key-file "$GEN_SKEY" --out-file "$W/act.signed"
  ACT_TXID=$(txid "$W/act.signed")
  cardano-cli conway transaction submit --testnet-magic $MAGIC --tx-file "$W/act.signed"
  echo "   action: $ACT_TXID#0"
  sleep 6

  VOTES=(); SIGNERS=(--signing-key-file "$GEN_SKEY")
  for i in 1 2 3; do
    cardano-cli conway governance vote create --yes --governance-action-tx-id "$ACT_TXID" --governance-action-index 0 \
      --drep-verification-key-file "$D/drep-keys/drep$i/drep.vkey" --out-file "$W/vote$i.gov"
    VOTES+=(--vote-file "$W/vote$i.gov"); SIGNERS+=(--signing-key-file "$D/drep-keys/drep$i/drep.skey")
  done
  cardano-cli conway transaction build --testnet-magic $MAGIC --tx-in "$(first_utxo)" --change-address "$GEN_ADDR" \
    "${VOTES[@]}" --out-file "$W/votes.raw"
  cardano-cli conway transaction sign --testnet-magic $MAGIC --tx-body-file "$W/votes.raw" "${SIGNERS[@]}" --out-file "$W/votes.signed"
  cardano-cli conway transaction submit --testnet-magic $MAGIC --tx-file "$W/votes.signed"
  echo "   voted; waiting for the action to be enacted (two epoch boundaries)"

  for _ in $(seq 1 60); do
    sleep 5
    cardano-cli query protocol-parameters --testnet-magic $MAGIC --out-file "$D/pparams.json" 2>/dev/null || true
    N=$(node -e "console.log(require('$D/pparams.json').costModels.PlutusV3.length)" 2>/dev/null || echo 0)
    [ "$N" -ge 350 ] && break
  done
fi

cardano-cli query protocol-parameters --testnet-magic $MAGIC --out-file "$D/pparams.json"
node -e "const p=require('$D/pparams.json');console.log('== devnet ready: protocol version',JSON.stringify(p.protocolVersion),'| PlutusV3 cost model:',p.costModels.PlutusV3.length,'parameters')"
