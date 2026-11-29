# Local world (fast iteration loop)

**Game version:** this is NOT Old School RuneScape. It is the LostCity **2004scape** emulator —
RuneScape 2 as of **23 November 2004** (`server/engine/README.md`), engine revision 289 — with
rs-sdk's bot-only modifications (accelerated xp curve, infinite run, no random events, and a
Grand Exchange the original never had). Nothing here works on Jagex's servers, and OSRS
mechanics you know from 2007+ (e.g. tool-belt, most skill reworks) do not apply.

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

## Why it feels sped up (for human players)

Two multipliers are deliberate, both set in `local-world.sh`'s engine env, and both are visible
in the running process:

| knob | local world | what 2004 RS did | effect |
| --- | --- | --- | --- |
| `NODE_TICKRATE` | **100 ms** | 600 ms | *everything* — walking, chopping, animations, respawns — runs **6x** faster in wall-clock time |
| `NODE_XPRATE` | **25** | 1 | every xp grant is 25x, so a quest that gives 3,000 base xp hands you 75,000 |

Together that is why levels fly: Cook's Assistant takes Cooking from 1 to ~28 in one quest, and a
fresh account reached 291 total levels in ten ~40-second sessions.

**Want the authentic feel?** `scripts/local-world.sh stop && scripts/local-world.sh start 600`
(600 ms = 2004), or `::speed 600` live in-game. Two caveats before you do:

- the ledger's "xp/tick" numbers are **per 100 ms tick** — they are not wall-clock comparable to
  the community server (400 ms) or to vanilla (600 ms), and `supervise.ts` converts ticks to
  seconds with that same 100 ms assumption for the playtime budget;
- the benchmark harness (runebench) uses 50 ms, i.e. twice as fast as this default.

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

## Accounts

There is no admin "create account" call: the engine registers a username on the first
successful login (`LoginServer` player_login auto-register path). So creating an account
is exactly "connect with a new name + password", which the SDK path already does:

```sh
scripts/new-bot.sh w42        # profile + first login + tutorial clear, ~4s end to end
```

That writes `bots/w42/bot.local.env` (mode 600, random password) and copies
`bootstrap.ts`. Both `*.env` profiles are gitignored; the password exists only there.
Names must be 1-12 lowercase alphanumerics so a profile can also be used against the
community server.

Measured 2026-11-28: 17 accounts created this way, every one registered and cleared the
island first try.

## Tutorial Island

A fresh login spawns on Tutorial Island, where no training script works: `chopTree`
cannot path to anything and the batch burns its whole budget on "I can't reach that!".
`bootstrap.ts` calls `skipTutorial()` (3 dialog clicks against the RuneScape Guide),
waits for the teleport, prints the starting kit, and logs out.

Verification is positive evidence, not a threshold: Lumbridge NPCs present (Hans / Cook /
Man / Rat) and tutorial instructors absent, with the position moving from Tutorial Island
`(3094,3106)` to Lumbridge `(3222,3222)`. An earlier version compared `player.x/z` (which
are zone-local, not world coordinates) against 3200 — those read `6976,6464` on the island
and `6976,6976` after the skip, so the check passed either way and proved nothing.

## Resetting a bot

Don't. Deleting `server/engine/data/players/main/<name>.sav` does **not** reset the
character (skills and inventory came back on the next login — player state is also in the
dev DB), and a bot that died has lost its axe for good. A new name costs ~4s, so create
one. (If a clean reset becomes worth having, it needs the account row, not just the save.)

## Running a fleet

```sh
scripts/fleet.sh list                                    # bots with a local profile
scripts/fleet.sh run woodcut.ts 45000 w11 w12 w13 w14    # concurrent, staggered 1.5s
scripts/fleet.sh run throughput.ts 15000                  # every local bot
```

Each bot is its own lite client + script process (the shape the gateway supports). Bots
are assigned different chop spots (sharing one cluster makes them fell each other's trees
until all stall), and the run writes `runs/local/fleet-<stamp>/` with per-bot logs, a
resource CSV, and a table attributed to *that* run's status file (never to
`bots/<bot>/status.json`, which shows whichever run finished last).

Measured on tower, 2026-11-28, local world at 100ms ticks (`throughput.ts`, a walk loop:
no combat, no contention):

