#!/usr/bin/env bash
# Bounded batch job for an rs-sdk bot (plan v2 §1 / §5).
#
#   scripts/batch.sh <bot> <script.ts>
#   RS_BOT_ENV=bots/<bot>/bot.local.env scripts/batch.sh <bot> <script.ts>
#
# RS_BOT_ENV selects the env profile (default bots/<bot>/bot.env). The lite client reads
# it via BOT_ENV_PATH (fork patch) and the vars are exported for the script process, so
# one bot directory can target the community server and the local world without
# rewriting credentials between runs.
#
# Contract: the script MUST end with the in-game logout (2458). A batch that ends any
# other way (idle / disconnected / error) is a FAILED batch: the character keeps
# accruing playtime and the hiscores never flush.
#
# Pass condition (verified, not assumed):
#   - script exits 0
#   - runner log contains "Game session ended (logged-out)"
# Errors, in ascending severity: script rc != 0, runner exit != 1, no logged-out line.

set -uo pipefail

BOT=${1:?usage: batch.sh <bot> <script.ts>}
SCRIPT=${2:?usage: batch.sh <bot> <script.ts>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
ENV_FILE=${RS_BOT_ENV:-$ROOT/bots/$BOT/bot.env}
[ -f "$ENV_FILE" ] || { echo "[batch] FAIL: env profile not found: $ENV_FILE" >&2; exit 1; }
export BOT_ENV_PATH=$(cd "$(dirname "$ENV_FILE")" && pwd)/$(basename "$ENV_FILE")

# Export the profile into this shell so the script process inherits it (sdk/runner.ts
# short-circuits its own bot.env lookup once BOT_USERNAME+PASSWORD are set).
set -a
# shellcheck disable=SC1090
. "$BOT_ENV_PATH"
set +a

RUNS="$ROOT/runs"; mkdir -p "$RUNS"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)

# Observation layer (docs/AGENT-DESIGN.md §3-4): a JSONL action trace plus
# bots/<bot>/status.json. RS_TRACE=0 turns the trace off (status stays on).
export RS_STATUS=1
export RS_TRACE=${RS_TRACE:-1}
export RS_TRACE_SESSION="$BOT-$STAMP-$(basename "$SCRIPT" .ts)"
export RS_TRACE_TIER=${RS_TRACE_TIER:-T0}
export RS_TRACE_ACTOR=${RS_TRACE_ACTOR:-script}
# Per-run status copy so a supervisor can attribute a verdict to this run, not to
# whatever the bot last wrote. Read this, never bots/<bot>/status.json, for fleet tables.
export RS_STATUS_OUT="$RUNS/$BOT-$STAMP-status.json"
RUNNER_LOG="$RUNS/$BOT-$STAMP-runner.log"
SCRIPT_LOG="$RUNS/$BOT-$STAMP-script.log"

fail() {
    echo "[batch] FAIL: $*" >&2
    echo "[batch] RESULT bot=$BOT script=$SCRIPT rc=${SCRIPT_RC:-?} verdict=FAIL reason=\"$*\" status=${RS_STATUS_OUT:-} script_log=$SCRIPT_LOG"
    exit 1
}

# --- 1. start the headless client -------------------------------------------------
( cd "$ROOT/server/webclient" && exec bun src/lite/runner.ts "$BOT" ) >"$RUNNER_LOG" 2>&1 &
RUNNER_PID=$!

for _ in $(seq 1 120); do
    grep -q "Gateway connected, registering as" "$RUNNER_LOG" 2>/dev/null && break
    kill -0 "$RUNNER_PID" 2>/dev/null || { cat "$RUNNER_LOG"; fail "lite client died before registering"; }
    sleep 0.5
done
grep -q "Gateway connected, registering as" "$RUNNER_LOG" || { cat "$RUNNER_LOG"; fail "lite client never registered (60s)"; }
echo "[batch] client up (pid $RUNNER_PID), running $SCRIPT"

