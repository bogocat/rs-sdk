#!/usr/bin/env bash
# Run many local-world bots concurrently and report how they actually did.
#
#   scripts/fleet.sh list                                  # bots with a local profile
#   scripts/fleet.sh run <script.ts> <duration_ms> [bot...] # default: every local bot
#   scripts/fleet.sh results                               # newest run's table, again
#
# Each bot gets its own lite client + script process (the supported shape: the gateway
# fans state out per username). Starts are staggered to avoid a login storm, and engine
# CPU/RSS is sampled while the fleet runs so "how many can we pilot" has a number.
#
# What it does NOT do: one process driving many bots (server/webclient/src/lite/swarm.ts
# does that, ~4x faster, but it bypasses the SDK/gateway and so is not agent-controllable).

set -uo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
STATE="$ROOT/runs/local"
mkdir -p "$STATE"

local_bots() {
    for f in "$ROOT"/bots/*/bot.local.env; do
        [ -f "$f" ] || continue
        basename "$(dirname "$f")"
    done
}

case "${1:-}" in
    list)
        for b in $(local_bots); do echo "$b"; done
        ;;
    run)
        SCRIPT=${2:?usage: fleet.sh run <script.ts> <duration_ms> [bot...]}
        DURATION=${3:?usage: fleet.sh run <script.ts> <duration_ms> [bot...]}
        shift 3
        STAMP=$(date -u +%Y%m%dT%H%M%SZ)
        RUN="$STATE/fleet-$STAMP"
        mkdir -p "$RUN"
        if [ $# -gt 0 ]; then BOTS=("$@"); else mapfile -t BOTS < <(local_bots); fi
        [ ${#BOTS[@]} -gt 0 ] || { echo "[fleet] no bots with a local profile; run scripts/new-bot.sh <name>" >&2; exit 1; }

        echo "[fleet] ${#BOTS[@]} bots: ${BOTS[*]}"
        echo "[fleet] script=$SCRIPT duration=${DURATION}ms  run=$RUN"

        ENGINE_PID=$(cat "$STATE/engine.pid" 2>/dev/null || true)
        HZ=$(getconf CLK_TCK 2>/dev/null || echo 100)
        # Instantaneous engine cpu from /proc/<pid>/stat deltas: `ps -o %cpu` reports an
        # average over the process lifetime, which sat at 19% regardless of load and hid
        # the cost of adding bots. Bot cpu comes from ps averaged over each runner's short
        # lifetime, which for these runs is close to instantaneous.
        cpu_ticks() { awk '{print $14+$15}' "/proc/$1/stat" 2>/dev/null || echo 0; }
        ( prev_e=$([ -n "${ENGINE_PID:-}" ] && cpu_ticks "$ENGINE_PID" || echo 0)
          while :; do
              sleep 2
              TS=$(date +%s)
              RUNNERS=$(pgrep -fc "lite/runner.ts" || echo 0)
              if [ -n "${ENGINE_PID:-}" ] && kill -0 "$ENGINE_PID" 2>/dev/null; then
                  cur_e=$(cpu_ticks "$ENGINE_PID")
                  eng=$(( (cur_e - prev_e) * 100 / HZ / 2 ))
                  prev_e=$cur_e
                  # Only this fleet's lite clients + their script processes: `ps -C bun`
                  # also counts the engine, the gateway and every unrelated bun on the box.
                  BOTCPU=$(ps -eo %cpu=,rss=,args= 2>/dev/null \
                      | awk '/lite\/runner\.ts|rs-sdk\/bots\/|rs-sdk\/sdk\/runner/ {c+=$1; r+=$2} END {printf "%d,%d", c, r/1024}')
                  LOAD=$(cut -d' ' -f1 /proc/loadavg)
                  echo "$TS,$eng,$RUNNERS,${BOTCPU:-0,0},$LOAD"
              fi
          done ) >"$RUN/resources.csv" &
        SAMPLER=$!

        # Bot i chops at spot i: sharing one tree cluster makes them fell each other's
        # trees ("Tree was felled by someone else") until every one of them stalls.
        SPOTS_X=(3195 3205 3185 3212 3178 3190 3200 3216 3182 3208 3196 3210)
        SPOTS_Z=(3222 3240 3235 3220 3250 3215 3230 3244 3228 3236 3248 3224)

        PIDS=()
        i=0
        for b in "${BOTS[@]}"; do
            ( RS_BOT_ENV="$ROOT/bots/$b/bot.local.env" DURATION_MS="$DURATION" PACE="${PACE:-1}" \
              CHOP_X="${SPOTS_X[$((i % ${#SPOTS_X[@]}))]}" CHOP_Z="${SPOTS_Z[$((i % ${#SPOTS_Z[@]}))]}" \
              SCRIPT_TIMEOUT=$(( DURATION / 1000 + 90 )) \
              timeout $(( DURATION / 1000 + 240 )) \
              bash "$ROOT/scripts/batch.sh" "$b" "$SCRIPT" ) >"$RUN/$b.log" 2>&1 &
            PIDS+=($!)
            i=$((i + 1))
            sleep 1.5
        done
        for pid in "${PIDS[@]}"; do wait "$pid"; done
        kill "$SAMPLER" 2>/dev/null

        echo "run=$STAMP" >"$RUN/meta"
        echo "script=$SCRIPT" >>"$RUN/meta"
        echo "duration_ms=$DURATION" >>"$RUN/meta"
        echo "bots=${BOTS[*]}" >>"$RUN/meta"
        echo "$RUN" >"$STATE/last-fleet-run"

        # Resource summary: engine CPU/RSS and how many lite runners were actually up.
        if [ -s "$RUN/resources.csv" ]; then
            awk -F, '{ if ($2>maxc) maxc=$2; if ($4>maxb) maxb=$4; if ($5>maxr) maxr=$5; if ($3>maxn) maxn=$3; if ($6>maxl) maxl=$6; c++ }
                 END { printf "[fleet] engine peak %d%% of a core | bot processes peak %d%% combined | %.0f MiB | max runners %d | load %s\n",
                              maxc, maxb, maxr, maxn, maxl }' "$RUN/resources.csv"
        fi

        python3 - "$RUN" "${BOTS[@]}" <<'PY'
import json, os, re, sys
run = sys.argv[1]
bots = sys.argv[2:]
print(f"\n{'bot':7}{'verdict':8}{'actions':>8}{'ticks':>7}{'xp':>8}{'act/s':>7}{'ticks/s':>8}{'wc':>4}  note")
rows = []
for b in bots:
    log = os.path.join(run, f'{b}.log')
    rc, verdict, status_path, reason, script_json = '?', 'MISSING', None, '', {}
    script_log = None
    for line in (open(log, errors='replace') if os.path.exists(log) else []):
        m = re.search(r'\[batch\] RESULT bot=\S+ script=\S+ rc=(\S+) verdict=(\S+)( reason="([^"]*)")? status=(\S*) script_log=(\S*)', line)
        if m:
            rc, verdict = m.group(1), m.group(2)
            reason = m.group(4) or ''
            status_path = m.group(5) or None
            script_log = m.group(6) or None
    # The script's own summary goes to the batch's script log, not the fleet log.
    if script_log and os.path.exists(script_log):
        for line in open(script_log, errors='replace'):
            i = line.find('{"elapsedMs"')
            if i >= 0:
                try: script_json = json.loads(line[i:])
                except Exception: pass

    actions = ticks = xp = 0
    lvl = ''
    if status_path and os.path.exists(status_path):
        st = json.load(open(status_path))
        lb = st.get('lastBatch', {})
        actions, ticks = lb.get('actions', 0), lb.get('ticks', 0)
        xp = sum(v for v in (lb.get('xpGained') or {}).values() if v > 0)
        lvl = st.get('levels', {}).get('Woodcutting', '')
        if verdict == 'MISSING':
            verdict = lb.get('verdict', 'MISSING')
        if not reason and lb.get('error'):
            reason = lb['error']
    elif verdict == 'MISSING':
        last = ''
        if os.path.exists(log):
            lines = [l.rstrip() for l in open(log, errors='replace') if l.strip()]
            last = lines[-1][:60] if lines else ''
        reason = reason or f'no RESULT line; last: {last}'

    aps = script_json.get('perSecond', '')
    tps = script_json.get('ticksPerSecond', '')
    if script_json.get('msPerChop'):
        reason = (reason + f" ms/chop={script_json['msPerChop']}").strip()
    print(f"{b:7}{verdict:8}{actions:>8}{ticks:>7}{xp:>8}{str(aps):>7}{str(tps):>8}{str(lvl):>4}  {reason[:60]}")
    rows.append((b, verdict, xp, rc, aps))
passed = [r for r in rows if r[1] == 'PASS']
withxp = [r for r in rows if r[2] > 0]
print(f"\n{len(passed)}/{len(rows)} verdict PASS; {len(withxp)}/{len(rows)} produced xp")
if passed and not withxp:
    rates = [r[4] for r in rows if isinstance(r[4], (int, float))]
    if rates:
        print(f"aggregate probe rate: {sum(rates):.1f} actions/s across {len(rates)} bots "
              f"(mean {sum(rates)/len(rates):.1f}/s per bot)")
PY
        echo "[fleet] per-bot logs: $RUN/"
        ;;
    results)
        RUN=$(cat "$STATE/last-fleet-run" 2>/dev/null)
        [ -d "$RUN" ] || { echo "[fleet] no previous run" >&2; exit 1; }
        cat "$RUN/meta"
        grep -h "PASS\|FAIL" "$RUN"/*.log | head -40
        ;;
    *)
        echo "usage: fleet.sh {list|run <script.ts> <duration_ms> [bot...]|results}" >&2
        exit 1
        ;;
esac