| bots | verdicts | per bot | aggregate | engine | bot processes | RAM |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | PASS | 10.0 act/s | 10 act/s | ~10% | — | — |
| 8 (paced) | 8/8 | 10.0 act/s | 80 act/s | 48% of one core | ~6.5 cores | ~4.5 GiB |
| 8 (unpaced) | 8/8 | 47.6 act/s | 380 act/s | 58% of one core | ~7 cores | 5.0 GiB |
| 14 (paced) | 14/14 | 10.0 act/s | 140 act/s | 54% of one core | ~9.3 cores | 7.5 GiB |

Paced means one action per game tick, which is what a decision loop actually gets.
Take-aways: the engine's single tick thread is not the limit (54-58% of one core at 14
bots); the cost is one lite client per bot (~0.6-0.9 core, ~540-630 MiB — it loads the
full collision map). RAM is the practical ceiling on tower: ~25 bots from the current
~15 GiB free, fewer if k3s is busy.

Productive work is a different question. 8 bots chopping at Lumbridge trip over the game,
not the harness: trees get felled out from under each other ("Tree was felled by someone
else"), rats chew a fresh account to 3/10 HP, and a death costs the axe permanently. That
is the M2/M3 work (loop scheduling, food, gear), not capacity.

## Autonomy: the supervisor

```sh
bun scripts/supervise.ts <bot> [--sessions N] [--dry-run] [--unblock <task|all>]
```

Reads `bots/<bot>/plan.json`, picks the highest-priority *runnable* task (repair before
training), runs it as a normal `scripts/batch.sh` batch (so the logout, per-run status file
and trace are inherited), verifies the effect, and appends to
`bots/<bot>/progression.json`. A session is classified on three facts — `progressed`,
`aborted` (`hp`/`stall`/`precondition`/`timeout`/`error`) and `degenerate` (progressed but
below the task's xp/tick floor) — giving `PASS` / `ABORTED` / `FAIL` (docs/ACCOUNT-PROGRESSION.md
§1, I3). Only `FAIL` sessions count toward the block; three of those write
`bots/<bot>/NEEDS-OPERATOR.md`, and `--unblock` clears it. `--rebuild` re-derives an existing
ledger from the per-run status files (`--rebuild --dry-run` shows the diff).

Preconditions are read from `bots/<bot>/status.<local|community>.json` — per world, so a
local session can never satisfy a community precondition. Unknown state is treated as
"needs repair", so a fresh bot gets a repair probe rather than a training run that cannot
work.

`bots/_template/repair.ts` is the self-repair task (sell spare kit → buy the axe at Bob's →
verify), and `bots/_template/survival.ts` is the shared eat/fight-back helper the training
programs call each iteration. `bots/_template/scout.ts` reports what is actually at a
candidate training tile (trees, NPCs, distances) so spots are chosen from data.

## Watching it work

- **Human client from anywhere:** **https://rs.bogocat.com/vanilla** (VPS Caddy site block →
  `10.89.97.10:8888`; DNS rides the `*.bogocat.com` wildcard to the VPS and Caddy reaches the
  LAN over WireGuard). Verified 2026-11-30: `/` and `/vanilla` return 200, Let's Encrypt cert
  issued, and `wss://rs.bogocat.com/gateway` **opens** — the browser client derives `wss` from the
  page protocol (`GatewayConnection.ts:71`), and the client bundle is built with
  `SECURE_ORIGIN=false` so nothing pins the LAN hostname.
  **`/bot` is blocked (403) at the proxy on purpose:** it is a *controller* that takes over the
  account and kills a running `runScript`.
- **Making an account: use "Existing User", not "New User".** The **New User** screen is vanilla
  dead-end text ("…go back to the main RuneScape webpage") — there is no registration form in
  this client. The login server **auto-registers** any unknown username on first login
  (`LoginServer.ts:458`, "register the user automatically"), so type the name and password you
  want on the Existing User screen and hit Log In. Verified 2026-11-30 with `rsntest01`: first
  login created `server/engine/data/players/main/rsntest01.sav`. No email, no password rules.
- **Human client on the LAN:** `http://10.89.97.10:8888/vanilla` — create your own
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
