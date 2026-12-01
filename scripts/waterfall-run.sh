#!/usr/bin/env bash
# Waterfall Quest, end to end, unattended: prep -> every stage -> verified completion.
#
#   scripts/waterfall-run.sh w19
#   SKIP_PREP=1 scripts/waterfall-run.sh w19      # account already trained and funded
#   FROM=supplies scripts/waterfall-run.sh w19    # resume mid-chain
#
# Why this exists: the quest was first completed on `w06` by hand, stage by stage, which proves the
# stages work and proves nothing about whether they are *reproducible*. This runs them in order, on
# one account, with the same bounded-batch contract as everything else, and stops at the first
# stage that fails so a partial run leaves a readable trail.
#
# The stages and why the order is what it is:
#
#   prep  combat    the two dungeons (hobgoblins, then zombies/moss giants) kill a 10-25 HP account.
#                   This is not optional polish: three attempts on w06 died at 12-34 HP, and the
#                   identical program ran clean at 49 HP with a real Strength level.
#   prep  gold      a rope (25 gp) + 18 runes (72 gp) are ~100 gp a fresh account does not have.
#                   Pickpocketing Lumbridge's men is the cheapest route and trains a skill while
#                   doing it.
#   start           Almera, `p_choice2` option 2 — sets stage 1.
#   raft            raft -> island -> forced Hudon dialogue — stage 2 (needed before the bookcase).
#   escape          "Swim to" off the island: fail coord (2527,3413), 8 damage, no rope needed.
#   book            bookcase #1989 on L1 (2520,3426) then read it — stage 3.
#   supplies        rope (Khazard 25 gp) + fishing net (Gerrant 5 gp); RUNES=0 keeps the pack light.
#   food            fish + cook ~10 shrimps at the Lumbridge range — the dungeons' damage budget.
#   golrie          cellar ladder (2533,3155) -> crate #1990 -> A key -> gate #1991 -> Golrie: pebble.
#   bank            deposit the net/axe, keep pebble + food + rope + coins (the tomb refuses tools).
#   tomb            pebble on the tombstone (2558,3444) -> chest #1994 amulet -> coffin #1993 urn.
#   supplies        the 18 runes (6 air, 6 water, 6 earth).
#   enter           raft -> rope on the rock (8 tiles south) -> rope on the dead tree -> ledge door.
#   pillars         crate #1999 -> A key -> both doors #2002 -> 18 placements -> statue #2006 -> chalice #2014.
#
# Anything that fails leaves its log in runs/ — read that before re-running.

set -uo pipefail

BOT=${1:?usage: waterfall-run.sh <bot> [--from <stage>]}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT" || exit 1
export RS_BOT_ENV="$ROOT/bots/$BOT/bot.local.env"
[ -f "$RS_BOT_ENV" ] || { echo "[wf-run] FAIL: no env profile $RS_BOT_ENV" >&2; exit 1; }

FROM=${FROM:-prep}
SKIP_PREP=${SKIP_PREP:-0}
STAGES=(start raft escape book supplies food pray golrie pray2 bank tomb surface supplies2 enter pillars)
if [ "$SKIP_PREP" != "1" ]; then STAGES=(prep "${STAGES[@]}"); fi

# Skip everything before $FROM.
if [ "$FROM" != "prep" ]; then
    keep=0
    for i in "${!STAGES[@]}"; do
        [ "${STAGES[$i]}" = "$FROM" ] && keep=$i
    done
    if [ "$keep" -gt 0 ]; then STAGES=("${STAGES[@]:$keep}"); fi
fi

run_stage() { # <label> <script> [env assignments...]
    local label=$1 script=$2; shift 2
    local start=$(date +%s)
    echo "[wf-run] == $label ($script) =="
    if ! env "$@" SCRIPT_TIMEOUT=${SCRIPT_TIMEOUT:-900} bash scripts/batch.sh "$BOT" "$script" 2>&1 | tee /tmp/wf-$BOT-$label.log | grep -E "^\[batch\] RESULT"; then
        echo "[wf-run] FAIL at $label — log: /tmp/wf-$BOT-$label.log" >&2
        return 1
    fi
    if ! grep -q "verdict=PASS" /tmp/wf-$BOT-$label.log; then
        echo "[wf-run] FAIL at $label (not PASS) — log: /tmp/wf-$BOT-$label.log" >&2
        tail -5 /tmp/wf-$BOT-$label.log >&2
        return 1
    fi
    echo "[wf-run] ok $label ($(( $(date +%s) - start ))s)"
}

state() { # <python expression over d> — read the bot's published state
    python3 - "$BOT" "$1" <<'PY'
import json, sys
bot, expr = sys.argv[1], sys.argv[2]
try:
    d = json.load(open(f"bots/{bot}/status.local.json"))
except Exception:
    print(""); raise SystemExit
lv = d.get("levels") or {}
lv = {k: (v.get("level") if isinstance(v, dict) else v) for k, v in lv.items()}
inv = d.get("inventory") or []
coins = sum(c for n, c in inv if n == "Coins")
q = {x["name"]: x["status"] for x in (d.get("quests") or [])}
names = [n for n, _ in inv]
print(eval(expr))
PY
}

