#!/usr/bin/env bash
# Breadth-first progression for one account: the cheapest levels first.
#
#   scripts/breadth-run.sh w11
#   COMBAT_MS=600000 scripts/breadth-run.sh w11     # shorter training block
#   ONLY=ghost scripts/breadth-run.sh w11
#
# Why this order, in numbers measured on this world (`bots/bogocat/lab_log.md`):
#
#   quest_ghost   2 minutes -> Prayer 1 -> 47 (+46 levels) and 1 quest point. Also the *only*
#                 cheap route to Protect from Melee (Prayer 43), which zeroes all melee damage
#                 — the single biggest survivability lever the fleet has.
#   quest_cooks   3 minutes -> Cooking +7,500 (+~28 levels) and 1 quest point.
#   combat        10 minutes -> HP 10 -> 38-46 and Strength 1 -> 53-61 (+80-96 total levels).
#                 Strength is the damage multiplier, and every point of damage is Hitpoints xp.
#
# Run one bot at a time per quest: the quest items (bucket, eggs, milk, the skull) are shared map
# spawns, and two accounts sweeping at once race for them — measured on 2026-12-02, where w11 and w18
# both failed Cook's Assistant on "no bucket: index has one at (3225,3294) but pickup failed".
#
# The board metric is `total_level DESC, playtime ASC`, and the first levels of a skill are the
# cheapest, so a level-10 account is worth far more per logged-in tick than a hero account (#37).
# Every stage logs out cleanly through `batch.sh`; a failure is reported and the run continues,
# because a breadth sweep is only useful if one broken quest does not stop the other twelve.

set -uo pipefail

BOT=${1:?usage: breadth-run.sh <bot>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT" || exit 1
export RS_BOT_ENV="$ROOT/bots/$BOT/bot.local.env"
[ -f "$RS_BOT_ENV" ] || { echo "[breadth] FAIL: no env profile $RS_BOT_ENV" >&2; exit 1; }

ONLY=${ONLY:-all}
COMBAT_MS=${COMBAT_MS:-600000}
HUNT_X=${HUNT_X:-3230}
HUNT_Z=${HUNT_Z:-3295}
STAGES=(ghost cooks combat)
if [ "$ONLY" != "all" ]; then STAGES=($ONLY); fi

state() {
    python3 - "$BOT" "$1" <<'PY'
import json, sys
bot, expr = sys.argv[1], sys.argv[2]
try:
    d = json.load(open(f"bots/{bot}/status.local.json"))
except Exception:
    print(""); raise SystemExit
lv = d.get("levels") or {}
lv = {k: (v.get("level") if isinstance(v, dict) else v) for k, v in lv.items()}
q = {x["name"]: x["status"] for x in (d.get("quests") or [])}
print(eval(expr))
PY
}

before_total=$(state 'sum(v or 0 for v in lv.values())')
echo "[breadth] $BOT starts at total level ${before_total:-?} (Prayer $(state 'lv.get("Prayer")') )"

run() { # <label> <script> [env...]
    local label=$1 script=$2; shift 2
    local start; start=$(date +%s)
    local attempts=${ATTEMPTS:-2}
    echo "[breadth] == $label =="
    for attempt in $(seq 1 "$attempts"); do
        # A lite client left behind by an earlier run takes over the session and the new one gets
        # "Bot client disconnected during script execution" — two clients for one bot fight, they do
        # not share. Clear the slot before every attempt.
        pkill -f "lite/runner.ts ${BOT}$" 2>/dev/null && sleep 2

        env "$@" SCRIPT_TIMEOUT=${SCRIPT_TIMEOUT:-600} bash scripts/batch.sh "$BOT" "$script" > "/tmp/breadth-$BOT-$label.log" 2>&1
        if grep -q "verdict=PASS" "/tmp/breadth-$BOT-$label.log"; then
            grep -E "^\[batch\] RESULT" "/tmp/breadth-$BOT-$label.log" | tail -1
            echo "[breadth] $label ok in $(( $(date +%s) - start ))s (attempt $attempt)"
            return 0
        fi
        # The quest programs are retryable: a stale dialog page or a shared map item another bot
        # picked up first (bucket, eggs, milk) both fail cleanly and succeed on a second pass.
        echo "[breadth] $label attempt $attempt failed: $(grep -E '── Error' "/tmp/breadth-$BOT-$label.log" | tail -1)"
        sleep 3
    done
    echo "[breadth] $label GAVE UP after $attempts attempts (log /tmp/breadth-$BOT-$label.log)"
    return 0
}

for stage in "${STAGES[@]}"; do
    case "$stage" in
    ghost)
        if [ "$(state 'q.get("The Restless Ghost")')" = "complete" ]; then
            echo "[breadth] ghost already complete"
        else
            run ghost quest_ghost.ts
        fi
        ;;
    cooks)
        if [ "$(state 'q.get("Cook'"'"'s Assistant")')" = "complete" ]; then
            echo "[breadth] cooks already complete"
        else
            run cooks quest_cooks.ts
        fi
        ;;
    combat)
        if [ "$(state 'lv.get("Hitpoints") or 10')" -ge 40 ]; then
            echo "[breadth] combat skipped (HP $(state 'lv.get("Hitpoints")'))"
        else
            run combat combat.ts COMBAT_PUMP=strength DURATION_MS="$COMBAT_MS" HUNT_X="$HUNT_X" HUNT_Z="$HUNT_Z"
        fi
        ;;
    esac
done

after_total=$(state 'sum(v or 0 for v in lv.values())')
echo "[breadth] RESULT $BOT total ${before_total:-?} -> ${after_total:-?} " \
     "(HP $(state 'lv.get("Hitpoints")') Str $(state 'lv.get("Strength")') Prayer $(state 'lv.get("Prayer")') " \
     "quests $(state 'sum(1 for v in q.values() if v == "complete")'))"
