# Handoff — bogocat OSRS hive (2026-11-28)

Read this first, then the docs it points at. Everything below was verified on this machine
today unless marked otherwise.

---

## 1. What this is

We run bots on **LostCity 2004scape** — RuneScape 2 as of **23 November 2004**, engine
revision 289, forked as [**rs-sdk**](https://github.com/MaxBittker/rs-sdk) (a bot-only research
emulator; NOT Old School RuneScape, nothing here works on Jagex's servers).

Our fork: **`bogocat/rs-sdk`** at `/root/projects/rs-sdk`, main is level with `upstream/main`
plus 5 cherry-picked/ported upstream PRs and our own tooling.

Two worlds are in play:

| world | where | who | metric |
| --- | --- | --- | --- |
| **community** | `rs-sdk.maxbittker.com` (moved from `rs-sdk-demo.fly.dev`) | the one canonical character, `bogocat` | board is `ORDER BY total_level DESC, playtime ASC` → **levels per logged-in tick** |
| **local** | tower, `scripts/local-world.sh` (engine `:8888`, gateway `127.0.0.1:7780`) | 21 accounts, free to abuse | wall-clock progress; this is the lab |

## 2. Start here (six commands)

```bash
cd /root/projects/rs-sdk
bash scripts/local-world.sh status          # engine + gateway up?
bun scripts/status.ts w19                    # one bot: levels, last batch, hiscores cross-check
bash scripts/watch.sh                        # live one-line-per-action trace
bun scripts/supervise.ts w19 --sessions 3    # run the supervisor (plan.json → batch → verify)
bun scripts/cost.ts w19 --session <pi-log>   # runtime vs authoring cost, break-even
bun scripts/world-index.ts hopper --near 3166,3306   # where is anything the map places (coords + floor)
```

Watch a bot in a browser: **http://10.89.97.10:8888/vanilla** → New User → walk to Lumbridge
trees (~3220,3230) or the quiet spot (3095,3260).

## 3. Documents (read in this order)

| doc | what it settles |
| --- | --- |
| **`docs/LOCAL-WORLD.md`** | the local world: how to run it, tickrate, watching, per-env profiles, fleet tooling, the game version |
| **`docs/SERVER-CONFIG.md`** | every server knob (`NODE_*` / `world.json`), the in-game `::` commands, and **which changes need a restart** |
| **`docs/ACCOUNT-PROGRESSION.md`** | the plan. Board metric maths, breadth-vs-depth (7x), supervisor/plan.json/ledger design, failure taxonomy, cost model, jitter, milestones |
| **`docs/HERO-QUESTS.md`** | quest ladder as data (`scripts/quests.ts`), members answer, field notes, the quest-dialog bug, next steps |
| **`docs/METHODS-RESEARCH.md`** | what the ecosystem does better (runebench trajectories, tiered burning, stockpile→burst, damage-first combat), per-skill rate table, model economics |
| **`docs/COLLABORATION.md`** | the hivemind design (quartermaster + supply runs), the axe-mule experiment, and the recovery-runner roadmap jot |
| **`docs/UNMERGED-PRS.md`** | every upstream PR worth mining; what we applied and what to port next (#74 quest state → applied today) |
| **`docs/AGENT-DESIGN.md`** | (pre-existing) capability model, T0–T3 tiers, trace format, promotion rule |
| **`bots/bogocat/lab_log.md`** | the chronological lab notebook — every measurement and mistake, in order |

## 4. What exists now (inventory)

**Programs** (`bots/_template/`, shared by all bots; `batch.sh` resolves per-bot then template):

| program | status | notes |
| --- | --- | --- |
| `bootstrap.ts` | ✅ | skip Tutorial Island; verifies with positive evidence (Lumbridge NPCs present, instructors absent) |
| `chopburn.ts` | ✅ | chop + burn; **tiered** (normal/oak/willow/maple/yew gated on WC *and* FM from the server's own table) — 47–88 xp/tick |
| `woodcut.ts` | ✅ | chop with stall guard, HP floor, drop-on-full |
| `combat.ts` | ✅ | damage-first style pumping (Str→Atk→Def), fast retarget via `sendInteractNpc` at ≤2 tiles — **24 xp/tick**, HP 10→27 |
| `food.ts` | ✅ | net-fish at (3085,3230) → campfire cook (log + tinderbox). 6 shrimp/session |
| `repair.ts` | ✅ | axe + tinderbox + **fishing net** (Gerrant's, Port Sarim); sells spare kit for gold; verifies by inventory |
| `survival.ts` | ✅ | shared helper: eat → fight adjacent → 30% hard floor; jitter + phase-align |
| `scout.ts` | ✅ | reports trees/NPCs/locs/**ground items** at candidate tiles — how the real chicken/wheat fields were found |
| `throughput.ts` | ✅ | capacity probe: 380 act/s at 8 bots, engine 58% of one core |
| `quest-lib.ts` | ✅ | quest framework: ledger, journal oracle, guarded dialog clicks, **`talkPath` (exact rs2 option strings)**, **world-index helpers** (`placed`/`goTo`/`useLoc`/`useItemOnLocAt`/`climb`), `messagesSince` cursor |
| `probe.ts` | ✅ | login → publish state → logout; the supervisor's one-session answer to a stale status file (#5) |
| `quest_cooks.ts` | ✅ | **complete from a fresh account in one session** (`w23`, ~3 min; Cooking +7,500, 1 QP) |
| `quest_ghost.ts` | ✅ | **complete from a fresh account in one session** (`w22`, ~3 min; Prayer +28,125, 1 QP) |
| `dialog_probe.ts` | 🔧 | instrument: prints each dialog page's options+indices, click result, journal before/after |
| `eatprobe.ts`, `invprobe.ts` | 🔧 | diagnostics |

**Tooling** (`scripts/`): `local-world.sh` (build/start/stop/status), `batch.sh` (bounded batch:
always logs out, per-run status, trace, `SCRIPT_TIMEOUT`), `new-bot.sh` (account + tutorial skip),
`fleet.sh` (N bots concurrently, spot spreading, resource sampling), `supervise.ts` (plan.json →
task → outcome → ledger → escalation → `--unblock` → `--rebuild`), **`lib/session-outcome.ts`**
(the `progressed`/`aborted`/`degenerate` classification + quest-journal outcome, unit-tested in `scripts/test/`), `status.ts`, `watch.sh`, `trace.ts` (integrity check),
`ab-gateway.sh`, `cost.ts`, `quests.ts` (quest ladder ranked by levels gained), **`world-index.ts`** (every
map-placed loc/NPC spawn/ground item with world coords + floor, from `server/content`; 100k rows,
0.5 s build, cached in `runs/world-index.json`).

**Fresh-account proof (2026-11-30, overnight):** `w24` was created with
`bash scripts/new-bot.sh w24 --local` and then driven **only** by the supervisor. Ten sessions,
**10/10 PASS, zero aborted, zero failed, zero deaths**: repair → Cook's Assistant (+29 levels) →
Restless Ghost (+46) → chopburn ×3 (37.5 / 59.3 / 43.0 xp/tick) → food (+15) → fletch ×3
(25.8 / 28.6 / 29.7 xp/tick, +34 / +17 / +11) for **291 total levels and 1.64M xp from a standing
start**. One plan bug found by doing it: `has_knife` blocked the fletch task on a fresh account
even though `fletch.ts` picks the knife up from the ground spawn at (3224,3202) itself — the
precondition was removed and fletch immediately became the highest-rate task on the board.

**Fleet state:** 23 accounts, all members (the engine auto-upgrades on a members world), all off
Tutorial Island. Levels range 30→225. Supervisor ledger: 36 sessions — 19 pass / 6 aborted-with-progress / 11 no-progress, 469 levels, 317k xp. The split
matters: w17's **88.6 xp/tick** chopburn is the fastest session on the board and it is an
ABORTED (HP), not a FAIL. Best accounts: w19 225 total levels, w18 164k xp, w03 Woodcutting 75. `bogocat` on the community board: **total level 93, rank 22,053, playtime 26m
10s**.

## 5. The findings that cost the most to learn (do not re-learn these)

1. **The board rewards not playing.** Playtime is a tiebreak stamped at level-up; idle logged-in
   ticks get charged to your next level-up. Breadth beats depth ~7x: all 21 skills to 20 = 716k xp
   for 420 levels; one skill to 60 = 710k xp for 60 levels.
2. **`sendClickDialog(index)` is broken for option 3+** ("Failed to click dialog option").
   `clickDialogByText` (guarded by page id + component id) works. Every real quest branch is
   option 3 of a `p_choice3`. This single bug blocked both hero quests. `quest-lib` now always
   uses the guarded click and retries `stale_dialog` on the same intent.
3. **`hasItem` must include equipment.** The ghostspeak amulet is *worn*; an inventory-only check
   reported it missing, the bot re-ran a conversation that no longer offered it, and blocked
   itself.
4. **The wiki is a hint, the server is the spec.** Willows need Firemaking **30** (wiki says 15);
   Lumbridge's river fishing spot is `_freshfish` (lure), net spots are `_saltfish` and the nearest
   is (3085,3230); the "northeast of Lumbridge" chicken farm is at (3220-3240, 3290-3300); the
   wheat field's north edge is the Demon Slayer stone circle; the Lumbridge castle kitchen range is
   quest-locked. Read `server/content/scripts/**` and `wiki/**` before trusting either.
5. **Tiered burning is free xp** — server table: logs 1/400, oak 15/600, willow 30/900,
   maple 45/1350, yew 60/2025. Same tick cost, 2.25x–5x the xp.
6. **Combat is damage-proportional**: pump Strength (multiplies every later hit), then Attack, then
   burst on high-HP/low-def targets; retarget with `sendInteractNpc` at ≤2 tiles to skip
   pathfinding. Worst-case target: an empty cow field (depletes faster than it respawns).
7. **Death is the real enemy** — it keeps only 3 items, and losing the axe ends an account's
   usefulness. `survival.ts` (eat/fight) + `repair.ts` (buy axe/net) turned that around; no account
   has been permanently dead since.
8. **Timing jitter is not camouflage here** (no anti-cheat). It's for de-synchronising a fleet
   (same-tick bots fell each other's trees; same-tick logins collide on takeover) and exposing
   races. Cost is exact: N/2 extra ticks per action.
9. **Members areas are open** — `LoginServer.ts:514-518` upgrades the account when the world is
   members, and both our worlds are.
10. **Look it up before you scout.** Both quest "blockers" were answered by data already in
    the repo: the mill's hopper is at (3166,3307) on **floor 2** (inside the box we had
    scanned from the ground), the skull is a map-placed ground item at (3120,9567). Query
    `bun scripts/world-index.ts`, read the quest's `.rs2` for the exact dialog branches, then
    write the program. Recipe: `docs/HERO-QUESTS.md` ("The recipe").
11. **Published state lags actions, and clicks during an animation are dropped.** Wait for the
    changed thing (new dialog page, loc swap, game message via `messagesSince`), retry on a
    missing effect, and judge by effect: `interactLoc` reported "Nothing happened" on a flour
    bin that had just filled the pot.
12. **Runtime is $0**, authoring was **$1.49** for the whole hive (~$0.005/level). LLM-in-the-loop
    alternatives run 0.9–4.1 xp/tick at $0.002–0.027 per 1k xp; our scripts do 24–88 xp/tick for $0.

## 6. Known bugs / blockers, with the exact next step

| # | blocker | evidence | next step |
| --- | --- | --- | --- |
| 1 | ~~Ghost quest: the skull~~ | **RESOLVED** — skull at (3120,9567) from the world index; complete on `w21`, `w22` | — |
| 2 | ~~Cook's Assistant: the mill~~ | **RESOLVED** — hopper on L2 at (3166,3307); complete on `w21`, `w23` | — |
| → | **Tracked as issues now** (issues enabled 2026-11-28) | [#1](https://github.com/bogocat/rs-sdk/issues/1) supervisor verdict split · [#2](https://github.com/bogocat/rs-sdk/issues/2) quests as supervisor tasks · [#3](https://github.com/bogocat/rs-sdk/issues/3) M4 on `bogocat` · [#4](https://github.com/bogocat/rs-sdk/issues/4) M2 safe-skill rates + policy | new work goes in issues; this table keeps only rows not yet filed |
| 3 | **Food quantity** | 3 cooked shrimp vs 21+ HP of spider damage | `FOOD_TARGET=10`, relight the campfire when it expires (fire loc vanishes mid-batch) |
| 4 | **Hivemind is designed, not built** | `docs/COLLABORATION.md` | build the **axe mule**: two bots, one trade, verify on the receiver; then the quartermaster |
| 5 | **`BUILD_VERIFY=false` still needed** | PR #75 fixed `.loc`, `.obj` still mismatches our content | regenerate the content pack or complete the #75 approach for `.obj` |
| 6 | **Snapshot/branch hygiene** | merged branches `pr-54/74/75/108/117/118/131`, `cherry/prs`, `quest-state` | deleted at handoff (verify with `git branch`) |
| 7 | ~~Supervisor verdict was one bit~~ | **RESOLVED** ([#1](https://github.com/bogocat/rs-sdk/issues/1)) — `PASS`/`ABORTED`/`FAIL`/`ERROR` from `progressed` + `aborted` + `degenerate`; xp/tick recorded for every session that spent ticks; only no-progress sessions block. Existing ledgers rebuilt with `--rebuild` (w17: FAIL → ABORTED `hp`, 88.6 xp/tick) | keep the split honest — new abort messages land in `error` until an arm in `session-outcome.ts` claims them |
| 8 | **Stale `status.local.json` inflates level counts** | a 0-tick `food` failure on `w19` "gained" 2 levels an unrecorded run had earned hours earlier | level deltas now come from the trace's pre-session digest (`levelsGained()`), never the on-disk status; a run with no trace and no ticks is credited nothing |
| 9 | ~~Quests run only by hand~~ | **RESOLVED** ([#2](https://github.com/bogocat/rs-sdk/issues/2)) — quest tasks in `plan.json` (`priority: "quest"`, `quest`, `reward_xp`); the journal is the effect, and a completed quest never reruns. `w06` went 30 → 167 total levels in five unattended sessions (see `docs/HERO-QUESTS.md`) | new quests need a program + a plan entry; ranking uses `plan.xp_rate` (units!) |
| 10 | ~~Preconditions read a stale status file~~ | **RESOLVED** ([#5](https://github.com/bogocat/rs-sdk/issues/5)) — past `max_status_age_s` (1800) state preconditions are *unknown*, and the supervisor spends one session on `probe.ts` instead of a login on a task that cannot work | keep unrecorded runs out of the fleet, or accept a probe session after them |

## 6b. How to work in this repo (for the next agent)

The pattern that cost the most time on 2026-11-28 was **concluding from a check that could not
have answered the question**: "no windmill" from a ground-floor scan, "milk unimplementable"
from grepping an old config, "spoke to Aereck" from a ledger stage, "quest blocked" from a
stale dialog page. Every one was settled in minutes once the server's own data was read.
So, in order:

1. **Data first.** `bun scripts/world-index.ts '<name>' --near x,z` for anything map-placed;
   the `.rs2` under `server/content/scripts/` for what an op does and which dialog branch
   advances. Walk-and-scan (`scout.ts`, `seek`) only for things that move or are spawned.
2. **Instrument before you program** a new kind of interaction (`dialog_probe.ts` is the
   model), and log the server's messages (`messagesSince`) at every step.
3. **Gate on observable state** (inventory, journal, floor, xp), not on ledger stage numbers.
4. **Done = a fresh account, one session, the reward oracle moved.** A resumed bot hides
   first-run bugs.
5. **Before you write "impossible"/"absent" anywhere** (a doc, a `blockQuest` reason, a
   comment), name the check that would have found it if it existed. If that check wasn't run,
   the claim isn't evidence.
6. **Match the review to the risk, not to ceremony.** GitHub Actions is disabled on this fork
   (`gh run list` is empty), so the gate is local. Docs, `bots/_template` programs and tooling
   nothing else reads: typecheck + the program's own effect check, then merge. Anything a
   *decision number* comes from (ledger, rates, status), the community account, or a rebuild/
   migration: one independent reviewer pass, verified against real fixtures — one reviewer, not
   a committee. Secrets or anything touching `bogocat`'s profile: operator go first.
7. **External sources are priors; this build is the spec** (revised 2026-12-05 — see
   `docs/DIRECTIVE.md`). Mechanics, rates, levels, prices, spots, quest branches and teleport gates
   still come from `server/content/**` (rs2 + configs + pack), `scripts/world-index.ts`,
   `learnings/`, the local `wiki/`, or a measurement of your own — but the OSRS wiki, transcripts,
   other bot frameworks' notes and public map dumps are now **allowed and encouraged as priors**,
   because a portable agent (T2/T3) would have them too. What has not changed is the discipline:
   every fact a program encodes must name the observation that could falsify it against *this*
   build, and that observation must have run. The historical game is not the spec and the wiki is
   wrong about this build (willows need Firemaking 30, the river spot is `_freshfish`, the castle
   range is quest-locked). Observed cost of getting this wrong: reasoning from memory produced a
   wrong cost model (travel "paid every session" — position persists, `PlayerLoading.ts:75`).
8. **A boolean is not a measurement.** `effectProven = xp > 0` cost a session table that
   threw away the best sessions and blessed the worst (#1). When a verdict drives a policy,
   record the facts it is made of (`scripts/lib/session-outcome.ts`), and prefer the
   session's own observation (the trace digest) over whatever file happens to be on disk.

## 7. Upstream contributions worth making

- **File an issue for the option-3 dialog click rejection** — it silently breaks every quest
  script and cost us hours; the guarded path already works, so it may be a one-line fix in the
  lite client's index validation.
- **Offer `quest-lib.ts` + `dialog_probe.ts`** as a starting point for quest scripting (the repo
  accepts these; #54 was a closed attempt at the same thing).
- **The `hasItem` equipment pitfall** is worth a note in the SDK docs.

## 8. Repo hygiene / how this session ended

- Everything is committed and pushed to `bogocat/rs-sdk` main.
- `docs/SESSION-2026-11-28.md` has the chronological changelog of this session.
- Runtime artifacts (`runs/`, `bots/*/status*.json`, `bots/*/progression.json`,
  `bots/*/NEEDS-OPERATOR.md`, `bots/*/*.env`) are gitignored; `bots/*/plan.json` and quest ledgers
  are the durable state.
- The local world is left **running** (engine + gateway under `local-world.sh`) so the next session
  can act immediately; `bash scripts/local-world.sh stop` if you want the machine quiet.