# --- 2. run the script (bounded) --------------------------------------------------
# Scripts resolve per-bot first, then from bots/_template/ (shared programs used by
# every bot in a fleet; new-bot.sh only writes a profile, not a copy of each program).
PROGRAM="$ROOT/bots/$BOT/$SCRIPT"
[ -f "$PROGRAM" ] || PROGRAM="$ROOT/bots/_template/$SCRIPT"
[ -f "$PROGRAM" ] || fail "no script '$SCRIPT' in bots/$BOT/ or bots/_template/" >&2
# Bounded from the outside: a wedged SDK action (dead client, unreachable target) can
# otherwise outlive the script's own timeout, and the supervisor then kills the whole
# batch before it can log out - leaving the character in-game and burning playtime.
SCRIPT_TIMEOUT=${SCRIPT_TIMEOUT:-600}
timeout "$SCRIPT_TIMEOUT" bun "$PROGRAM" >"$SCRIPT_LOG" 2>&1
SCRIPT_RC=$?
echo "[batch] script rc=$SCRIPT_RC (log: $SCRIPT_LOG)"

# --- 3. wait for the client to end, then classify --------------------------------
for _ in $(seq 1 60); do
    kill -0 "$RUNNER_PID" 2>/dev/null || break
    sleep 0.5
done
if kill -0 "$RUNNER_PID" 2>/dev/null; then
    # A failed script never reaches its logout step, which leaves the character logged in
    # and burning playtime (the hiscore tiebreak). Recover with the logout helper while the
    # client is still up, so a crashed batch costs nothing but the stack trace.
    if ! grep -q "Game session ended (logged-out)" "$RUNNER_LOG"; then
        echo "[batch] no logout yet; running the logout helper before stopping the client" >&2
        LOGOUT="$ROOT/bots/$BOT/logout.ts"
        [ -f "$LOGOUT" ] || LOGOUT="$ROOT/bots/_template/logout.ts"
        if [ -f "$LOGOUT" ]; then
            # Not part of the batch's work: keep it out of the run's status/trace, or the
            # recovery run's empty tally overwrites the xp the batch actually earned.
            RS_STATUS=0 RS_TRACE=0 RS_STATUS_OUT= timeout 60 bun "$LOGOUT" >>"$SCRIPT_LOG" 2>&1 || true
        else
            echo "[batch] WARN: no logout helper (bots/$BOT/ or bots/_template/)" >&2
        fi
        for _ in $(seq 1 20); do
            kill -0 "$RUNNER_PID" 2>/dev/null || break
            sleep 0.5
        done
    fi
fi
if kill -0 "$RUNNER_PID" 2>/dev/null; then
    echo "[batch] client did not exit after the script; sending SIGINT (it traps SIGINT, not SIGTERM)" >&2
    kill -INT "$RUNNER_PID" 2>/dev/null
    sleep 3
    kill -0 "$RUNNER_PID" 2>/dev/null && kill -9 "$RUNNER_PID" 2>/dev/null
    wait "$RUNNER_PID" 2>/dev/null; RUNNER_RC=$?
else
    wait "$RUNNER_PID"; RUNNER_RC=$?
fi

# --- 4. verdict -------------------------------------------------------------------
echo "[batch] runner rc=$RUNNER_RC (log: $RUNNER_LOG)"
if ! grep -q "Game session ended (logged-out)" "$RUNNER_LOG"; then
    tail -5 "$RUNNER_LOG" >&2
    fail "session did not end via logout — playtime is still accruing, hiscores unflushed"
fi
[ "$SCRIPT_RC" -eq 0 ] || fail "script failed (rc=$SCRIPT_RC); session was logged out cleanly"
# runner exits 1 on a clean logout: only reason 'stopped' exits 0 (runner.ts:445)
[ "$RUNNER_RC" -eq 1 ] || echo "[batch] WARN: expected runner rc=1 on logged-out, got $RUNNER_RC"

echo "[batch] PASS $BOT $SCRIPT (profile: $(basename "$ENV_FILE"))"
if [ -n "${SERVER:-}" ] && [ "$SERVER" != "localhost" ] && [ "${SERVER#localhost:}" = "$SERVER" ]; then
    echo "[batch] hiscores: https://$SERVER/hiscores/player/$BOT?profile=main"
else
    echo "[batch] local world: no hiscores (SERVER=${SERVER:-<blank>})"
fi
[ -n "$RS_TRACE_SESSION" ] && echo "[batch] trace: $RUNS/traces/$RS_TRACE_SESSION.jsonl  (status: bun scripts/status.ts $BOT)"
echo "[batch] RESULT bot=$BOT script=$SCRIPT rc=${SCRIPT_RC:-?} verdict=PASS status=${RS_STATUS_OUT:-} script_log=$SCRIPT_LOG"