for stage in "${STAGES[@]}"; do
    case "$stage" in
    prep)
        # Build a capable account in the order that keeps it alive: a net and food first (both
        # safe), then combat (safe only once there is food to eat), then money (safe once HP is
        # high). The two earlier orders both lost accounts: combat-first died at 7/26 HP on the
        # Lumbridge men with `food 0`, and gold-first died at 10/26 from stun damage.
        net=$(state "'Small fishing net' in names")
        if [ "$net" != "True" ]; then
            run_stage prep-net waterfall.ts STAGE=supplies RUNES=0 ROPE=0 || exit 1
        else
            echo "[wf-run] prep-net skipped (net already held)"
        fi
        food=$(state 'sum(c for n, c in inv if n in ("Shrimps", "Anchovies", "Bread", "Trout"))')
        if [ "${food:-0}" -lt 4 ]; then
            run_stage prep-food food.ts FOOD_TARGET=12 RAWS_PER_PASS=10 || echo "[wf-run] WARN food short (continuing)"
        else
            echo "[wf-run] prep-food skipped (food $food)"
        fi
        hp=$(state 'lv.get("Hitpoints") or 10')
        if [ "${hp:-10}" -lt 40 ]; then
            run_stage prep-combat combat.ts COMBAT_PUMP=${COMBAT_PUMP:-strength} DURATION_MS=${COMBAT_MS:-660000} \
                HUNT_X=${HUNT_X:-3230} HUNT_Z=${HUNT_Z:-3295} || exit 1
        else
            echo "[wf-run] prep-combat skipped (HP $hp)"
        fi
        coins=$(state 'coins')
        if [ "${coins:-0}" -lt 150 ]; then
            run_stage prep-gold thieve.ts DURATION_MS=${THIEVE_MS:-300000} || exit 1
            echo "[wf-run] coins now: $(state 'coins')"
        else
            echo "[wf-run] prep-gold skipped (coins $coins)"
        fi
        ;;
    start)     run_stage start waterfall.ts STAGE=start || exit 1 ;;
    raft)      run_stage raft waterfall.ts STAGE=raft || exit 1 ;;
    escape)    run_stage escape waterfall.ts STAGE=escape || exit 1 ;;
    book)      run_stage book waterfall.ts STAGE=book || exit 1 ;;
    supplies)  run_stage supplies-lite waterfall.ts STAGE=supplies RUNES=0 || exit 1 ;;
    food)
        hp=$(state 'lv.get("Hitpoints") or 10')
        run_stage food food.ts FOOD_TARGET=10 RAWS_PER_PASS=8 || echo "[wf-run] WARN food incomplete (continuing)"
        ;;
    pray)
        # Protect from Melee before the dungeon legs. Needs Prayer 43 (The Restless Ghost gives 47);
        # it sets incoming melee damage to 0 and lasts ~39 s per charge, which is longer than any
        # crossing here. Skipped quietly when the account has not done the Ghost quest.
        if [ "$(state 'lv.get("Prayer") or 1')" -ge 43 ]; then
            run_stage pray pray.ts MODE=both || echo "[wf-run] WARN prayer not up (continuing — HP guard is the fallback)"
        else
            echo "[wf-run] pray skipped (Prayer $(state 'lv.get("Prayer") or 1') < 43; run quest_ghost.ts first)"
        fi
        ;;
    pray2)
        if [ "$(state 'lv.get("Prayer") or 1')" -ge 43 ]; then
            run_stage pray-again pray.ts MODE=both || echo "[wf-run] WARN prayer not up before the tomb"
        fi
        ;;
    golrie)    run_stage golrie waterfall.ts STAGE=golrie || exit 1 ;;
    bank)
        # Optional. The tomb stage drops disposable junk (logs, raw food) itself, so a bank trip is
        # only needed when the account carries a tool it must keep — and that trip is 782 tiles
        # through wolf country, which is the most dangerous part of the whole run.
        if [ "${SKIP_BANK:-0}" = "1" ]; then
            echo "[wf-run] bank skipped (SKIP_BANK=1)"
        else
            run_stage bank-pre-tomb bank.ts KEEP="Glarial's pebble,Shrimps,Anchovies,Rope,Coins" WITHDRAW="" || exit 1
        fi
        ;;
    tomb)      run_stage tomb waterfall.ts STAGE=tomb DROP=${DROP:-} || exit 1 ;;
    surface)
        # The tomb stage can end 30 tiles from its own ladder, inside a room of zombies and a moss
        # giant; nothing routes out of a basement without the climb, so leave explicitly.
        run_stage surface surface.ts || exit 1
        ;;
    supplies2) run_stage supplies-runes waterfall.ts STAGE=supplies || exit 1 ;;
    enter)     run_stage enter waterfall.ts STAGE=enter || exit 1 ;;
    pillars)   run_stage pillars waterfall.ts STAGE=pillars || exit 1 ;;
    esac
done

echo "[wf-run] final state:"
bun scripts/status.ts "$BOT" 2>/dev/null | head -6
echo "[wf-run] journal: $(state 'q.get("Waterfall Quest")')  attack: $(state 'lv.get("Attack")')  strength: $(state 'lv.get("Strength")')  qp: $(python3 -c "
import json;d=json.load(open('bots/$BOT/status.local.json'));print(d.get('questPoints'))")"
