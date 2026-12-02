#!/usr/bin/env bash
# Local rs-sdk world: engine + gateway, both on tower, loopback gateway.
#
#   scripts/local-world.sh build                 # bundle the web clients (after an upstream pull)
#   scripts/local-world.sh start [tickrate_ms]   # default 100ms (4x the 400ms default)
#   scripts/local-world.sh stop
#   scripts/local-world.sh status
#
# Why: the shared demo server costs a WAN round trip per action and its gateway was
# unreliable from this host (2 of 3 runs failed on 2026-10-22). A local world at a
# higher tickrate is ~6x faster per action and free. It is a *separate* world from
# the community server: accounts and hiscores do not transfer.
#
# Client page (bot client, same account as the lite runner): http://<lan-ip>:8888/bot?bot=<name>
# Human play (watch a bot in-world, separate account):    http://<lan-ip>:8888/vanilla
#
# The gateway binds loopback only: it has no auth, and the lite runner is local.
# Browsers reach the game through the engine's :8888, not the gateway.

set -uo pipefail

# ---------------------------------------------------------------------------
# Staff allowlist — decided here because this world has no login server.
#
# `Environment.login.enabled` is false, so LoginThread never consults the `account` table: saves are
# plain files (`server/engine/data/players/main/<name>.sav`) and the staff level has to come from the
# environment (see `server/engine/src/server/login/StaffAllowlist.ts`). Without it nobody can run
# `::tele`, `::getvar` or `::getcoord` — the instruments that read a quest varp directly instead of
# inferring a stage from message text, and that unstick a bot on a one-tile ledge pocket (#36).
#
# Override per invocation:  STAFF_USERNAMES=w06 scripts/local-world.sh start
# Turn it off entirely:     STAFF_USERNAMES= scripts/local-world.sh start
#
# DO NOT set this on a world strangers can join. It is an allowlist of usernames, and file-save mode
# does not check a password at all — the name is the only thing between a visitor and `::setvar`.
# Use the underscore spelling of a spaced name ("laser_link", not "laser link"): both are accepted,
# but a space does not survive every shell and env-file quoting path.
# Level 2 = J-mod (`::tele`, `::getvar`, `::getcoord`), 3 adds `::setvar`, 4 adds debug procs.
# ---------------------------------------------------------------------------
STAFF_USERNAMES=${STAFF_USERNAMES-bogocat,w06,laser_link}
STAFF_LEVEL=${STAFF_LEVEL:-3}
export STAFF_USERNAMES STAFF_LEVEL

ROOT=$(cd "$(dirname "$0")/.." && pwd)
STATE="$ROOT/runs/local"
ENGINE_PID="$STATE/engine.pid"
GATEWAY_PID="$STATE/gateway.pid"
mkdir -p "$STATE"

TICKRATE=${2:-100}
WEB_PORT=${WEB_PORT:-8888}
AGENT_PORT=${AGENT_PORT:-7780}

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# Both browser clients are static bundles the engine serves from public/: the bot client
# at /bot and the standard (human) client at /vanilla. A client revision bump means a
# rebuild, otherwise the lite runner exits 3 (OutdatedClientError) and browsers get a
# stale bundle.
build() {
    ( cd "$ROOT/server/webclient" && bun run build ) || return 1
    cp -r "$ROOT/server/webclient/out/bot" "$ROOT/server/engine/public/bot"
    mkdir -p "$ROOT/server/engine/public/client"
    cp -r "$ROOT/server/webclient/out/standard/." "$ROOT/server/engine/public/client/"
    echo "[local-world] clients built: /bot (bot client), /vanilla (human client)"
}

alive() {
    local pidfile=$1
    [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null
}

start() {
    if alive "$ENGINE_PID"; then
        echo "[local-world] engine already running (pid $(cat "$ENGINE_PID"))"
    else
        ( cd "$ROOT/server/engine" && \
          NODE_TICKRATE="$TICKRATE" NODE_XPRATE=25 NODE_MEMBERS=true EASY_STARTUP=true \
          STAFF_USERNAMES="$STAFF_USERNAMES" STAFF_LEVEL="$STAFF_LEVEL" \
          WEBSITE_REGISTRATION=true WORLD_FEED=true BUILD_VERIFY=false BUILD_STARTUP=false \
          exec bun run src/app.ts ) >"$STATE/engine.log" 2>&1 &
        echo $! >"$ENGINE_PID"
        echo "[local-world] engine starting (pid $(cat "$ENGINE_PID"), tickrate ${TICKRATE}ms)"
        for _ in $(seq 1 120); do
            grep -q "World ready" "$STATE/engine.log" 2>/dev/null && break
            sleep 1
        done
        grep -q "World ready" "$STATE/engine.log" || { tail -20 "$STATE/engine.log"; echo "[local-world] FAIL: engine never became ready"; return 1; }
    fi

    if alive "$GATEWAY_PID"; then
        echo "[local-world] gateway already running (pid $(cat "$GATEWAY_PID"))"
    else
        ( cd "$ROOT/server/gateway" && \
          GATEWAY_HOSTNAME=127.0.0.1 AGENT_PORT="$AGENT_PORT" exec bun run gateway ) \
          >"$STATE/gateway.log" 2>&1 &
        echo $! >"$GATEWAY_PID"
        for _ in $(seq 1 40); do
            port_open "$AGENT_PORT" && break
            sleep 0.5
        done
        port_open "$AGENT_PORT" || { tail -10 "$STATE/gateway.log"; echo "[local-world] FAIL: gateway did not listen on $AGENT_PORT"; return 1; }
        echo "[local-world] gateway up on ws://127.0.0.1:$AGENT_PORT"
    fi

    echo "[local-world] game web:  http://$(hostname -I | awk '{print $1}'):$WEB_PORT/"
    echo "[local-world] watch:     http://$(hostname -I | awk '{print $1}'):$WEB_PORT/vanilla  (human client, separate account)"
    echo "[local-world] tickrate:  ${TICKRATE}ms  (in-game '::speed 30' changes it live, min 20)"
}

stop() {
    for f in "$GATEWAY_PID" "$ENGINE_PID"; do
        if alive "$f"; then
            pid=$(cat "$f")
            kill "$pid" 2>/dev/null
            for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
            kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
            echo "[local-world] stopped $(basename "$f" .pid) (pid $pid)"
        fi
        rm -f "$f"
    done
}

status() {
    local ip
    ip=$(hostname -I | awk '{print $1}')
    if alive "$ENGINE_PID"; then
        echo "[local-world] engine  UP   pid $(cat "$ENGINE_PID")  http://$ip:$WEB_PORT/"
        grep -E "World ready|tickrate|Tick rate" "$STATE/engine.log" | tail -2
        echo "             players online: $(grep -oE '[0-9]+ players' "$STATE/engine.log" | tail -1 || echo unknown)"
    else
        echo "[local-world] engine  DOWN"
    fi
    if alive "$GATEWAY_PID"; then
        echo "[local-world] gateway UP   pid $(cat "$GATEWAY_PID")  ws://127.0.0.1:$AGENT_PORT"
    else
        echo "[local-world] gateway DOWN"
    fi
    echo "[local-world] logs: $STATE/engine.log  $STATE/gateway.log"
}

case "${1:-}" in
    build) build ;;
    start) start ;;
    stop) stop ;;
    restart) stop; start "$@" ;;
    status) status ;;
    *) echo "usage: $0 {build|start [tickrate_ms]|stop|restart|status}" >&2; exit 1 ;;
esac
