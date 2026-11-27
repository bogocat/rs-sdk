#!/usr/bin/env bash
# Live one-line-per-action view of the newest trace (or a specific trace file).
#
#   scripts/watch.sh                # newest trace in runs/traces/
#   scripts/watch.sh <file.jsonl>   # a specific trace
#
# For watching the bot in the world, open the human client instead:
#   http://<tower>:8888/vanilla   (create an account; the bot is around Lumbridge)

set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)

if [ $# -ge 1 ] && [ -f "$1" ]; then
    FILE=$1
else
    FILE=$(ls -t "$ROOT"/runs/traces/*.jsonl 2>/dev/null | head -1)
fi
[ -n "${FILE:-}" ] && [ -f "$FILE" ] || { echo "no traces yet — run a batch (RS_TRACE=1 is on by default in scripts/batch.sh)" >&2; exit 2; }

echo "[watch] $FILE"
tail -f -n +1 "$FILE" | jq --unbuffered -rc '
  "\(.tick|tostring|.[0:6])\u0009\(.action.kind)\u0009\(if .result.ok then "ok " else "FAIL" end)"
  + " \(.effect.tickCost|tostring)t"
  + (if (.effect.xpDelta|length) > 0 then "  xp " + ([.effect.xpDelta|to_entries[]|"\(.key)+\(.value)"]|join(" ")) else "" end)
  + (if (.effect.invDelta|length) > 0 then "  inv " + ([.effect.invDelta[]|"\(.[0])\(if .[1] > 0 then "+" else "" end)\(.[1])"]|join(" ")) else "" end)
  + "  @\(.state.pos|tostring)"
'
