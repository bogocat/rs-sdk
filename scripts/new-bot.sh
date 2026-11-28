#!/usr/bin/env bash
# Create a new local-world bot account and get it off Tutorial Island.
#
#   scripts/new-bot.sh <name>            # create + bootstrap
#   scripts/new-bot.sh <name> --no-tutorial-skip
#
# Accounts are not created by an admin call: the engine registers the username on the
# first successful login (LoginServer player_login auto-register path). So "creating an
# account" is exactly "connect with a new name + password", which is what this does.
#
# Usernames: lowercase alphanumeric, <=12 chars (the community server's rule; the same
# limit keeps profiles portable). The password is random and lives only in the
# gitignored env profile.

set -uo pipefail

NAME=${1:?usage: new-bot.sh <name> [--no-tutorial-skip]}
SKIP_FLAG=${2:-}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR="$ROOT/bots/$NAME"
PROFILE="$DIR/bot.local.env"

[[ "$NAME" =~ ^[a-z0-9]{1,12}$ ]] || { echo "[new-bot] FAIL: name must be 1-12 lowercase alphanumerics (got '$NAME')" >&2; exit 1; }
[ -f "$PROFILE" ] && { echo "[new-bot] FAIL: $PROFILE already exists (refusing to overwrite credentials)" >&2; exit 1; }

mkdir -p "$DIR"
PW=$(head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 14)
cat >"$PROFILE" <<EOF
# Local world account '$NAME' (created $(date -u +%Y-%m-%dT%H:%M:%SZ) by scripts/new-bot.sh).
# The engine registers this username on first login; the password exists only here.
BOT_USERNAME=$NAME
PASSWORD=$PW
SERVER=localhost:8888
SHOW_CHAT=false
PROFANITY_FILTER=false
TELEMETRY=false
GATEWAY_URL=ws://127.0.0.1:7780
EOF
chmod 600 "$PROFILE"
echo "[new-bot] wrote $PROFILE (mode 600); programs are shared from bots/_template/"

if [ "$SKIP_FLAG" = "--no-tutorial-skip" ]; then
    echo "[new-bot] skipping tutorial bootstrap; the account will spawn on Tutorial Island"
    exit 0
fi

# The first login is what registers the account AND the run that clears the island.
echo "[new-bot] bootstrapping $NAME (first login registers the account)"
if RS_BOT_ENV="$PROFILE" timeout 300 bash "$ROOT/scripts/batch.sh" "$NAME" bootstrap.ts >"$ROOT/runs/local/new-bot-$NAME.log" 2>&1; then
    grep -E "^\[bootstrap\]" "$ROOT/runs/local/new-bot-$NAME.log" | tail -2
    echo "[new-bot] OK: $NAME is off Tutorial Island"
else
    tail -6 "$ROOT/runs/local/new-bot-$NAME.log" >&2
    echo "[new-bot] FAIL: bootstrap failed for $NAME (log above)" >&2
    exit 1
fi
