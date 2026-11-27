#!/usr/bin/env bash
# Fair A/B: community server through the local gateway vs the server's own gateway.
#
#   RUNS=3 DURATION_MS=120000 scripts/ab-gateway.sh [bot] [script.ts]
#
# Alternates the two arms (local, remote, local, remote, ...) so drift in world state
# (tree respawn crowding, other players, server load) lands on both arms instead of
# biasing whichever ran first. Every run is a normal bounded batch: it logs out, so
# playtime is charged per run and the hiscores flush.
#
# Reports per-run chops, ms/chop, ticks and xp/tick, then the per-arm mean with the
# sample size. The comparable metric is chops/hour and xp/tick; xp/hour is not
# comparable across levels (a log is worth more xp at a higher level).

set -uo pipefail

BOT=${1:-bogocat}
SCRIPT=${2:-woodcut.ts}
RUNS=${RUNS:-3}
DURATION_MS=${DURATION_MS:-120000}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
LOCAL_ENV=${LOCAL_ENV:-bots/$BOT/bot.community-local.env}
REMOTE_ENV=${REMOTE_ENV:-bots/$BOT/bot.community-remote.env}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
CSV="$ROOT/runs/ab-$BOT-$STAMP.csv"

echo "arm,run,rc,chops,msPerChop,ticks,xpGained,xpPerTick" >"$CSV"

run_arm() {
    local arm=$1 profile=$2 run=$3
    local before_log
    before_log=$(ls -t "$ROOT"/runs/*-script.log 2>/dev/null | head -1)
    echo "── arm=$arm run=$run  ($profile, ${DURATION_MS}ms)" >&2
    ( cd "$ROOT" && RS_BOT_ENV="$profile" WOODCUT_MS="$DURATION_MS" bash scripts/batch.sh "$BOT" "$SCRIPT" ) >&2
    local rc=$?

    local log
    log=$(ls -t "$ROOT"/runs/*-script.log 2>/dev/null | head -1)
    [ "$log" = "$before_log" ] && { echo "[ab] no new script log for arm=$arm run=$run" >&2; return 1; }

    python3 - "$arm" "$run" "$rc" "$log" "$ROOT/bots/$BOT/status.json" "$CSV" <<'PY'
import json, sys
arm, run, rc, log, status_path, csv_path = sys.argv[1:7]
summary = {}
for line in open(log, errors='replace'):
    i = line.find('{"elapsedMs"')
    if i >= 0:
        try:
            summary = json.loads(line[i:])
        except Exception:
            pass
try:
    st = json.load(open(status_path))
    batch = st.get('lastBatch', {})
except Exception:
    batch = {}
ticks = batch.get('ticks') or 0
xp = sum(v for v in (batch.get('xpGained') or {}).values() if v > 0)
xp_per_tick = xp / ticks if ticks else 0
row = [arm, str(run), str(rc), str(summary.get('chops', '')), str(summary.get('msPerChop', '')),
       str(ticks), str(xp), f"{xp_per_tick:.2f}"]
print(','.join(row))
with open(csv_path, 'a') as f:
    f.write(','.join(row) + '\n')
print(f"[ab] arm={arm} run={run} rc={rc} chops={summary.get('chops','?')} ms/chop={summary.get('msPerChop','?')} ticks={ticks} xp/tick={xp_per_tick:.2f}", file=sys.stderr)
PY
}

for run in $(seq 1 "$RUNS"); do
    run_arm local "$LOCAL_ENV" "$run"
    sleep 12   # one login per batch, spaced (TAKEOVER_MIN_MS = 10s on the engine)
    run_arm remote "$REMOTE_ENV" "$run"
    sleep 12
done

echo
echo "raw: $CSV"
python3 - "$CSV" <<'PY'
import csv, statistics, sys
rows = list(csv.DictReader(open(sys.argv[1])))
def num(r, k):
    try: return float(r[k])
    except (TypeError, ValueError): return None
print(f"{'arm':8}{'n':>3}{'chops':>7}{'ms/chop':>10}{'chops/hr':>10}{'ticks':>8}{'xp/tick':>9}")
for arm in ('local', 'remote'):
    sel = [r for r in rows if r['arm'] == arm]
    chops = [num(r, 'chops') for r in sel]; chops = [c for c in chops if c is not None]
    msc = [num(r, 'msPerChop') for r in sel]; msc = [m for m in msc if m]
    rate = [num(r, 'xpPerTick') for r in sel]; rate = [x for x in rate if x]
    ticks = [num(r, 'ticks') for r in sel]; ticks = [t for t in ticks if t]
    if not sel:
        continue
    mean_chops = statistics.mean(chops) if chops else 0
    mean_ms = statistics.mean(msc) if msc else 0
    mph = 3_600_000 / mean_ms if mean_ms else 0
    print(f"{arm:8}{len(sel):>3}{mean_chops:>7.1f}{mean_ms:>10.0f}{mph:>10.0f}{statistics.mean(ticks) if ticks else 0:>8.0f}{statistics.mean(rate) if rate else 0:>9.2f}")
PY
