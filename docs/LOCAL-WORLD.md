# Local world (fast iteration loop)

Status: working 2026-11-27. Companion: `/root/.pi/agent/handoffs/rs-bot-plan-v2.md` (§1
"local private gateway"), `docs/AGENT-DESIGN.md` (§2 execution tiers).

## What it is

Three processes on tower, all local, no WAN hop:

| Process | Command | Bind |
| --- | --- | --- |
| engine (game world) | `bun run src/app.ts` in `server/engine` | `0.0.0.0:8888` (web + game), `:43594` |
| gateway (SDK bridge) | `bun run gateway` in `server/gateway` | `127.0.0.1:7780` |
| webclient bundle | `bun run build` in `server/webclient` (one-shot, not a server) | — |

Both browser bundles are static, served by the engine from `public/`: `out/bot` ->
`public/bot` (bot client at `/bot`) and `out/standard` -> `public/client` (human client at
`/vanilla`). Rebuild and re-copy after any client revision bump, or the lite runner exits 3
(`OutdatedClientError`):

```sh
scripts/local-world.sh build                 # bundle + copy both clients
scripts/local-world.sh start [tickrate_ms]   # default 100ms
scripts/local-world.sh status
scripts/local-world.sh stop
```

Tickrate: default world is 400ms; the demo server runs 300ms. 100ms is 4x and cost nothing
measurable on tower (32 cores, load ~7). `::speed 30` in game changes it live (min 20ms).
The benchmark harness (runebench) uses 50ms.

## Why it's worth it

Measured 2026-11-27, same `woodcut.ts`, same box, 15-90s batches:

| Arm | ms/chop | chops/hr |
| --- | --- | --- |
| local world, 100ms tick | **952 – 1157** | 3,030 – 3,210 |
| community server (remote gateway) | ~8,730 | ~202 |
| community server (local gateway) | ~7,532 | ~445 |

Local also removes two failure classes: the demo gateway dropping the lite client's socket
(2 of 3 runs on 2026-10-22) and the login-takeover cooldown that punishes fast restarts.
A local restart is instant because there is no account-hold on a single-player world.

## It is a *different world*

Separate SQLite DB and save files. Accounts, levels, items and hiscores do **not** transfer
to `rs-sdk.maxbittker.com`. Two profiles per bot handle that:

```
bots/<name>/bot.env         # community server (canonical character, hiscores)
bots/<name>/bot.local.env   # local world
```

`bot.local.env` sets `SERVER=localhost:8888` and `GATEWAY_URL=ws://127.0.0.1:7780`; the
lite runner picks it up through `BOT_ENV_PATH` (fork patch):

```sh
RS_BOT_ENV=bots/bogocat/bot.local.env bash scripts/batch.sh bogocat woodcut.ts
```

Both `*.env` files are gitignored.

## First run on a fresh world

The account spawns on **Tutorial Island** and no training script works there (no reachable
trees; `chopTree` cannot path to them). Run the bootstrap script once per character:

```sh
RS_BOT_ENV=bots/bogocat/bot.local.env bash scripts/batch.sh bogocat bootstrap.ts
```

`bootstrap.ts` calls `skipTutorial()`, waits for the teleport off the island, prints the
starting kit, and logs out. Verified 2026-11-27: lands at Lumbridge `(3222,3222)` with the
full tutorial kit (bronze axe/pickaxe/sword/dagger, bow + arrows, runes, food).

## Watching it work

- **Human client (recommended):** `http://10.89.97.10:8888/vanilla` — create your own
  account (registration is on), walk to where the bot is, and watch it chop in-world.
  Chat works: the bot won't read it (`SHOW_CHAT=false`), but you can see and talk.
- **Bot client:** `http://10.89.97.10:8888/bot?bot=<name>` renders the bot's own account.
  This is a *controller* — it takes over the account and kills a running `runScript`
  (`gateway.ts:568`). Use it only when no batch is running, e.g. to look around or
  hand-drive.
- **Batches and measurement:** `RS_BOT_ENV=... bash scripts/batch.sh <bot> <script.ts>`
  writes `runs/traces/<session>.jsonl` plus `bots/<bot>/status.json`. `bun scripts/status.ts
  <bot>` prints levels, the last batch and the hiscores row (exit 2 if a PASS left the row
  unchanged); `bun scripts/trace.ts [--all]` prints a trace and checks its integrity.
- **A/B:** `RUNS=3 DURATION_MS=120000 bash scripts/ab-gateway.sh <bot> <script.ts>`
  alternates the two gateway arms and writes `runs/ab-<bot>-<stamp>.csv`.
- **Logs:** `runs/<bot>-<stamp>-script.log` (script verdict + state dump) and
  `...-runner.log` (lite client). `bun scripts/status.ts <bot>` prints the persisted
  status/verdict (see `docs/AGENT-DESIGN.md` §4).
- **Spectator feed:** `WORLD_FEED=true` is exported by `local-world.sh`; the read-only
  `ws://.../worldfeed` stream carries live player/npc positions (see `server/PATCHES.md`).
  No UI is wired to it yet.

## Gotchas

- `bun run build` in `server/engine` fails with `.loc checksum mismatch` unless
  `BUILD_VERIFY=false` — upstream CI sets exactly that (`ci.yml`), because the content is
  modified from vanilla. `local-world.sh` exports it.
- Do not boot the engine and kill it after "World ready" to pre-pack the cache: `packAll`
  runs in a worker and the log line races the packing. Use `bun run build` (as runebench's
  Dockerfile does) — a truncated cache means every run scores zero.
- The gateway has no authentication. It is loopback-bound for that reason; do not expose
  `:7780`.
