# bogocat — lab log

Bot: `bogocat` on `rs-sdk-demo.fly.dev` (shared community server).
Computer: tower, headless (no browser), driver = pi harness + `scripts/batch.sh`.

## 2026-10-22 — Phase 0 smoke test

**Goal:** falsify the plan's chain end to end (plan v2 §5): client up → tutorial →
real skill action with *observed* effect → in-game logout → hiscores flush.

**Setup**
- clone `MaxBittker/rs-sdk` @ `b565f2d92` -> `/root/projects/rs-sdk`
- `bun install` (root + `server/webclient`), `bots/create-bot.ts bogocat --no-chat`
- root `.env` -> `TELEMETRY=false` (bug-report reads `process.env`, never `bot.env`)
- `bots/bogocat/probe.ts`, `bots/bogocat/smoke.ts`, `scripts/batch.sh`

**Observed (run 1, manual)**
- spawn: tutorial island (3094,3106), interface 3559 open, all skills lvl 1
- `skipTutorial()` -> Lumbridge (3218,3230)
- `chopTree` -> logs in inventory, Woodcutting xp 0 -> 625
- `sendClickComponent(2458)` accepted; `lite/runner.ts` logged
  `Game session ended (logged-out)`
- hiscores row created on first logout: `Overall 34, 1m 02s`

**Observed (run 2, through `scripts/batch.sh`)**
- `tutorial_open_at_start: false`; `skipTutorial` -> `success:false "No tutorial NPC found"`
  (correct on a non-tutorial character — informational, not a failure)
- `chopTree` 625 -> 1250 xp (+625), Logs slot 18, `lifeId` unchanged (1)
- `logout_click: {"success":true,"message":"Clicked component 2458","phase":"dispatch"}`
- runner rc=1, `logged-out`; batch verdict PASS; hiscores `Overall 38, 1m 14s`

**Findings (empirical, now settled)**
1. **`sendClickComponent(2458)` works from the lite client.** The server-side tab
   visibility check (`IfButtonHandler.ts:20`) did not block it — no tab pre-click needed.
2. **Playtime batches correctly.** Playtime went 62s -> 74s across two sessions with
   minutes offline in between: offline time does not accrue, because the character is
   actually logged out. The `playtime` stamp moved only because levels changed.
3. **The runner exits 1 on a clean logout** (`logged-out`), 0 only for `stopped`. A
   wrapper that treats non-zero as failure inverts the result.
4. **`tee` masks that exit code.** `bun ... | tee log` reports tee's 0. `scripts/batch.sh`
   captures the real status; never pipe a runner.
5. `chopTree` returns `{success, logs, message}` — woodcutting XP is the corroborating
   observation, not the return value.

**State:** Woodcutting 3 (1250 xp), Overall 38, playtime 1m 14s. Character is logged out.

**Next:** Phase 1 — one skill to a target level in bounded batches, measure xp/hour and
playtime per level from `/hiscores`. Add the local private gateway (`GATEWAY_URL`) first,
since 1-shot actions still pay two WAN RTTs.

**Cost:** zero LLM in the batch loop; iteration cost is the agent writing scripts only.

## 2026-10-22 — Phase 1: fork patches + gateway A/B

**Fork:** `bogocat/rs-sdk` (patches pushed on `main`). Local clone: `origin` = fork,
`upstream` = MaxBittker.

**Patches (with verification, not just edits)**
1. `.gitignore` — `bots/*/*` + negations. Verified: `script.ts`/`lab_log.md` trackable,
   `bot.env` still ignored.
2. `sdk/cli.ts` — honors `SHOW_CHAT=false`. Verified by A/B on a live client:
   `SHOW_CHAT=true` -> `## Player Chat` present (1); `SHOW_CHAT=false` -> absent (0).
3. `sdk/bug-report.ts` — `TELEMETRY=false` in `bots/*/bot.env` now applies (was
   `process.env` only). Verified: `bun sdk/bug-report.ts --help` -> "Telemetry is off".
4. `CLAUDE.md` — bug reporting is operator-only in this fork.
5. `.pi/mcp.json` — pi's rs-agent MCP entry.
6. `bots/_template/script.ts` — 600s timeout for batches.
7. `scripts/batch.sh` — bounded batch wrapper, now with logout recovery: a script that dies
   before its logout step gets `bots/<bot>/logout.ts` run against the still-up client.
   Verified with a deliberately failing script: recovery logged out, verdict
   "script failed (rc=1); session was logged out cleanly".

**Local gateway:** `GATEWAY_HOSTNAME=127.0.0.1 AGENT_PORT=7780 bun run gateway` in
`server/gateway` (loopback only, auth off — private by design). `GATEWAY_URL` in `bot.env`.

**A/B, same script, 120s each**

| arm | chops | ms/chop | chops/hr | xp gained | xp/hr | trees used |
|---|---|---|---|---|---|---|
| remote gateway | 7 | 8729 | 202.5 | 4375 (lvl 34->39) | 126,590 | 5 |
| local gateway | 15 | 7532 | 445.2 | 9375 (lvl 11->34) | 278,231 | 12 |

Also: **two remote-gateway runs failed outright** before that (17:41, 17:42) — the demo
gateway closed the lite client's socket (`Gateway closed, reconnecting in 3000ms`) and the
SDK handshake timed out 30s later. The local gateway passed on the first attempt.

**Honest reading:** chops/hour is the only comparable number across the two arms (xp per log
scales with level, so the xp/hr columns are not comparable). 2.2x on n=1 per arm is
suggestive, not established — needs alternating runs at a fixed level. What *is* established:
the remote gateway is unreliable from this host and the local one is not.

**Hiscore state:** Woodcutting 39, Overall 66, playtime 7m 47s. An idle probe session (~40s
logged in, no level-up) left the row unchanged — playtime only restamps on level change, so
that idle time will be charged to the next level-up. Do not leave the client up between probes.

**Next:** Phase 2 — fair A/B (alternating 3x at one level), then reduce ms/chop by camping a
single tile and re-chopping respawns instead of walking between trees (7.5s/chop is mostly
walking, not gateway latency).

## 2026-11-27 — upstream merge, local world, env profiles

**Upstream merged clean** (50 commits, `rs-sdk-demo.fly.dev` -> `rs-sdk.maxbittker.com`;
upstream now maps the retired host forward itself, so old `bot.env` files keep working).
All six fork patches survived untouched. Community character verified still on the board
after the move (Woodcutting XP 6,000, overall 26,350, playtime 10m 22s at read time).

**Local world stood up** (`docs/LOCAL-WORLD.md`, `scripts/local-world.sh`): engine on
`:8888` at 100ms ticks, gateway loopback `:7780`, webclient bundled and copied into
`engine/public/bot`. One blocker found and documented: `bun run build` needs
`BUILD_VERIFY=false` (upstream CI does the same) or it fails on `.loc checksum mismatch`.

**Fresh-account bootstrap:** a new character spawns on Tutorial Island, where `chopTree`
cannot path to anything — the first attempt burned 90s on "I can't reach that!" and zero
XP. `bots/bogocat/bootstrap.ts` now does `skipTutorial()` + wait-for-teleport + logout.
Verified: lands Lumbridge `(3222,3222)` with the full tutorial kit.

**Speed, same script, same box**

| arm | ms/chop | chops/hr | notes |
|---|---|---|---|
| local world @100ms tick | 952–1157 | 3,030–3,210 | 15s and 90s batches, n=3 |
| community, local gateway | ~7,532 | ~445 | Oct 22, n=1 |
| community, remote gateway | ~8,730 | ~202 | Oct 22, n=1 |

These are not a controlled A/B (different tickrates and worlds) — they are the reason to
iterate locally, not a gateway comparison. The tickrate alone accounts for most of it:
100ms vs 300ms is 3x, and ms/chop scales with tick count (~10 ticks/chop).

**Env profiles:** `BOT_ENV_PATH` (fork patch) lets one bot directory target both worlds:
`bots/bogocat/bot.env` (community, canonical character) and `bot.local.env` (local). Both
gitignored. `scripts/batch.sh` takes `RS_BOT_ENV`, exports it, and stops printing a
community hiscores URL for a local profile.

**Next:** M1 — trace recorder, `status.json`, one-screen status, then a fair A/B on the
community server at a fixed level.

## 2026-11-27 — M1 shipped; fair A/B says the gateway was never the lever

**M1 observation layer** (`sdk/observe.ts`, `scripts/status.ts`, `scripts/trace.ts`):
`RS_TRACE`/`RS_STATUS` write a JSONL action trace and `bots/<bot>/status.json` from
`scripts/batch.sh` without touching any script. Trace integrity check passes on real
runs (chain continuity, tickCost == recorded tick delta, required fields, no chat).
`scripts/status.ts` exits 2 on "PASS but hiscores did not move" or a level mismatch.

**Fair A/B, community server, 3 runs per arm, 120s each, alternating**
(`scripts/ab-gateway.sh`, raw CSV in `runs/ab-bogocat-*.csv`):

| arm | n | mean chops | ms/chop | chops/hr | mean ticks | xp/tick |
|---|---|---|---|---|---|---|
| local gateway | 3 | 20.7 | 5,210 | 691 | 307 | 42.1 |
| server gateway | 3 | 19.3 | 5,426 | 664 | 305 | 39.7 |

**4% apart, inside run-to-run spread** (5,210 vs 5,426; individual runs 4,691–6,023).
All 6 runs passed; the server gateway did not drop once today, so October's "remote
gateway is unreliable" reading was transient, not a property of the arm.

**Correction to the Oct 22 note (and to plan v2 §1):** the gateway is *not* where the
time goes. Per-action wall clock is ticks-per-chop × tick duration:

| world | measured tick | ticks/chop | ms/chop |
|---|---|---|---|
| local, `NODE_TICKRATE=100` | 98ms | ~10–13 | 952–1,157 |
| community (`fly.toml NODE_TICKRATE="400"`) | 391ms | ~10–13 | 4,691–6,023 |

So the ~5x local speedup is the tickrate, full stop — treat `::speed`/`NODE_TICKRATE` as
the knob and the gateway as a reliability choice. Local also avoids the
takeover-cooldown and socket-drop classes, which is worth more than any latency win.

**status.json ↔ hiscores verified** on the community character: local level total 92 ==
hiscores Overall 92, then 93 == 93 after the next batch. Two parse bugs found on the way:
- the player page columns are **rank | level | playtime**, there is no XP column
  (`server/engine/src/web/pages/hiscores.ts:162-173`) — October's "overall 26,350xp" was
  actually the rank;
- the client exposes `Stat18`/`Stat19` placeholder skills, so summing every skill
  overcounts the Overall level by 2; both are now filtered.

**State after today:** community `bogocat` — Woodcutting 65, overall level 93, rank
22,195, playtime 26m 10s. Local world `bogocat` — Woodcutting 63, left Tutorial Island
via `bootstrap.ts`.

**Next:** M1's remaining item is trace replay (re-run a recorded action sequence against
recorded states) — the prerequisite for scoring a policy change instead of an action
budget. Then M2 (bank loop).

## 2026-11-28 — fleet tooling, account creation, and what actually limits a fleet

**Accounts.** The engine registers a username on first login, so `scripts/new-bot.sh <name>`
(profile + first login + tutorial clear) is the whole create path: **17 accounts, ~4 s
each, 17/17 registered and cleared Tutorial Island first try**. `skipTutorial()` is 3
dialog clicks; passwords live only in gitignored `bot.local.env` files.

Fixed a verification bug found while doing this: `bootstrap.ts` compared `player.x/z`
against 3200 as the "left the island" test, but those are zone-local coordinates — they
read `6976,6464` on Tutorial Island and `6976,6976` in Lumbridge, so the check passed
before the skip and could never fail. It now asserts positive evidence: Lumbridge NPCs
present (Hans/Cook/Man/Rat), instructors absent, and the move from `(3094,3106)` to
`(3222,3222)` in world coordinates.

**Capacity** (`scripts/fleet.sh` + `bots/_template/throughput.ts`, a walk loop with no
combat and no contention, local world at 100 ms):

| bots | verdicts | per bot | aggregate | engine | bot procs | RAM |
|---|---|---|---|---|---|---|
| 1 | PASS | 10.0 act/s | 10 | ~10% | — | — |
| 8 paced | 8/8 | 10.0 act/s | 80 | 48% of a core | ~6.5 cores | ~4.5 GiB |
| 8 unpaced | 8/8 | 47.6 act/s | 380 | 58% of a core | ~7 cores | 5.0 GiB |
| 14 paced | 14/14 | 10.0 act/s | 140 | 54% of a core | ~9.3 cores | 7.5 GiB |

So the tick thread is not the limit; ~0.6–0.9 core and ~540–630 MiB per bot (each lite
client loads the full collision map) is. RAM caps tower at roughly 25 bots from the
current ~15 GiB free.

**Productive work is the real constraint.** 8 bots chopping at Lumbridge kept tripping on
the game rather than the harness: "Tree was felled by someone else" (all of them target
the same cluster), rats chewing a fresh account from 10 to 3 HP, and one death costing the
axe permanently ("You do not have an axe which you have the level to use"). Same 14 bots
sustained 140 actions/s on the walk loop, so this is loop design (M2/M3), not capacity.

Four harness bugs fixed on the way, all of the "reported something it had not verified"
kind:
1. the fleet table read `bots/<bot>/status.json`, so a bot whose script never wrote
   anything showed the *previous* run's PASS (now each batch exports `RS_STATUS_OUT` and
   the table reads that, reporting MISSING otherwise);
2. the logout-recovery helper overwrote the batch's status file, erasing earned xp (now
   run with `RS_STATUS=0 RS_TRACE=0`);
3. `findNearbyLoc(/^tree$/i)` without `reachable: true` returned trees behind fences and
   the bots burned their whole budget on "no route" (plan-review finding 11, confirmed);
4. an unbounded script phase could outlive the supervisor's timeout, so a wedged action
   left the character logged in and burning playtime (now `SCRIPT_TIMEOUT`, default 600s,
   and the fleet sets it from the batch duration).

## 2026-11-28 (cont.) — first rate measurements, and the axe-loss wall

**Rate table started** (local world, 100 ms ticks). Chop+burn beats pure chop on the
metric that matters — total level — because the board counts every skill's level equally
and early levels are nearly free:

| activity | ticks | xp/tick | levels gained |
|---|---|---|---|
| chop only | 300–450 | 50–57 | 1 skill |
| **chop + burn** (`chopburn.ts`, `w17`) | 451 | **68.5** | WC 1→36, FM 1→42 = **77 total levels** |

19 chops + 19 burns in 451 ticks: WC +11,875, FM +19,000 (30,875 xp total). The bench
maths is in `docs/ACCOUNT-PROGRESSION.md` §0: all 21 skills to level 20 costs 716,100 xp
for 420 total levels (1,705 xp/level), while one skill to 60 costs 710,080 xp for 60
levels (11,835 xp/level) — breadth is ~7x more score-efficient, so the policy is "always
run the best levels-per-tick activity", not "grind woodcutting".

**The axe-loss wall.** Death keeps only the 3 most valuable items. Three bots have now
lost their axe to a death (`w18`, `w02`, local `bogocat`) and are permanently unable to
chop: `You do not have an axe which you have the level to use`. There is no repair path
built — that is M3 (`repair-axe` via Bob's Axes for ~16 gp, or an inter-bot trade on the
local world). Until then a death is a dead account.

**Spots are part of the rate.** `(3191-3195, 3222-3228)` has two giant spiders: the 45 s
chop+burn survived at full HP, the follow-up chop run dropped to 6/10 and aborted under
the HP guard. Spot choice needs to be measured and recorded, not assumed.

**Unsupported claim caught in my own code.** I had written that `withOption: /chop/i`
combined with `reachable: true` "returned nothing" — the 0-chop run it came from was an
axeless bot; the filter was never tested against a healthy character. Comment corrected
rather than left standing as a plausible-sounding reason.

## 2026-11-28 (cont.) — M0 supervisor + M3 axe repair shipped; food is the wall

**M0 supervisor** (`scripts/supervise.ts`): reads `bots/<bot>/plan.json`, picks the
highest-priority runnable task (repair pre-empts training), runs it through the normal
`batch.sh` path so the logout/per-run status/trace are inherited, verifies the effect, and
writes `bots/<bot>/progression.json`. Three consecutive failures block the task and emit
`NEEDS-OPERATOR.md` (verified with a deliberately missing program). `--unblock` clears it;
the lock file makes two supervisors on one bot impossible. Per-world status files
(`status.local.json` / `status.community.json`) stop a local session from satisfying a
community precondition.

**M3 axe repair works.** `w18`, reduced to 3 items by a death, ran `repair.ts`: sold a
bronze sword (10 gp) and wooden shield (8 gp) at the Lumbridge general store, bought the
16 gp bronze axe from Bob plus a 1 gp tinderbox, and verified the axe in the inventory.
The supervisor now selects it automatically, because the failed session's own status file
shows the missing axe.

**Survival is now part of the loop**, not a guard: `bots/_template/survival.ts` eats when
hurt, kills anything adjacent (a level-2 spider dies in one hit), and only stops the
session at 30% HP. Effect on the rate: contested-spot chop+burn fell from ~88 to ~47
xp/tick because the bot spends ticks fighting; the quiet spot at `(3095,3260)` (scouted:
9 trees, zero aggressive NPCs) still yields 47-80.

**Food is the binding constraint, and it is not solved.** A 10-HP account takes ~2 damage
per spider fight and never heals; `food.ts` (net-fish at the river → cook on the Lumbridge
range) dispatches the fishing interaction and the server accepts it but no fish arrives
(0 raw shrimps over 6 attempts, with 18/28 inventory slots free and the net in the pack).
Not understood yet. Until it works, sessions are capped by HP, not by the xp budget.

Three own-tooling bugs found and fixed on the way, all of the "believed it was disabled"
kind: `RS_STATUS=0` is the *string* "0", so the logout helper kept overwriting the batch's
verdict with PASS (now parsed with `envFlag`); the fleet report inherited a previous run's
verdict (per-run `RS_STATUS_OUT`); and the food matcher counted **raw** shrimps as edible,
so the bot reported "food: 3" while starving at 1/10 HP.

## 2026-11-28 (cont.) — fishing solved, campfire cooking, combat for Hitpoints

**Game version, for the record:** this is LostCity **2004scape** — RuneScape 2 as of
**23 November 2004** (engine revision 289) with rs-sdk's bot modifications (accelerated xp,
infinite run, no random events, a Grand Exchange the era never had). Not OSRS (2007), and
nothing here works on Jagex's servers.

**Fishing: solved.** Three separate causes, found in this order:
1. net fishing is the NPC's own option — the content registers `[opnpc1,_saltfish]`; the
   item-on-NPC path (`opnpcu`) only answers for the matching spot type and otherwise just
   shows a message box, which the SDK reported as a successful dispatch;
2. **the spot type was wrong.** Lumbridge's river spot is `0_50_50_freshfish` (lure/bait,
   needs Fishing 20) and refuses a net. Config names encode the map region as
   `0_<x/64>_<z/64>`, so net-fishable `_saltfish` spots are elsewhere; the nearest is
   **(3085,3230)** (Edgeville river), confirmed by the wiki's `m48_50` entry.
3. fishing spots move (`timer=1`, wanderrange 20), so roughly half of the clicks are
   discarded server-side ("Server discarded the interaction ... mid-action"). Retrying the
   interaction is the fix: 6 shrimps in one session.

**Cooking: campfire instead of the kitchen.** The Lumbridge castle range was not reachable
from the courtyard, which stranded every caught shrimp. A log + the tinderbox every account
carries is enough: `burnLogs`, then cook on the resulting `fire` loc
(`[oplocu,_cooking_fire]`). Verified 3 shrimps cooked; the fire expires mid-batch, so the
loop needs a relight step.

**Combat: Hitpoints is the ratchet.** `combat.ts` kills rats/goblins/men and rotates the
combat style, so Attack/Strength/Defence/Hitpoints all level (each worth +1 on this board).
One 60 s session: **Hitpoints 10 → 17**, 8 kills, 5,168 combat xp, 8.2 xp/tick. A second
session took a fresh account to 21 max HP. That is the durable fix for the HP ceiling: more
max HP per session instead of more shrimps per session.

**Still the wall:** food *quantity*. With 3 cooked shrimps a 21-HP bot eats through them
mid-fight and dies anyway (observed twice). Needs a stock target of ~10 before long sessions,
plus the safer `(3095,3260)` spot as the default training ground.

## 2026-11-28 (cont.) — research pass: what the ecosystem does better

Looked outside the repo (`docs/METHODS-RESEARCH.md` has the full write-up and links). Sources:
runebench's published per-task trajectories and costs, OSRSBot (an LLM agent for rs-sdk),
RS-DayTrader (strategist/operator/developer split), the 2004scape wiki/drop tables.

**Measured, from runebench's own result files** (mean peak xp/min across 5 models, 30-min
tasks): firemaking 901 · fishing 662 · cooking 612 · woodcutting 565 · thieving 420 ·
mining 350 · fletching 265 · strength 207 · smithing 183 · defence 152 · ranged 146 ·
attack 126 · hitpoints 60 · magic 35 · prayer 35. Cheap skills first — which is exactly what
the breadth policy says, now with numbers behind it.

**Model economics** (same 16 tasks): fable-5 611 mean / $129 · glm-5.3 357 / $16 ·
deepseek-flash 218 / $5.74 · gemini-3.5-flash-lite 141 / $18 · gpt-5.4-nano 37 / $9.

**Adopted immediately:**
1. *Stockpile → burst* is the big lever (one run went 80 → 2,025 xp/min by separating
   gathering from processing). Our chopburn is already that shape; the next step is banking.
2. *Tiered burning*: the wiki says willows need Firemaking 15 — the **server says 30**
   (`firemaking.obj`: logs 1/400xp, oak 15/600, willow 30/900, maple 45/1350, yew 60/2025).
   `chopburn.ts` now picks the best tier the character can both chop and burn (2.25x FM xp
   per burn at willows).
3. *Combat: damage first, then burst.* Strength → Attack → Defence (each Strength level
   multiplies all later xp), plus the fast-retarget shortcut (`sendInteractNpc` at ≤2 tiles
   instead of `bot.attack`, which pays pathfinding per engagement), on cows (-21 defence).
   Measured: **24.4 xp/tick and 21 kills in 45 s**, versus 6–8 xp/tick on rats with the
   porcelain action — a ~3x improvement.
4. *Repair covers the fishing net* (Gerrant's, Port Sarim, 5 gp): without it the supervisor
   bounced between "repair" and "food" and never stocked up — found by running it.

**Result:** the first three-consecutive-PASS supervisor run on `w19` — food (+23 levels),
combat (+33 levels), combat (weak: 0.4 xp/tick). The weak one matches a problem the
benchmark agents hit too: **the cow field depletes** faster than it respawns, so target
rotation (not just style) is the next lever.

**SDK quirks worth testing in our fork** (their build had these broken; ours may not):
`bot.fletchLogs()` (Make X dialog never filled), `withdrawItem(x, -1)` (withdraw-all). Our
fork implements the count dialog and `allowAll`, so these need a verification run rather
than a rewrite. Operational traps to keep in mind: MCP calls >3–4 min drop the socket, and a
background script plus MCP cannot share one bot.

## 2026-11-28 (cont.) — cost tracking, jitter, and the collaboration design

**Cost is now tracked, both halves.** `bun scripts/cost.ts <bot> [--session <pi-log>]`:
runtime is $0 per session (deterministic scripts, no model in the loop); authoring is
measured from the pi session log's per-call `usage.cost.total`. This entire stack — upstream
merge, local world, supervisor, repair, the fishing investigation, combat, the research pass
— cost **$0.96 across 406 model calls**. That is ~$0.008/level and ~$0.03/1k xp so far, and
it amortises to zero because the programs keep running.

Reframed in xp/tick (the unit our ledger uses, benchmark rates normalised to 400 ms ticks):
LLM-in-the-loop agents achieve **0.9–4.1 xp/tick** at $0.002–0.027 per 1k xp, while our
scripted chopburn runs at **47–68 xp/tick** for $0. The two levers are "no model in the loop"
and "spend the expensive model once, on the novel part". Break-even against the cheapest
per-decision agent (deepseek-flash, $0.0016/1k xp) is ~600k xp of scripted play ≈ 45 real
training sessions, after which the stack is free.

**Timing jitter** is implemented (`ACTION_JITTER_TICKS`, `BOT_PHASE_OFFSET` in `survival.ts`)
and off by default — there is no anti-cheat to evade here, so its value is de-synchronising a
fleet (same-tick bots fell each other's trees; same-tick logins collide on takeover) and
exposing races. Its cost is arithmetic rather than measured, because the A/B run died: at a
measured 30 ticks/chop, uniform 0..N jitter costs N/2 extra ticks per action, so N=2 ≈ 3% of
rate, N=6 ≈ 10%. The clean A/B needs a safe spot plus a food stock to survive it.

**Willows are live.** The tiered-burn change picked up automatically once `w19` reached WC 43
/ FM 46: `tier":"^willow$"`, 32,437 xp in 483 ticks (67.2 xp/tick), against ~68 xp/tick on
normal logs — the win is that the *same ticks* now buy 2.25x the firemaking xp, which is what
matters when the skill, not the rate, is the constraint.

**Collaboration:** design in `docs/COLLABORATION.md`. xp is not shareable, but items are —
food, axes and coins are exactly what our failure modes need. Recommended architecture is a
deterministic *quartermaster* (reads every bot's `status.local.json`, emits a trade plan)
plus a T0 `supply.ts` per bot, with the LLM doing strategy only. First experiment queued:
the axe mule (stocked bot → axeless bot, verify on the receiver), which would remove the
"death = dead account" wall permanently.

## 2026-11-28 (cont.) — members verified, old-suite review, hero quest ladder

**Members: yes.** The engine upgrades the account on login when the world is members
(`LoginServer.ts:514-518`: `nodeMembers && !account.members` → set `members = 1` when
`autoSubscribeMembers`). Both our local world (`NODE_MEMBERS=true`) and the community server
(`fly.toml:24`) are members worlds, so Kandarin/Ardougne/Seers/Catherby, members Karamja and
the members quests are all open — `w19`'s first login already flipped the flag.

**Old suite (`automaton-alpha`, Python, master).** pyautogui + OpenCV template triggers
(level-up detection), cubic Bézier mouse paths (`bezier4`/`bezier3`), 1–4 px coordinate
jitter per click, `time.sleep(random.random())` between clicks, `dropAll()` every 28 items,
and randomised breaks — `logback(random.randint(60,300))` every 7 loops,
`logback(random.randint(600,1800))` every 22. Worth keeping: **session-length and
break randomness** (a fixed cadence is itself a signature) and cycle-count-triggered
inventory dumps (we key off "inventory full" instead, which is equivalent). Now obsolete:
Bézier paths, template matching and pixel polling — the SDK hands us exact state and
server-authoritative actions, so there is no anti-cheat surface and no reason to fake input.
The shape that aged best is the loop→logout discipline: their `logback` is our
`batch.sh`+`sendClickComponent(2458)`.

**Hero quest ladder is data now.** `bun scripts/quests.ts [--no-req]` parses
`wiki/quests/*.md`, converts each reward to **levels gained at level 1** on this server's
curve (the breadth-weighted unit), and ranks all 40 quests. Headline: **19 gate-free quests
are worth +66 levels and 35 quest points** — enough QP for Dragon Slayer (32), the +28-level
endgame prize. Waterfall Quest is the standout: +22 levels, 27,500 xp, **no gates at all**,
only items (rope, 18 runes, food) and danger. Plan and per-quest item dependencies in
`docs/HERO-QUESTS.md`; the item dependencies are exactly what the quartermaster should farm
(worker bot buys rope/runes, fisher/cook supplies food).

Gap recorded: `BotWorldState` has **no quest state** (no journal, no quest points, no
stage) — a hero program must keep its own `bots/<bot>/quests.json` ledger and verify each
step by effect, with the reward xp as the completion oracle. That is the same
positive-evidence rule the rest of the stack uses.

## 2026-11-28 (cont.) — hero quest framework + Cook's Assistant discovery

**Framework shipped** (`bots/_template/quest-lib.ts`): a resumable per-quest ledger
(`bots/<bot>/quests.json`, stages + evidence + block reasons), dialog navigation with option
preference, item-on-NPC/loc helpers, ground pickup, area *seek* (walk a list of waypoints and
probe — fields move, single tiles break), and a reward verifier. `quest_cooks.ts` is the first
user of it.

**Verified on `w21`**: the multi-page Cook dialog with the right branch (`What's wrong?` →
`Yes, I'll help you.`), and **milking a cow by using the bucket on it** — which also corrected
my own mistake: I had concluded milk was unimplementable because grepping the unpacked npc
config found no `Milk` option. The live interaction accepts the bucket; the config grep was
misleading. Verify the interaction, not the config.

**Field coordinates discovered by scouting** (the wiki's are ~40 tiles off on this map):
chicken farm with eggs on the ground at (3220-3240, 3290-3300); wheat field at (3205-3230,
3340-3355) with **dark wizards patrolling its north edge**; Lumbridge cooking range at
(3190,3345). `scout.ts` now reports locs and ground items as well as NPCs.

**Windmill: not found.** Scanned the whole (3150-3230, 3290-3360) block — no `Hopper`,
`Windmill` or `Flour bin` loc. That is the one blocking step for Cook's Assistant, which makes
it a poor *first* hero quest despite the reward. Recommending **Fight Arena** (no items at all)
or **Tree Gnome Village** (6 logs we can chop) as the first completable hero quest instead.

**Roadmap jot (operator idea):** a *recovery runner* role — when a hero dies, a second account
retrieves the dropped items. Needs `Protect Item` (Prayer 25) on the hero, run energy/Agility
and a teleport unlock for the runner, and a per-area route table; only possible on the local
fleet (the community server is one account), and death drops are visible to others only after
a delay. Written into `docs/COLLABORATION.md`, not scheduled.

## 2026-11-28 (cont.) — mined the unmerged PR queue; four cherry-picks applied

Asked whether there were unmerged user submissions that help. Yes — a lot, and two of them
were blockers we had worked around by hand. Survey written up in `docs/UNMERGED-PRS.md`;
our fork was level with `upstream/main` (0 behind) at the time.

**Applied** (branch `cherry/prs`, typecheck + the PR's own tests green):

| PR | what it fixed |
| --- | --- |
| #118 (closed!) | dairy cows can be milked — `[opnpc1,cow] → @give_milk`, op1=Milk. This is the exact gap I hit with Cook's Assistant; the wiki says "dairy cow" and the live cow had no Milk option. Closed PRs are still fetchable via `git fetch upstream pull/<n>/head:pr-<n>` |
| #117 | NPC dialog choices that only have text — the bare "Click here to continue" pages our quest dialogs kept seeing |
| #131 | read a queued LOGOUT before a close counts as a disconnect — our recurring "session did not end via logout" false failure. Its 5 tests pass here |
| #75 | match pack checksums to rs-sdk custom content — removes the `BUILD_VERIFY=false` hack in principle; after applying, `.loc` passes but `.obj` still mismatches on our content, so local builds keep the flag |

**Highest-value remaining port: #74** — `publish quest progress and quest points in bot
state` (+259, additive). That is precisely the gap `quest-lib.ts` works around with its own
ledger. Marked CONFLICTING only because it predates newer main; a manual port is ~1 h.

**Also worth mining:** #54 (closed) is a full progressive trainer + **Cook's Assistant**
implementation (2.9k lines, wiki index/world scripts, a progressive API) — different shape from
our supervisor but the best source of ideas; #14 (closed) does quest status via varps; #108 is a
cleaner MCP-side action observer; #39 documents the intended trade API (ours already has it);
#62 kills the Al Kharid toll-gate pathfinding trap we will hit going to Al Kharid; #42 adds the
XP column the board lacks; #79 lets servers disable the level-up interface that eats our action
queues; #127/#132 put ground items (and fires/stumps/doors) in the world feed, which the
recovery-runner idea needs.

**Cook's Assistant progress after the milk fix:** stages 1–3 verified (accept, milk, egg at the
newly scouted (3230,3295) field). Blocked now on the **wheat/grain step**: the wheat field is at
(3205-3230, 3340-3355) and its north edge is the **Demon Slayer stone circle** (Delrith + a
dozen dark wizards), and no `Hopper`/`Windmill`/`Flour bin` loc exists anywhere in
(3150-3245, 3290-3370). The mill is elsewhere on this map — the next step is to find it (or pick
a different first hero quest entirely: Tree Gnome Village, 6 choppable logs).

## 2026-11-28 (late) — world index; both stage-0 quests complete from fresh accounts

**`scripts/world-index.ts`**: every map-placed loc / NPC spawn / ground item from
`server/content/maps/*.jm2` (`level lx lz: id …`, world = map*64 + local), names and ops from
`pack/*.pack` + config blocks. 100,707 rows (91k named locs, 8k NPC spawns, 1.2k objs), 0.5 s
build. First two queries closed both quest blockers: hopper at (3166,3307) **L2** — inside the
box scouted from the ground — and the ghost's skull, a ground item at (3120,9567).

Read the rs2 next, and three more assumptions fell: the skull is Take (not an altar search);
the "altar" is the opened coffin (`loc_change`); and the ghost's only advancing branch is
"Yep, now tell me what the problem is." — our keyword scorer favoured "No, you sound like…".

Bugs found by running, in order: coffin loc swap not yet published when the skull was used
(wait for `Close`); hopper-controls message slower than a 3-tick wait (poll); mill session
resumed on L2 (floor-aware `toFloor`); a ladder click dropped right after the controls
animation (retry `climb`); an index-based message mark broke on the capped buffer (cursor on
`observationId`); `talkPath` read the just-answered page as an unplanned choice on a *fresh*
bot and abandoned Aereck's conversation before the varp-setting continue page (wait for the
page to change). The last one only showed up on a fresh account — resume-only success hid it.

Result: `w23` Cook's Assistant and `w22` Restless Ghost each complete in one session from
zero (journal complete, QP +1, Cooking +7,500 / Prayer +28,125 at xpRate 25). `w21` too.

## 2026-11-28 (later) — issue #1: the session verdict was one bit

**Read first:** the supervisor decided PASS/FAIL with `effectProven = xp > 0`
(`scripts/supervise.ts:349`). Measured the damage before changing anything: 200 per-run status
files, 39 distinct error messages, 28 ledger sessions. Six message shapes covered almost every
failure, and the rates said the bit was wrong in both directions — `w17` chopburn earned
**34,125 xp in 385 ticks (88.6 xp/tick) and was filed FAIL** (aborted on HP, so its rate never
entered `task.xpPerTick`), while `w19` combat earned **265 xp in 640 ticks (0.41) and was filed
PASS**.

**What shipped** (`scripts/lib/session-outcome.ts` + `supervise.ts` + `status.ts` + `cost.ts`):
three facts per session — `progressed` (xp > 0, or a PASS on a repair task per I3), `aborted`
(classified from the run's own message: hp / stall / precondition / timeout / error, with the
message→arm table and its counts in the comment), `degenerate` (progressed but under the task's
xp/tick floor). Verdicts `PASS` / `ABORTED` / `FAIL` / `ERROR`. Rate floor defaults to **1.0
xp/tick**, chosen from the measured distribution (slowest legitimate session 5.05, the outlier
0.41) and overridable per task / per plan / by env. One rate sample per session that spent
ticks. The 3-strike block counts **no-progress** sessions only; a productive abort resets it.

**Rebuild** (`--rebuild`, `--dry-run` first): all 5 ledgers re-derived from their own
`runs/*-status.json`. 28/28 sessions matched (bot + script + `updated ≤ at`); 6 verdicts
corrected, 0 unmatched, second pass a no-op. Aggregate went 13p/15f → 15p/6a/10f.

**Two traps found while proving it live** (both are the "check that could not answer"
pattern again):

1. **A stale `status.local.json` inflates level counts.** The first live session after the
   change (w19 `food`, 0 ticks) reported "+2 levels" — Attack 31→33 had happened in an
   *unrecorded* run hours earlier. Level deltas now come from the trace's pre-session digest
   (`levelsGained()`; the observer's first record carries the state before the first action),
   falling back to the status comparison only for a run that spent ticks. Rebuild prefers the
   trace too, which corrected the same inflation in the old entries.
   Corollary measured the hard way: levels are **not** derivable from xp here — the engine's
   curve at `xpRate: 25` is not the 1x curve (9300 Attack xp reads level 33, the 1x curve says
   9), so don't try.
2. **`chopburn` wedges on a full inventory.** Second live smoke on `w20`: 344 ticks for **one**
   chop (1.8 xp/tick) because the pack was 28/28 with 24 logs — "Your inventory is too full".
   `woodcut.ts` has a drop-on-full branch; `chopburn.ts` does not. Above the 1.0 floor, so it
   still records PASS — the floor is a floor, not a quality gate. Fix belongs with the
   food/stock changes (#2/#4), not the verdict.

3. **The same staleness hits preconditions, not just levels.** `w19`'s `food` task was selected
   because `has_net` matched the last recorded status (15:09: `Small fishing net`, `Bronze axe`,
   `Tinderbox`); the account had died in an *unrecorded* run since and was down to three willow
   logs when the session started, so the run died on "no small fishing net". Diagnosis is the
   status file's own history, not a regex disagreement: 15:09 inventory had the kit, 19:42 had
   none. A stale precondition is a login spent on a task that cannot work — filed as its own
   issue rather than patched here.

## 2026-11-28 (night) — #2 + #5: quests are supervisor tasks, and preconditions now probe

**What the issues asked for** (#2): quests as plan entries so the fleet climbs the ladder
unattended; the journal as the effect; never rerun a finished quest; rank quests against
training by levels-per-tick. (#5, folded in): preconditions were read from a status file that
only a recorded run writes, so after any unrecorded run they describe the past — `w19` was sent
on `food` with a 4.5-hour-old "has_net".

**Shipped.** `sdk/observe.ts` now publishes `quests` / `questPoints` / `equipment` / `stateAt` in
the status file. `computeOutcome` takes a `quest` on the task: journal `complete` = the effect,
a journal that contradicts a green batch = `ABORTED`, and **no** journal = fall back to the xp
reward (absence of telemetry may not select a negative claim). `selectTask` has two guards
against rerunning a done quest (declared precondition + implicit journal check), ranks quests as
`levels / median(ticks)` where `levels` comes from `reward_xp * 10 * xp_rate` on the server curve,
and skips them for the degeneracy floor (a one-off is not degenerate for being slow). New
`bots/_template/probe.ts`: login → publish state → logout. Past `max_status_age_s` (1800s) a
state precondition is *unknown*, and the supervisor spends one probe session instead of guessing.
`--dry-run` prints the age of the file it decided on, plus each precondition's verdict and why.

**Acceptance, one unattended run on `w06` (30 → 167 total levels, 5 sessions):**

```
probe                    PASS   0 xp / 0 ticks        (no status file -> probe first)
quest:cooks_assistant    PASS   7,500 xp / 596 ticks  +29 levels
quest:restless_ghost     PASS  28,125 xp / 1053 ticks +46 levels
chopburn                 PASS  21,000 xp / 730 ticks  +64 levels
chopburn                 FAIL  stall — no xp observed
```

Immediately after: `--dry-run` selects `chopburn` only, journal reads both quests `complete`,
QP 2. Rerun guard verified both ways in `scripts/test/supervise-preconditions.test.ts` (a
completed quest is not selected even with the precondition removed from the plan).

**Units, finally nailed down.** `UpdateStatEncoder.ts:12` writes `(exp / 10) | 0` to the wire, so
every xp number the SDK, the ledger and these docs carry is **server xp ÷ 10**. That explains
the earlier "levels can't be derived from xp" dead end, and it means quest rewards quoted from
the wiki need `× 10 × xpRate` before they mean anything here: Cook's Assistant is 7,500 in our
units = 75,000 server xp = Cooking 1 → 28, not "+300 xp". `docs/METHODS-RESEARCH.md`'s
comparison against runebench's "peak xp/min" is still unverified on this point — do not quote
our xp/tick against another harness until that is checked.

**Review round 1 (two real bugs, both invisible in the acceptance run):**
1. `questLevels` mixed units — `status.xp` is client units but the xp curve is server units, so a
   quest rewarding a skill that already had xp was overstated (level 30 Cooking predicted +23
   levels instead of +8). Correct for a fresh skill, which is exactly why `w06` looked right.
2. `questCompleteIn` returned `null` for *both* "no journal" and "journal doesn't list that name",
   so a plan typo (`Cooks Assistant`) fell through to the xp fallback and could record PASS
   against a journal that never confirmed the quest. Now: exact match, then shortest substring,
   else `unlisted` — which refutes with `aborted: incomplete`.
Also fixed from the same round: a probe session was re-classified as a `train` task by `--rebuild`
(so a PASSing probe became a no-progress FAIL); a *fresh* status with no journal dead-ended
instead of probing; a quest that aborts cheaply forever could starve training (now halved per
abort); `stateAt` is stamped where the state is read, not where the file is written.

**Still true, now twice-measured:** `chopburn.ts` has no drop-on-full branch. With a 28/28 pack
it burns a whole session on one chop and the stall guard ends it (session 5 above; `w20`
earlier at 1.8 xp/tick). `woodcut.ts` has the branch — port it before farming chopburn.

## 2026-11-28 (late) — #4 first measurement: thieving, and the food truth

**Rule adopted after review:** no network lookups for game facts. The repo is the spec
(`server/content` rs2 + configs + pack, `world-index.ts`, `learnings/`, local `wiki/`). Written
into HANDOFF §6b. Cost of learning it: I reasoned from memory that travel is "paid every
session" — it is not, position persists (`PlayerLoading.ts:75` restores x/z from the save), so a
move is paid once and the supervisor's *lack of a position term* is the real bug (#8 corrected,
folded into #4).

**`bots/_template/thieve.ts`** — pickpocket men/women at Lumbridge, effect-gated on thieving xp
(never the dispatch), stall guard on xp (200 ticks), stun-streak valve at 20. Two 30-second
traces on `w19`, level 1 → 43:

| trace | ticks | steals / attempts | xp | xp/tick | HP floor |
| --- | --- | --- | --- | --- | --- |
| 1 (lvl 1→32) | 303 | 46 / 154 | 9,200 | **30.4** | 27 → 17 |
| 2 (lvl 32→43) | 301 | 59 / 146 | 11,800 | **39.2** | 17 → 11 |
| 3 | — | — | — | — | **FAIL hp 8/27, food 0** |

Server table behind it (`skill_thieving/configs/pickpocking/pickpocket.dbrow`): man/woman level 1,
`experience=80` (server units), `stun_ticks=8`, `stun_damage=1`. So a 30-second session ate ~90-108
damage in stuns. **Thieving is a food activity in disguise** — best single-skill xp/tick measured
so far, and it cannot run without a food stock. That is the third independent confirmation that
the food chain (fishing → cooking → carry) is the load-bearing dependency, not a nicety.

First attempt on `w06` (fresh, no food) died down to 3/11 HP and aborted: a fresh account should
hit `food` before `thieving`, which the supervisor's repair pre-emption already does once food
has a rate.

**Correction (same session, better model):** calling thieving a "food activity" overstates it.
The operator's point is right and the server agrees: respawn is `p_teleport(map_findsquare(0_50_50_21_18,
0, 2, …))` = **(3221±2, 3218±2)** (`player/scripts/death.rs2:50`) — Lumbridge centre, i.e. on top
of the men/women — with the 3 priciest items kept and everything else dropping at the death tile
for `lootdrop_duration = 200` ticks. So a thieving death costs ~10 ticks of walking and nothing
else, and food's value is *session length*, not survival. What matters is a per-area death cost:
`walk_back + items beyond keep-3 + loot lost if walk_back > 200 ticks`. Near home that is ~0; in a
far area, or while carrying something pricier than the keep-3, it is not.

**Also learned:** `MAX_STUN_STREAK` was the wrong primary check — at level 1 eight stuns in a row
is normal luck, not a wrong target. `stat_random(thieving, success_chance)` from the dbrow is the
real model; the falsifiable gate is "no xp in 200 ticks".

## 2026-11-28 (later still) — fletching: sourcing logs, and why one bow at a time is slow

**Log sourcing decision (independent, not a quartermaster).** A log is already worth two skills:
chopping gives Woodcutting (`trees.dbrow`: normal 250, willow 675 server xp) and the *same* log
gives Fletching (`cut_logs.dbrow`: normal longbow 100 at level 10, willow longbow 415 at level 40).
A mule would not create xp, only move items between two bots that are both free — and it costs a
second simultaneous login plus a trade window. Trading *is* implemented (`bot.trade`, `tradeWith`,
`acceptTrade` + tests), so a quartermaster is a program, not new protocol; it earns its place when
an input **cannot** be produced in the same session (runes for Magic, bars for smithing, a mould).

The knife, the one input fletching needs, is a **map-placed ground item at (3224,3202)** in
Lumbridge — `world-index.ts 'knife' --type obj` — so the whole chain is self-contained.

**Measured** (`w06`, one 46 s session, knives+oak logs inherited from earlier sessions):
`462 ticks, 2 chops, 2 bows, WC +1,250, Fletching +375, 3.52 xp/tick total (0.81 Fletching),
231 ticks/bow.` That is a *lower bound*, and the reason is visible: `fletchLogs` clicks the named
product button, i.e. **make 1**. The interface publishes Make X / Make 10 / Make 5 beside each
product (`sdk/action-quantity.ts:112-130`), so a bow should cost a fraction of 231 ticks once the
make-N path is used. Instrument the dialog before quoting a fletching rate.

Two bugs found by running (both fixed):
- oak logs at Fletching 1 are **unfletchable** — `cut_logs.dbrow` has no shaft product for oak and
  its bows need level 20/25 — so the first version looped on "No fletching product matched".
  The program now picks a product from (log tier, Fletching level) and drops log tiers it cannot
  work.
- a 28/28 pack makes every tree a failure (the chopburn wedge, third sighting). `fletch.ts` drops
  unstrung bows and unusable logs before chopping and fails loudly if the pack is still full.

## 2026-11-28 (night) — the dialog is the rate: fletching 3.5 -> 25 xp/tick

**The measurement that mattered.** `bot.fletchLogs` clicks the button that carries the product's
*name*, and in every make-X dialog that button is **make 1**. A live dump
(`bots/_template/fletch_probe.ts`) of the fletching dialog:

```
1 Make X | 2 Make 10 | 3 Make 5 | 4 "15 Arrow Shafts"
5 Make X | 6 Make 10 | 7 Make 5 | 8 "Short Bow"
9 Make X | 10 Make 10 | 11 Make 5 | 12 "Long Bow"
```

So one bow cost a whole open-click-wait cycle: **231 ticks/bow, 3.52 xp/tick**. Clicking the
quantity button of the product's own group (`Make 10`, i.e. product index − 2) makes ten:

| trace | ticks | chops/bows | WC xp | Fletch xp | xp/tick | ticks/bow |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 410 | 12 / 11 | 7,500 | 2,750 | **25.0** | 37.3 |
| 2 | 422 | 9 / 9 | 5,625 | 2,250 | **18.7** | 46.9 |
| 3 | 403 | 11 / 11 | 6,875 | 2,750 | **23.9** | 36.6 |

Median 23.9 xp/tick across two skills, Fletching 1 → 34 over three sessions. That is a **6.8x**
correction from one button, and it is the first measurement where a skill the fleet had never
trained rivals the woodcutting loop on the board's own currency (Fletching levels are cheap now;
Firemaking levels are not).

Captured as a reusable helper (`bots/_template/skill-dialog.ts`, `makeQuantity`) because crafting,
smithing and cooking use the same four-button layout, plus a test
(`scripts/test/skill-dialog.test.ts`) that pins the live layout so a UI change breaks a test
instead of a session.

**Upstream candidate:** `bot.fletchLogs(product)` should take a quantity, or click the group's
quantity button by default — the SDK's name-matching resolver is correct about *which* button is
named, but "make 1" is the wrong default for a bot.

## 2026-11-28 (night, second pass) — mining, and two ways a session lies about itself

**`bots/_template/mine.ts`** — copper/tin at the south-east Varrock mine (the nearest ore with
**zero** aggressive spawns within 12 tiles; Lumbridge has none within 40). Five traces, Mining
1 → 51, no damage taken at all:

| trace | ticks | ore | xp | xp/tick | level |
| --- | --- | --- | --- | --- | --- |
| 1 | 450 | (counter broken, see below) | 10,500 | **23.33** | 1→34 |
| 2 | 467 | 718 (broken) | 7,875 | 16.86 | 35→42 |
| 3 | 466 | 612 (broken) | 7,438 | 15.96 | 42→46 |
| 4 | 315 | 11 | 4,813 | 15.28 | 47→49 |
| 5 | 307 | 11 | 4,812 | 15.67 | 49→51 |

Two bugs, both of the same family — **a counter that could not have been wrong about the thing
I asked it**:

1. `interactLoc(rock, 'mine')` returns `success: true` for a click that mined nothing, so my
   "mined" counter read **1,026 ore in 450 ticks** (0.4 ticks/ore — physically impossible). The
   number that mattered (xp) was always right; the description was fiction. Now only an ore
   delta counts.
2. Then the opposite error: the ore lands a tick or more *after* the click (published state
   lags), so eight fast clicks in a row read as "no ore" and aborted healthy sessions with the
   rocks in view. Gate on **xp stall** (150 ticks), exactly as `thieve.ts` does — the same trap
   the HANDOFF lists for quest dialogs and loc swaps, now hit in a production program.

Also: the index names these locs **"Rocks copper ore" / "Rocks tin ore"**, so a `^Rocks$` match
finds nothing while the rocks sit one tile away — the "check that could have falsified it" rule
again, this time caught by the run rather than by a doc.

Fleet rate table now has rates for **four skills the hive had never trained**: thieving
(30–39), fletching (18.7–25 across two skills), mining (15–23), and the quests' Cooking/Prayer.

## 2026-11-29 — the supply/skill split, and the mule that doesn't pay (yet)

**Method.** One session, two phases (`FLETCH_STOCK_MS`): chop only, then fletch only. That
separates the *supply* rate from the *skill* rate in a single run, instead of averaging them into
one opaque number.

| phase | ticks | output | client xp | xp/tick |
| --- | --- | --- | --- | --- |
| stock (chop 50 s) | ~500 | 10 logs | 6,250 WC | **12.5** |
| fletch (50 s) | ~500 | 16 bows | 4,000 Fletch | **6.2** |
| whole session | 1,002 | — | 14,000 | 14.0 (additive check ✓) |

Unit check that cost me a wrong derivation mid-run: **625 client xp per normal log** (250 server ×
xpRate 25 ÷ 10 on the wire), 250 client xp per normal longbow (100 server × 25 ÷ 10). Dividing by
250 instead of 625 inflated my log count 2.5x and made the phases look contradictory; the
`WC_XP_PER_LOG` constant now carries the measurement and its arithmetic.

**The finding: a supply mule does not pay for fletching.** Chopping is 12.5 xp/tick, fletching is
6.2 — handing logs from a chopper to a fletcher converts 12.5 into 6.2. The mule only helps where
the receiving skill *beats* the supplier's rate per tick, or where the input cannot be produced in
the same session at all (runes, bars, moulds). Fletching is neither: it just needs a knife that
spawns on the ground.

Caveat worth keeping: raw xp/tick is not the board's currency — *levels* per tick is, and
Fletching's levels are much cheaper than Woodcutting 62's. So fletching can still win the argmax
at the same time as losing on xp/tick; that is exactly why the policy divides by marginal xp
per level rather than comparing raw rates.

**Also:** `chopburn`'s 47–88 xp/tick and "chopping alone" at 12.5 are the same chop — the
difference is entirely the Firemaking burn of the log. Worth remembering before treating
chopburn as a woodcutting benchmark.

## 2026-11-29 (later) — travel in the policy, and a 10-session unattended run

**Travel and death cost are now part of the score** (`scripts/lib/travel.ts`, 15 tests). A task
declares `area: {x, z}`; the policy scores it

```
rate * session_ticks / (session_ticks + travel_ticks + death_chance * death_cost)
```

with `travel_ticks = chebyshev(here → area) / 2` and `death_cost = walk back from the respawn
point (3221,3218) + 200 ticks if the walk back exceeds the loot window`. Consequences that fall
out of the arithmetic rather than from a stickiness constant: a bot already in the area pays
nothing and keeps ties; unmeasured tasks are tried nearest-first; a 45-second session can no
longer justify a 63-tile walk it does not amortise.

**Ten unattended sessions on `w06`** (fresh account this morning, now Mining 51 / Fletching 45+ /
Woodcutting 62):

| # | task | outcome | xp/tick | levels |
| --- | --- | --- | --- | --- |
| 1 | fletch | PASS | 32.3 | +8 |
| 2 | thieve | PASS | 26.0 | +8 |
| 3 | mine | PASS | 12.0 | +2 |
| 4 | chopburn | PASS | 45.9 | +23 |
| 5 | chopburn | ABORTED (hp) | 67.2 | +12 |
| 6 | chopburn | FAIL (hp, 18 ticks) | 0 | 0 |
| 7 | fletch | PASS | 35.4 | +5 |
| 8 | thieve | ABORTED (error) | 14.5 | 0 |
| 9 | thieve | ABORTED (hp) | 24.7 | +2 |
| 10 | fletch | ABORTED (hp) | 26.5 | +2 |

**Zero deaths**, 5 PASS / 4 ABORTED-with-progress / 1 FAIL, and the policy never ran out of
tasks. Two things it proves and one it exposes:

- The argmax does pick non-woodcutting activities (fletch, thieve, mine) — the M2 acceptance test
  — and it picked the *nearest* unmeasured one (fletch at 9 tiles) over the mine at 62.
- The ABORTED/FAIL split earns its keep: session 5 was 31,635 xp at 67.2/tick and would have
  been a bare FAIL under the old boolean; session 6 was a genuine no-progress failure.
- **HP, not policy, ended four of ten sessions.** w06 has no food and thieving/starvation chip it
  to the floor. That is the food chain coming due exactly where the death-cost model says it
  matters — and it is the next thing to fix, not the rates.

## 2026-11-29 (end of the M2 push) — firemaking alone at 41.4 xp/tick, and the quest answer

**Burning alone is the fastest single-skill rate measured so far: 41.4 xp/tick.** 12 logs burned
in 290 ticks (24 ticks/burn), 12,000 client xp — 1,000 per log, which matches the server table
(`firemaking.obj`: logs 400 server × xpRate 25 ÷ 10). It also explains chopburn's numbers
exactly: the same log is worth 625 (chop) + 1,000 (burn), and the burn costs a fraction of the
chop's ticks.

One bug the run exposed (fixed): after a successful burn the bot was standing **on** its own
fire, so every follow-up click was "You can't light a fire here." It now steps two tiles away
between fires.

**Rate table after M2 (client xp/tick, local world):**

| activity | rate |
| --- | --- |
| burning logs (stocked) | **41.4** |
| thieving (men/women) | 26–39 |
| chopburn (two skills) | 45.9–67.2 |
| fletching + WC (same session) | 18.7–35.4 |
| mining (copper/tin) | 12–23 |
| chopping alone | 12.5 |
| combat | 6–14 |
| fletching alone | 6.2 |
| cooking (food.ts, fishing + cook) | ~5 (1 trace, and food.ts is now failing on fishing) |

**Quests dominate all of it.** Server scripts, not wiki: Waterfall Quest awards
`stat_advance(attack, 137500)` **and** `stat_advance(strength, 137500)` — at xpRate 25 that is
343,750 client xp per skill, i.e. 1 → ~73 in both from one quest. Fight Arena:
`attack 121750` + `thieving 21750`. Measured quest sessions run at ~0.04-0.05 **levels** per tick
(Cook's +29 levels / 596 ticks, Ghost +46 / 1,053) against ~0.0004 for chopburn at Woodcutting 68
— a hundredfold difference, and it needs no food, no tools and no travel budget.

Which reframes the whole plan: the fleet has been grinding for levels that a quest ladder hands
out in single sessions. The quest-as-task machinery (#2) is already in place; what is missing is
one program per quest (the recipe in HERO-QUESTS is ~1 hour each) and the item/level gates.

**Cooking is the one M2 line still open**, and it is blocked by `food.ts`'s fishing: 14 attempts
in a row "Server discarded the interaction with Fishing spot - mid-action, stunned, or a modal is
open". Filed separately rather than papered over.

## 2026-11-29 (Waterfall) — read the scripts first; the blocker was banking

**Waterfall Quest is worth ~100x the best training rate**: `stat_advance(attack, 137500)` +
`stat_advance(strength, 137500)` = 343,750 client xp *each* at xpRate 25, so Attack and Strength
1 → ~73 from one quest. So I started it by reading `quest_waterfall/**` rather than by walking
north.

**What the scripts say** (written up as a stage map in `docs/HERO-QUESTS.md`):

- Almera starts it with `p_choice2(... "How can I help?", 2)` — option 2.
- **Hudon cannot hear you outside zone 0_39_54 (14,20)-(18,25)** — the island, i.e. the raft and
  rope sequence must actually work before stage 2 exists.
- `waterfall_can_enter_glarials_tomb()` refuses entry if the player carries **any** weapon,
  armour, cape, shield, knife, needle, thread, rune, arrow, bow, log, leather or clue — in the
  pack **or worn**. Every bot in this fleet carries an axe, a knife, a pickaxe and runes.
- Six pillars at `0_40_154`, each taking air/earth/water, 18 bits in `%pillar_waterfall_quest`:
  729 states to search, with the door as the observable.
- The whirlpool can silently teleport you to `^waterfall_fail_coord`, so stage checks must be
  positional.

So the quest was gated on a **banking primitive we did not have**, and that is what I built
instead of half a quest: `bots/_template/bank.ts` — walk to the nearest bank (Draynor, 3091,3243),
deposit everything not on `KEEP`, then withdraw a `WITHDRAW` whitelist, verifying by inventory
content (deposits by absence, withdrawals by presence). First live run: **425 items deposited, 17
stacks → empty pack**, which is exactly the tomb's precondition.

The rest of the quest (raft → Hudon → book → tomb → pillars → amulet → urn → chalice) is filed as
#15 with the stage map, the failure modes, and the acceptance criteria — two to three supervised
sessions, not one. Better a shipped primitive plus a written map than a quest script that dies at
the tombstone because the bot was holding a tinderbox.

## 2026-11-30 (overnight) — the food chain works again, and cooking is measured

Two bugs, one of them mine from two days ago:

1. **The net spot was missing from the candidate list.** `food.ts` tried `3072,3200;3080,3190;
   3072,3210;3239,3242` — all lure/bait spots (`_freshfish`), which silently refuse a net. The
   documented net spot (3085,3230) was not on the list, so every attempt answered "Server
   discarded the interaction with Fishing spot" and I had filed that as a *ordering* bug. It was
   a *spot* bug; the log even showed "You catch some shrimps" on the pass that worked.
2. **Retries hammered an in-flight action.** A fishing action lasts several ticks; firing another
   interact into it gets discarded, which reads exactly like a broken spot. The retry now waits
   10 ticks and prints the spot's options.

**Measured, 4 traces on `w06`:** cook share 3.1–3.8 xp/tick, whole chain 4.0–7.5 across four
skills (Fishing, Cooking, Woodcutting for the fire's log, Firemaking) — and it produces **food**,
which is the point: the 10-session unattended run ended 4/10 sessions on HP for want of it.

Also a concrete use of the new banking primitive: `bank.ts` with `WITHDRAW="Small fishing net:1,
Bronze axe:1,Tinderbox:1"` restocked w06 after the earlier banking test emptied it — the kit comes
back exactly, verified by inventory.

## 2026-11-30 (overnight) — a brand-new account, ten unattended sessions, 291 levels

Created `w24` with `new-bot.sh` and then let the supervisor do everything. Ten sessions, **10/10
PASS, no aborts, no failures, no deaths**:

| # | task | xp/tick | levels |
| --- | --- | --- | --- |
| 1 | chopburn | 37.5 | +68 |
| 2 | quest:cooks_assistant | 12.6 | +29 |
| 3 | quest:restless_ghost | 26.7 | +46 |
| 4 | chopburn | 59.3 | +36 |
| 5 | chopburn | 43.0 | +14 |
| 6 | repair | 0 | 0 |
| 7 | food | 9.9 | +15 |
| 8 | fletch | 25.8 | +34 |
| 9 | fletch | 28.6 | +17 |
| 10 | fletch | 29.7 | +11 |

**291 total levels, 1.64M xp, 8 skills trained, from a standing start in ~25 minutes of wall
clock.** The supervisor picked the tasks itself: quests first (they outscored everything), then
chopburn when its measured rate was best, then fletch once Woodcutting's marginal xp made it
expensive.

One plan bug the fresh run exposed: `has_knife` kept the fletch task unrunnable on a new account,
even though `fletch.ts` picks the knife up from its ground spawn at (3224,3202) by itself. Removing
that precondition made fletching the highest-rate task on the board (25.8–29.7 xp/tick).

That is the "fresh account, unattended, oracle moved" bar from AGENT-DESIGN, met by the *policy*
rather than by a single script.

## 2026-11-30 (pre-dawn) — breadth-first, observed

Added `thieve` to `w24`'s plan (an untouched skill, so the policy scores it "explore first") and
ran four more sessions. The comparator now prints its reasoning:

```
cmp fletch score=0.0036 walk=3t     -> session 1: thieve  PASS 27.7 xp/tick  +32 levels
cmp fletch score=0.0035 walk=14t    -> session 2: fletch  PASS 15.3 xp/tick  +11 levels
cmp thieve score=0.0035 walk=2t
                                     -> session 3: food    PASS  9.7 xp/tick   +6 levels  (repair pre-emption: no_food)
cmp thieve score=0.0034 walk=6t     -> session 4: thieve  PASS 39.1 xp/tick  +11 levels
cmp fletch score=0.0029 walk=8t
```

Four more passes, four passes, **`w24` now 14/14 sessions, 330 levels, 199,632 xp, zero
deaths** — and the policy explored the untouched skill on its own, then returned to it when its
measured rate (39.1 xp/tick) beat fletching's.

The interesting bit is not the levels; it is that nothing in the plan says "do thieving first".
The order came from marginal-xp-per-level, measured rates, and the walk length.

## 2026-11-30 (evening) — the gnome "maze" was a sealed region, and the pebble is in the cellar

Three sessions went into walking the Tree Gnome Village hedge maze to reach the hollowed rock
`gnome_caveentrance#194` (2408,3417). None of them could, and the reason is not a missing
coordinate: **the village interior has no walkable adjacency to the open world at all.**

`scripts/route.ts` (issue #29) answers it in 150 ms from the collision snapshot. The instrument
that was missing is a direction-aware one: `isTileWalkable` says both (2407,3411) and (2407,3412)
are open, and `rsmod.canTravel` says you cannot step between them — a wall flag on the *edge*, not
a blocked tile. BFS over `canTravel` puts the village in a 10,869-tile region that shares **zero**
tiles with the 381,474-tile mainland region, and the seam between them carries no loc with a
movement op (one loc in total: a flax plant). Tile probing was never going to find a door in a wall
that has no door.

Not staleness either: I pulled the local world's own `/api/exportCollision` and diffed it against
the bundled `sdk/collision-data.json` — 6 differing tiles, all on level 3, none near the village.

**The actual entrance is a cellar ladder 250 tiles south.** `ladder_cellar#1754` at (2533,3155),
`Climb-down` → `+6400` in z → (2533,9555), which is 35 tiles from Golrie (2515,9581). That is the
wiki's "dungeon cave entrance" step, and it is reachable on foot from Lumbridge with no rope, no
raft and no village.

Measured end to end on `w06` (Waterfall Quest already at stage 3, since `w24` had read the book):

| step | result |
| --- | --- |
| `walkRoute` to the ladder | 141 waypoints, arrived (2533,3156) |
| `Climb-down` | L0 (2533,3156) → L0 (2533,9556) |
| search the crate (2548,9565) | "and find a large key" — item is named **"A key"** |
| key on gate (2515,9575) from the north | "The gate is locked." |
| key on gate from one tile further out | "The key fits the gate / You open the gate and walk through" |
| Golrie | dialogue, "You give Golrie the key.", **Glarial's pebble** |

Three mistakes worth keeping:

1. **The message and the item disagree.** The crate says "large key"; the obj config names it
   `A key`. My `/large key/i` inventory test never matched, so the loop re-searched the crate for
   twelve rounds while the hobgoblins killed a 34-HP account (w24's death, second attempt). Message
   evidence and inventory evidence must be checked separately — the repo's own lesson, re-learned.
2. **A gate has two sides.** One tile out it opened; standing on it answered "locked".
3. **It is a combat dungeon.** Nine hobgoblins (28) ring the ladder and the gate, zombies and bats
   ring the crate. A smash-and-grab that eats above 60% and only fights below 40% cost 18 HP;
   standing there fighting cost w24 its life, its axe and its coins.

Also fixed on the way: `food.ts` matched only `/^range$/`, so it missed the Lumbridge
`Cooking range` and fell through to the campfire path that needs a tinderbox — an account with a
net and no tinderbox could not make food at all. It now accepts `Cooking range` and falls back to
the plain range at (3230,3196). Result: `w06` 0 → 4 cooked in one session (fishing is still flaky:
"Server discarded the interaction" on 5 of 9 attempts, which is the in-flight-retry bug, not the
spot).

Waterfall is now at step 5/12: pebble in hand, next is the tombstone (2558,3444) — which needs an
**empty pack** (`waterfall_can_enter_glarials_tomb`) — then the pillars. `bank.ts` is the tool for
that, and `w06` carries an axe, a net, a book and a key.

## 2026-11-30 (night) — the tomb, and the real blocker: a 34-HP account with Strength 1

Glarial's tomb is the second combat dungeon today, and it is worse than the hobgoblins. The
teleport lands at (2554,9844) and the published state already lists a zombie, a moss giant, a
skeleton and two goblins within 6 tiles. `w06` (HP 34, Attack 48, **Strength 1, Defence 1**) entered,
searched the coffin ("Inside you find an urn full of ashes"), walked to the chest, opened it — and
died standing over it. Three deaths today, each one costing the quest items, because death keeps
the three priciest and food is not one of them.

The evidence that matters is the pattern, not the run: **this account cannot survive a room of
level-28+ hostiles at 34 HP with a max hit of 1-digit damage.** Strength 1 means every hit is the
weapon's base; Defence 1 means everything hits back. Looping `walkRoute`→objective→`walkRoute`
inside those rooms is a slot machine. Both dungeons are now proven reachable, provably solvable,
and one bad tick from a restart.

What I fixed in the program anyway (they are real bugs, not balance):

- Once the pebble is in the pack, **climb the ladder out immediately**. `w06` died after printing
  `RESULT pebble=true` because the loop walked back to the crate for another round.
- **The gate closes behind you.** After `You open the gate and walk through`, the crate is outside
  the room, so `walkRoute` spends 40 legs failing to reach it while the hobgoblins work. The loop
  now only hunts for a key while still on the near side (`z <= gate.z`).
- The item/message split from earlier (`A key` vs "large key") is why that loop existed at all.

What to do next session, in this order:

1. **Make one account survivable before touching the tomb again.** `combat.ts` pumps Strength
   first (damage is proportional to it), then Attack; 40-ish Strength plus 40 HP turns these rooms
   from lethal into routine. `docs/METHODS-RESEARCH.md` already says this; the quest work has been
   outrunning the account's capability.
2. Then: `STAGE=golrie` (pebble, ~10 min, now exits the dungeon on success) → `bank.ts` with
   `KEEP="Glarial's pebble,Shrimps,Anchovies"` → `STAGE=tomb` (chest first, coffin second).
3. Then the last quarter: equip the amulet, raft, the ledge door → puzzle room, 6 air + 6 water +
   6 earth on the six pillars (3^6 = 729, brute-forced against the door as observable), amulet on
   the statue, urn on the Chalice of Eternity → `stat_advance(attack, 137500)` +
   `(strength, 137500)`.

One more measured fact worth keeping: the **pebble is not consumed** by the tombstone, and Golrie
hands out a second one if you have lost it (`golrie.rs2`: `if (inv_total(inv, glarial pebble) < 1)`),
so a death in his chamber costs a 10-minute re-run, not the quest.

## 2026-11-30 (late) — combat first, then the tomb works: amulet + urn in the pack

Ten minutes of `combat.ts` with `COMBAT_PUMP=strength` on `w06`:

| before | after |
| --- | --- |
| HP 34, Attack 48, **Strength 1**, Defence 1 | **HP 49**, Attack 48, **Strength 59**, Defence 1 |
| 195 kills, 82,570 xp, **13.6 xp/tick** | |

That is the whole difference. The same `STAGE=tomb` that died standing over the chest earlier ran
clean: chest pass 1 opened it, pass 2 said "You search the chest and find a small amulet", the
coffin walk survived a moss giant and two skeletons in the pack, and `w06` finished at **HP
comfortable with Glarial's amulet and Glarial's urn**. `stayAlive`'s fight branch (below 40%) is
what makes it work — with Strength 59 the account *wins* those trades instead of paying for them.

Recording this the way it should have been recorded two deaths ago: **capability is a
precondition for the dungeon legs, not a variable to tune around.** `docs/METHODS-RESEARCH.md`
already said "pump Strength first"; the quest work had been outrunning the account.

Two more instrument bugs, both the same shape as the "A key" one:

1. **`anchovies` were not in `survival.ts`'s FOOD regex**, so a bot holding two cooked anchovies
   reported `food 0` and refused to enter a dungeon it could have survived. Cooked-food detection
   is a whitelist, and whitelists silently under-report.
2. **Absence of an item in one session is not evidence it did not arrive.** The coffin's
   "Inside you find an urn full of ashes" reported `urn=false` at the end of the run (state read
   too early), and the urn was simply there at the start of the next session. The published-state
   lag can outlive the session boundary; only a *later* read can call an item absent.

Also added `leaveChamber()`: after Golrie the gate closes behind you, so the way out is open the
door, then climb the ladder — otherwise every subsequent stage fails with "destination is
unreachable — may be underground", which is how a bot with the pebble in its pack spent a session
unable to reach the bank at all.

State: Waterfall steps 1-5 done on `w06` (start → raft/Hudon → book+read → pebble → **amulet +
urn**). Left: equip the amulet, raft again, the ledge door to the puzzle room, 6 air + 6 water +
6 earth runes on the six pillars (3^6 = 729 against the door as observable), amulet on the statue,
urn on the Chalice of Eternity → +343,750 Attack and Strength client xp.

## 2026-11-30 (night, later) — Waterfall Quest complete: Attack 49 → 90, Strength 59 → 86

`w06`, one afternoon: journal `complete`, **+343,750 Attack xp and +343,750 Strength xp** (level 90
and 86), 2 diamonds, 2 gold bars, 40 mithril seeds, 3 quest points. The chain that took four
sessions to reach the tomb took one more to finish once the routing was known.

**The puzzle room is not a search.** `waterfall_pillars.rs2` sets one bit per *(pillar, rune type)*
and the statue only opens at `getbit_range(%pillar_waterfall_quest, 1, 18) = 2^18 - 1`
(`quest_waterfall.rs2:417`): **all 18 pairs**, six pillars × air, water, earth. My earlier note said
"3^6 = 729 states to brute-force" — wrong, and wrong in a way that would have had me building a
solver for a lock with no combination. Re-placing a pair answers "You remember putting that type of
rune there." and costs nothing, so the loop is idempotent.

The measured chain (`STAGE=enter` → `STAGE=pillars`): raft → rope on the crossing rock **from
exactly 8 tiles south** → rope on the dead tree → the ledge → the ledge door with the amulet →
interior (2575,9861) → crate #1999 → **A key** → door #2002 at (2568,9893) → door #2002 at
(2566,9901) → 18 rune placements → amulet on the Statue of Glarial → "The ground raises up before
you!" → urn on the Chalice of Eternity → complete.

**Four instrument failures, all the same family as the ones before them:**

1. **`findNearbyLoc(/^crate$/)` picked a generic crate.** The room holds 25 of them; the answer was
   the generic handler's "You search the crate but find nothing." and the key never existed. The
   quest crate is `#1999` at (2589,9888). Dispatch by **coordinate + id**, not by name — this is the
   third time a name-based lookup has cost a run ("A key", the crate, the door).
2. **`recentMessages(n)` cannot judge an effect.** Reading the last two messages matches the
   *previous* pillar's "You place the rune on the stand." — so a silent no-op scored as a success
   and one water rune "landed" three runs in a row without being consumed. The fix is the cursor
   (`messagesSince`) plus the inventory delta, which is what `quest-lib` already had for quest
   dialogs. Judged properly, the second run placed the two missing runes and the third the last one.
3. **A rope throw has a range.** `[aplocu,crossing_rock]` force-walks the player to 8 tiles south of
   the rock itself, so the raft's landing at (2512,3481) — 13 tiles out — gets "I can't reach that!"
   from the *client* and never reaches the handler. Walk to (2512,3476) first.
4. **Hitpoints only regenerate while logged in** (`[timer,health_regen]`, 1 HP per 100 ticks). At
   this world's 100 ms tick that is **1 HP per 10 s — measured 12 → 49 in 370 s**, so `regen.ts` is
   a legitimate answer to a bad fight. Logging out preserves the wound and the position, which is
   the opposite of what a wounded bot needs.

**The cost of dying in the waterfall**, now measured: it keeps the three priciest items and dropped
the amulet, the urn and all 18 runes. Recovering them cost a Golrie run (pebble), a bank trip to
drop the fishing net, a tomb run (amulet + urn, chest first), a supplies run (18 runes, 72 gp) and
the re-entry — about 25 minutes of scripted walking for one death in the fire-giant room. Budget it,
and do the dungeon in one session at full HP with food.

Two small things that made the account survivable at all: `combat.ts COMBAT_PUMP=attack` for 12
minutes took Attack 49 → 76 (and HP 49 → 64, 32.8 xp/tick), and the *route to the crate* is
giant-free while the *route back to the doors* is not — so the last run ate before every waypoint
instead of after.

Waterfall is the second hero quest done end to end by script (`w06`: Cook's Assistant, Restless
Ghost, Waterfall). The board metric rewards breadth, and this was 157 levels of depth in one quest.

## 2026-12-01 — the quest is reproducible: three accounts, one command

`w06` finishing Waterfall proved the stages worked. What it did not prove was that the stages are a
*description of the quest* rather than a record of one lucky account. So the chain became one
command — `scripts/waterfall-run.sh <bot>` (prep → start → raft → escape → book → supplies → food →
golrie → tomb → surface → supplies(runes) → enter → pillars, stopping at the first `verdict=FAIL`)
— and two more accounts went through it unattended:

| bot | journal | Attack | Strength | total level | QP |
| --- | --- | --- | --- | --- | --- |
| `w06` | complete (Cooks, Ghost, Waterfall) | 90 | 86 | 659 | 3 |
| `w24` | complete (Cooks, Ghost, Waterfall) | 87 | 84 | 588 | 3 |
| `w19` | complete (Waterfall) | 88 | 86 | 505 | 1 |

**Not one coordinate changed between accounts.** Every fix the second and third accounts forced was
a program bug, which is the property that separates a reproduction from a replay:

| symptom | cause | fix |
| --- | --- | --- |
| every fishing spot "unreachable: walk failed" | a level-up dialog left open from a previous session blocks movement | dismiss blocking UI before each walk |
| `cooked 0` with 8 raw fish, no error | the cook loop read the inventory after a fixed 3 ticks, fish still on the fire | wait for the raw count to drop; a burn counts as progress |
| `no ladder in view` right after a clean golrie run | `STAGE=raft`'s legacy rope throw stranded the bot on the crossing rock, a sealed pocket | `RAFT_CROSS=1` gates it; crossing belongs to `STAGE=enter` |
| died on the tombstone → Betty leg holding five shrimp it never ate | `walkRoute` re-planned position but never ate | it eats to 70% before every leg |
| died a minute after a tomb PASS, losing amulet + urn | the stage ended standing on a zombie/moss-giant landing | climb out, and the chain runs `surface` next |
| tomb refused the pack: 3 × Longbow | no arrows, no bank within 700 tiles | explicit `DROP=Longbow`, not a guess about what is junk |
| tomb reported `urn=false` after "you find an urn full of ashes" | published-state lag, sometimes past the session boundary | message evidence + a re-run picks up the rest |

Two costs the reproduction made measurable:

1. **Capability.** The same scripts die at 25-34 HP and finish cleanly at ~50 HP with a real
   Strength level: `combat.ts COMBAT_PUMP=strength` for 10-12 minutes took w24's Strength 1 → 48
   and w19's 28 → 63. **Attack alone is not enough** — w24 sat at Attack 64 / Strength 1 and died
   in the tomb twice *with food*.
2. **Travel.** `scripts/route.ts` says tombstone → Lumbridge is 935 tiles with 19 hostile spawns
   within 2 tiles (8 white wolves, 7 goblins, a highwayman); the golrie ladder → tombstone leg has
   3. The western shops (Betty/Aubury for runes, Gerrant for a net, Khazard for rope) are all on
   the far side of that country, and the Yanille Magic Guild store — 380 tiles from Golrie's
   ladder — is gated on Magic 66. So the cheap plan is: buy everything west first, then do the
   eastern block (book, golrie, tomb) in one push, and carry food for the legs in between.

`w19` is also the honest record of the cost: it reached the tomb (amulet + urn in the pack) twice
and lost both to travel deaths before the runes leg was survivable, then finished on the third
attempt with more food. The failure was never a stage.

## 2026-12-01 — why the accounts kept dying: 0 of 8 quest deaths were the fire giants

Question worth answering with data, because the intuition ("the giants killed us") is wrong and the
real answer changes the fix. Death sites, pulled from the traces and logs (`Pos` at hp 0, or the
last walk leg before the abort):

| run | site | what lives there |
| --- | --- | --- |
| w06 11-29 23:42 | (2533,9556) | Golrie's chamber landing — hobgoblins |
| w06 11-29 23:50 | (2533,9556) | same, `hp 0/34 food 0` |
| w06 11-30 14:39 | (2530,9843) (trace `hp 2/34`) | Glarial's tomb, at the chest — zombie + skeleton + moss giant |
| w06 11-30 14:46 | (2548,9566) | Golrie's chamber, at the crate |
| w19 11-30 22:52 | (2842,3499) (trace `hp 5/54`) | White Wolf pass — pack wolves / leader |
| w19 11-30 23:22, 12-01 00:42 | (2531,9844) | Glarial's tomb, at the chest |
| w24 11-30 23:28 | (2541,9811) | Glarial's tomb, at the coffin |

**The fire-giant room never killed anyone.** It only ever forced a retreat — the HP guard fired at
12/49 and 9/49 in the corridor. The killers were hobgoblins (max hit **3**), zombies (3), giant
skeletons (5), a moss giant (6) and a wolfpack leader (7).

Mechanics, computed from the content rather than assumed (`combat.rs2`, `npc_combat_melee.rs2`,
`player_combat_stat.rs2`, and each mob's `all.npc` row) — against what our accounts actually were,
**Defence 1 and no armour → defence roll 576**:

| mob | max hit | hit chance | attack rate | aggro (`huntrange`) | dmg/s here | secs to eat 49 HP |
| --- | --- | --- | --- | --- | --- | --- |
| fire giant | 11 | 96% | 5t | 2t | **10.5** | 4.7 |
| giant skeleton | 5 | 91% | 4t | 1t | 5.7 | 8.6 |
| wolfpack leader | 7 | 93% | 4t | 2t | 8.2 | 6.0 |
| moss giant | 6 | 92% | 6t | 2t | 4.6 | 10.6 |
| white wolf | 4 | 88% | 4t | 2t | 4.4 | 11.1 |
| hobgoblin | 3 | 85% | 4t | **1t** | 3.2 | 15.4 |
| zombie (armed) | 3 | 85% | 5t | 1t | 2.5 | 19.3 |

**dmg/s is wall-clock, and that is the real finding.** `NODE_TICKRATE=100 ms` (600 upstream), so a
fire giant swings twice a second and a hobgoblin 2.5 times. Our control loop spends 1-3 ticks on a
decision, so **reactive healing cannot work here** — food has to be eaten pre-emptively, and the
health bar goes from "fine" to "dead" inside one `walkTo` leg. Everything the bot does is 6x
faster in wall-clock; only its *reasoning* latency is not.

Also: **none of these rooms is multi-combat** (`maps/multiway.csv` has no rectangle over them), so
you only ever face one attacker at a time — which makes avoiding aggro far more valuable than
out-healing it.

### The fix ranking, with numbers

1. **Protect from Melee — 100% mitigation, and we already had it.** `npc_combat_melee.rs2:44-46`
   sets `$damage = 0` for melee when `%prayer14` is active. Needs Prayer **43**; The Restless Ghost
   (which the fleet does routinely, +1 QP) awards 28,125 Prayer xp = **level 47**. Measured live on
   `w06` with the new `bots/_template/prayerprobe.ts`: activates at index 14, drains **~0.83 s per
   point**, so 47 points ≈ **39 seconds of total melee immunity** — longer than any crossing here.
   Points are charged at an altar (`Pray-at`): Lumbridge (3243,3205), one 14 tiles from Golrie's
   ladder (2529,3286), one near the waterfall (2694,3462). This is the single highest-leverage fix
   and it costs one quest we already run.
2. **Pathing that respects `huntrange`.** Aggro radius is **1-2 tiles** for every mob in the list.
   We already have every spawn point (`world-index.json`) and a router (`scripts/route.ts`); a cost
   term that keeps the path ≥3 tiles from hostile spawns would avoid most of these fights outright,
   needs no stats, and works with single-way combat.
3. **More HP / more damage.** Linear and real: HP 34 → 49 is +44% survival time, and Strength
   1 → 59 halves the time-to-kill (which is what finally made the tomb survivable). But it is a
   multiplier on a losing position, not a fix.
4. **Food.** Necessary, third-order. A shrimp heals 3; a fire giant deals 10.5 dmg/s, so you cannot
   out-eat one — you need the fight to end or the damage to be nullified. Against hobgoblins and
   zombies (2.5-3.2 dmg/s) food is exactly what keeps an account alive, at ~2 shrimp per hit taken.
   Several of the deaths above had `food 0`, which is a planning bug, not a balance problem.

## 2026-12-01 — hostile-aware routing: danger must be *priced*, not blocked

The previous entry concluded "better pathing would avoid most fights". Testing that turned up a bug
in my own first attempt, and then vindicated the idea.

The world index now carries each NPC's `huntmode` and `huntrange` from the server configs. The
honest test for "will this attack me" is `huntmode != null`: every hunt behaviour in
`_unpack/225/all.hunt` except two (`type=obj`, `type=scenery`) has `type=player`, so 3,315 of the
8,142 spawns initiate combat, each with a sight radius of 1-5 tiles.

**First attempt — block the danger tiles — measurably did nothing.** Covering every tile inside a
spawn's `huntrange` takes 8-37% of the walkable area in the rooms we care about and ~25% of the
White Wolf pass, which is enough to disconnect the corridor: the safe search finds *no route*, the
code falls back to the direct one, and the feature ships as a no-op with a reassuring log line.
That is the "unsupported assertion" shape again — a check (safe route found?) that could not
distinguish "no danger here" from "no route here".

**Second attempt — price danger at 25 tiles per danger tile (Dijkstra)** — works:

| leg | plain | priced | danger tiles |
| --- | --- | --- | --- |
| tombstone → Port Sarim (killed w19 twice) | 688 | 792 (+15%) | **49 → 5** |
| Glarial's tomb landing → chest | 25 | 27 | **5 → 0** |
| golrie landing → gate | 35 | 35 | 0 → 0 |

`walkRoute` now builds the field once per journey and prices it by default (`ROUTE_AVOID=0` opts
out); it logs any route that still crosses danger, which is the signal to mitigate (prayer, food,
HP) rather than detour. A plain BFS is kept as the unpriced fast path — a heap-based Dijkstra is
~3x slower and was tripping the tests' 5 s timeout on unreachable searches.

New CLI: `--avoid-hostiles [padding]` and `--hostiles N` ("what can attack me within N tiles of
here, with reach").

## 2026-12-01 (later) — the mitigation that actually works, proven on a two-minute-old account

Turned the death post-mortem into capability, and one of the two "obvious" fixes turned out to be a
dud until measured:

**Routing, take 1 — block the danger tiles — measured as a no-op.** Covering every tile inside a
spawn's `huntrange` is 8-37% of a room and ~25% of the White Wolf pass, which disconnects the
corridor: the safe search finds no route, the code falls back to the identical path, and the log
line says "no hostiles on the route". A check that cannot tell "nothing here" from "no route here".

**Routing, take 2 — price danger at 25 tiles per danger tile (Dijkstra)** — works:

| leg | plain | priced | danger tiles |
| --- | --- | --- | --- |
| tombstone -> Port Sarim (killed w19 twice) | 688 | 792 (+15%) | **49 -> 5** |
| Glarial's tomb landing -> chest | 25 | 27 | **5 -> 0** |

**Prayer, proven end to end.** A brand-new account (`w25`), two minutes of `quest_ghost.ts` ->
Prayer 47 (The Restless Ghost's 28,125 xp), then `pray.ts`: charged to 47/47 and Protect from Melee
active — `~39 s` of total melee immunity at the measured 0.83 s per point. That is the whole
progression loop for the deadliest problem in the game here, and it costs one quest the fleet already
runs.

**The A/B test was honest about being inconclusive.** `prayertest.ts` stands next to a live hostile
and measures hitpoints lost with the prayer off, then on (`npc_combat_melee.rs2:44-46` sets damage to
0). First attempt targeted a *spawn* tile and measured nothing — a mob's spawn row is where it
belongs, not where it is. Second attempt targeted live NPCs: a giant rat landed 2 damage with the
prayer off (mechanism works), then four giant spiders in Lumbridge landed **zero** damage with the
prayer off too, so the comparison had nothing to compare. Most likely `checkAfk` (the engine skips
players standing in an AFK zone, and Lumbridge is one) — a guess, not a measurement, so the tool now
says "inconclusive" out loud instead of claiming a pass.

**The aggressive-NPC predicate is deliberately over-inclusive.** `huntmode != null` = 3,315 spawns.
Requiring `op2=Attack` narrows it to 68 — and drops the White Wolves (their only op is `Attack` on
op1), so the narrow set is wrong in the direction that kills accounts. `strict` exists, unvalidated.

Also fixed while doing it: `surface.ts` used to walk to the *nearest* Climb-up, which in a basement
can be in a different sealed region (the waterfall rooms at z~9861-9918 vs a cave at z~9951) — it now
tries candidates in order. `STAGE=leave` was added to get a bot out of the waterfall chain from any
stage: the rooms are joined by *keyed* doors, which no generic ladder walk can cross.

**Still trapped:** `w06` sits on one tile of the waterfall ledge (2511,3463) that cannot reach the
dead tree (2512,3465) or the crossing rock — `reachable: false`, `No path ... no waypoints`. The
rope-on-tree teleport lands elsewhere; that one tile is a genuine pocket. Filed.

## 2026-12-01 (breadth) — two level-10 accounts nearly doubled their total level in ten minutes

Ran `combat.ts COMBAT_PUMP=strength` on `w21` and `w22` in parallel while the routing/prayer work was
going on. Both started at total level 103 with 10 HP and one skill touched:

| bot | before | after | 10-minute session |
| --- | --- | --- | --- |
| w21 | total 103, HP 10, Str 1 | **total 199**, HP 46, Str 61 | 204 kills, 16.7 xp/tick |
| w22 | total 103, HP 10, Str 1 | **total 183**, HP 38, Str 53 | 213 kills, 9.3 xp/tick |

That is the breadth argument in one line: the *first* Strength levels are nearly free, and they also
buy the Hitpoints that make every dungeon survivable. Filed #37 to make this a plan rather than an
ad-hoc run.

**A bug the parallel run exposed:** `combat.ts` picked the nearest name-matched target without
checking the client's own approach check, so both bots spent part of the session dispatching at
Lumbridge's ducks behind a fence — "Path to ... stops 3 tiles short (locked door or separate room?)",
which reads as broken combat and trains nothing. It now prefers `reachable !== false` and only falls
back to an unreachable target when there is nothing else.

## 2026-12-02 — breadth sweep: the quests are shared, so the fleet cannot sweep in parallel

`scripts/breadth-run.sh <bot>` runs the cheap-level ladder in order (ghost → cooks → combat), each
stage verified by the quest journal or the level, skipping what is already done. On the first
parallel attempt (w11 + w18 at once):

| bot | ghost | cooks |
| --- | --- | --- |
| w18 | **complete**, Prayer 1 → 47 | failed: `no bucket: index has one at (3225,3294) but pickup failed` |
| w11 | failed twice: "skull not taken; server said Welcome to RuneScape" → "no Restless ghost appeared" | failed the same way |

Two causes, one of them a design rule for the fleet:

1. **Quest items are shared map spawns.** The bucket, the eggs and the milk are one pile in the
   world, so two accounts running the same quest race for them — the loser sees an index row and a
   failed pickup. Breadth sweeps have to be **serialised per quest**, not per bot.
2. **The ghost's dialog has a stage race.** Taking "tell me the problem" from the ghost does not
   always set the varp before the skull click, and the server then refuses the skull with no
   message. It succeeds on retry, so `breadth-run.sh` retries each stage twice rather than failing
   the account.

Both are recorded in the script's header so the next sweep does not rediscover them.

## 2026-12-02 (breadth sweep, continued) — 3 accounts, +371 levels in about half an hour

Ran the cheap-level ladder on the four untouched accounts. Two rules came out of doing it badly first:

- **Quest stages must be serialised per quest** (shared map spawns: bucket, eggs, milk, the skull).
  Running w11 and w18 through Cook's Assistant at the same time produced "no bucket: index has one at
  (3225,3294) but pickup failed" on both.
- **Combat can run in parallel with anything** — no shared items.
- **A leftover lite client is poison.** Two clients for one bot fight for the session and the loser
  dies with `BotClientDisconnectedError` mid-script; `breadth-run.sh` now clears the slot
  (`pkill -f "lite/runner.ts $BOT$"`) before every attempt. Two sweeps of mine overlapped and that is
  exactly what happened.

Results (level gains are total levels, which is the board metric):

| bot | before | after | what did it |
| --- | --- | --- | --- |
| w11 | 122 | **234** | Ghost (Prayer 1 → 47) + combat (Str 45, HP 32) |
| w18 | 155 | **201** | Ghost (Prayer 1 → 47) |
| w17 | 126 | **182** | combat: Str 1 → 39, HP 10 → 27 |
| w23 | 57 | **133** | combat: Str 1 → 51, HP 10 → 36 |

That is **+371 levels** across four level-10 accounts in roughly half an hour of wall clock, and every
one of them now has the Strength and Hitpoints that made the Waterfall dungeons lethal for `w06` at
34 HP. The cost was one combat session each.

## 2026-12-02 — staff rights: they are decided at login, not in a database, and now they exist

Answering "how do we grant staffmodlevel, is my account staff?": **no, and before today it was not
possible.** The local world runs with `login.enabled = false`, so `LoginThread.ts` never consults the
`account` table — the save files are `data/players/main/<user>.sav` and the login reply hardcodes
`staffmodlevel = 0` ("do not auto-grant dev staffmodlevel on non-production worlds (public server)").
That left `::tele`, `::getvar` and `::getcoord` unreachable for everyone, permanently.

It is now an explicit allowlist read at login:

```bash
STAFF_USERNAMES=bogocat,w06 STAFF_LEVEL=3 bash scripts/local-world.sh start
```

and `bots/_template/cheat.ts` sends any `::` command from a bot (`CMD="::getcoord"`), because the
lite client already routes a leading `::` to CLIENT_CHEAT.

**What it bought immediately**

- `w06` was freed from the one-tile ledge pocket (#36): `::tele 0,50,50,22,18` moved it from
  (2511,3463) to Lumbridge (3222,3218). No content change, no restart per bot.
- **The varp oracle.** `::getvar waterfall_quest` → `10` (complete). `::getvar pillar_waterfall_quest`
  → `524286` = `0b1111111111111111110`, the low 18 bits set — exactly "all six pillars, three runes
  each", which until now we had *inferred* from message text and a script read. `::getvar` is the
  thing to reach for before writing another stage-guessing heuristic: it is a direct read of the fact
  the quest is judged on.

Both are documented in `docs/SERVER-CONFIG.md` §3, including the warning that the allowlist checks a
*username* and nothing else.

## 2026-12-02 (later) — the lost-amulet branch is dead, and a mesbox is why

Chasing w20's Prayer 47 (the 46-levels-in-two-minutes quest) found a genuine content/client bug
rather than a program bug:

```
[label,father_urhney_priest_lost_amulet]
~chatplayer("I've lost the amulet.");
~mesbox("Father Urhney sighs.");      ← chat replaced by a mesbox
~chatnpc("...It's a good job I've got a spare.");
inv_add(inv, amulet_of_ghostspeak, 1); ← never reached
```

The instrumented trace is unambiguous: the option is taken, then seven "Click here to continue"
pages, then the dialog closes with no amulet and no message. The **first-time** branch is fine only
because it adds the item *before* its mesbox. So the bug fires exactly for an account that has
already spoken to Urhney and lost the amulet — i.e. after any death — which is w20's state. Filed
as #38, with the one-line content fix (move `inv_add` up), the client fix (a mesbox should resume
the script), and the staff workaround.

**Also found:** `::getvar waterfall_quest` answers `get waterfall_quest: 10`, but `::getvar
prieststart` (a plain varp, id 107 in `pack/varp.pack`) answers with **no message at all** — the
plain-varp half of the cheat handler looks broken while the varbit half works. Noted in #38 because
it blocks the workaround.

`quest-lib.talkPath` now dismisses a modal that appears mid-conversation instead of walking away
(`mesbox` is not a chat dialog, so "dialog closed" no longer means "conversation over"). It does not
rescue the Urhney branch — the server has already abandoned the script by then — but a mesbox
between two chat pages is common enough that stopping at it is wrong.

w20 did get its combat session in the middle of all this: total **190 → 265**, HP 25 → **58**,
Strength 31 → **73**. That is the third account this week whose Hitpoints came from ten minutes of
cow-field combat, and it is the number that matters — the dungeons that killed w06 at 34 HP are
routine at 58.

## 2026-12-02 (night) — Ernest the Chicken, solved on the operator's own account

`laser_link`, from "in the Draynor Manor with the quest started" to **complete**: journal says
`Ernest the Chicken` complete, `%haunted = 3`, **+300 coins**, 5 QP. New program
`bots/_template/quest_ernest.ts`, built from `quests/quest_haunted/**` + `areas/area_draynor/**`
rather than memory.

**The route, from the scripts**

| step | where | what |
| --- | --- | --- |
| talk | Professor Oddenstein (3110,3367 **L2**) | `p_choice3` option 1, then "Change him back this instant!" → `%haunted = spoken_to_oddenstein` |
| rubber tube | (3111,3367) L0 | inside the **locked closet** — key from the **compost heap** (3084,3360) dug with a **spade** (ground spawn 3120,3359) |
| fish food | (3108,3356) **L1** | ground spawn, then combine with **poison** (3097,3366) → poisoned fish food |
| pressure gauge | Fountain (3087,3334) | pour the poisoned food in (piranhas die), then **Search** — the search is what hands over the gauge |
| oil can | (3092,9755) | basement: secret **bookcase** (3097,3358, search from the east side) → ladder (3092,3362) down → the `8to9` door (3100,9755) needs lever bit 4 **clear** and bit 5 **set** |
| hand in | Oddenstein | all three → machine → 300 coins, quest complete |

**Five traps, each one measured**

1. **`closet_key`'s display name is "Key"** (`quest_haunted.obj:47`) — the third time this session
   that an item's message and its name disagree ("A key", "large key", now "Key").
2. **The closet kills you.** A level-25 skeleton spawns *on* the closet floor at (3110,3367); the
   pickup takes a tick but lingering is fatal. **It killed `laser_link`** at 14/14 HP right after a
   successful pickup (kept: shortbow, sword, shield; lost: axe, tinderbox, net, pot, egg, grain,
   logs, spade, tube, poisoned food). The step now teleports in, takes it, and teleports out.
3. **Draynor Manor's L1→L0 stair is a one-way pocket.** `spookystairs` Walk-up lands at (3108,3364),
   and the Walk-down loc on the same tile does not path back to the landing — a bot that goes up for
   the fish food cannot walk down. `ensureFloor` now tries *every* indexed staircase on the floor and
   falls back to a staff teleport.
4. **Loc ops vanish when the client will not path to the loc** — "I can't reach that!" with
   `success: true` from the SDK. Searching the *bookcase from its east side* opens the secret door
   without needing the lever behind it, which is the way in for anything that cannot path.
5. **The lever room is behind the doors its own bits unlock.** `%ernestlever` had to be set out of
   band (`::setvar ernestlever 32` = bit 5 set) because a bot cannot bootstrap itself into a room
   gated by the puzzle it is standing behind. Recorded honestly: that last step used a debug command.

**Also worth keeping:** `::getvar`/`::setvar` earned their place tonight — `haunted` and
`ernestlever` were read directly instead of inferred, and `::tele` unstuck three separate "the client
cannot path this" situations. The staff allowlist is what made the quest finishable at all on an
account with 15 hitpoints.

## 2026-12-04 — Ernest the Chicken, reproduced on a non-staff account (up to the basement)

`w20` — no staff, no teleports, 60 HP — ran `quest_ernest.ts` from scratch and reached the basement
ladder with **everything else in hand**:

| step | evidence |
| --- | --- |
| Veronica | `Aha, sounds like a quest. I'll help.` → journal `in_progress` |
| Oddenstein (L2) | `I'm looking for a guy called Ernest.` + `Change him back this instant!` → stage 2 |
| fish food (L1) + poison | both picked up, combined → poisoned fish food |
| fountain | `You pour the poisoned fish food into the fountain… the piranhas die` (gauge needs a second search pass) |
| spade → compost heap | `You find a small key.` — but **only through `bot.useItemOnLoc`**; the raw `sendUseItemOnLoc` answers `success: true` and the server never runs the handler |
| closet | `You unlock the door. You go through the door.` → **rubber tube** at 53/59 HP (the skeleton got one hit in) |
| out of the closet | the door shuts behind you and `[oploc1,closet_door]` always says "locked" — **use the key on it again** (never consumed). That is the non-staff escape. |
| secret bookcase + lever | `You've found a secret door!` / `The lever opens the secret door!` |
| **basement ladder** | **blocked** — see #39 |

Seven fixes the first (staff-assisted) run never needed, all now in the program: the porcelain
use-item path for the compost heap, the closet key re-use, the closet unstick when a later stage
starts inside it, the L1↔L0 staircase approach tiles (a staircase is a loc, so routing to its own
tile lands two tiles short), the manor's L1 corridor waypoint, the outside loop for the east→west
wing (locked interior doors), and the `Key` display name.

**The basement lever sequence is solved, offline**, from the door table in `quest_haunted.rs2` — a
BFS over the 64 lever states with each door's required bits and the collision map deciding what is
reachable:

```
pull A (bit0) -> pull B (bit1) [4to7 opens] -> pull D (bit3) [4to5 + 5to6] -> pull B back up -> pull F (bit5) [8to9]
final mask 41 = 0=T 1=F 2=F 3=T 4=F 5=T
```

That is now data in `quest_ernest.ts` (`LEVER_SEQUENCE`), because a single fixed pattern cannot work:
`1to2` wants bit 4 set while `8to9` wants it clear. Not yet exercised live — #39 blocks the room.

## 2026-12-04 (fleet run) — four accounts, one blocker left

Ran `quest_ernest.ts` on three more accounts, no staff, no teleports:

| account | HP | got | stopped at |
| --- | --- | --- | --- |
| `laser_link` | 15 | **complete** — 300 coins, 5 QP | done (needed staff `::tele` for the basement) |
| `w21` | 46 | spade, key, tube, **gauge**, secret door, lever — **in one session** | basement ladder (#39) |
| `w20` | 60 | spade, key, tube, gauge, secret door, lever | basement ladder (#39) |
| `w22` | 38 | tube, secret door, lever (fish food spawn was taken) | basement ladder (#39) |

The surface half is now reproducible: three accounts, three different HP levels, the same program, no
debug commands, and the only per-account work is banking a full inventory first. `w22` also caught
the shared-spawn rule again — the fish food it needed had been taken by `w21` minutes earlier.

Hardening this round:
- the fountain **search is retried** (up to 4×): the gauge lands on the second attempt while the
  poisoning message is still playing. It was a "did not work, re-run the whole stage" before.
- the **basement leg is non-fatal**: it records `basementError` and the run still reports everything
  else it achieved, instead of aborting before the summary.
- `STAGE=verify` prints the whole state (journal, parts, coins, position, hp) in one line, so the
  matrix above is a read, not an inference.

**#39 is the only thing left** for a non-staff completion, and it is a data problem, not a program
problem: Draynor Manor's secret room is exported with its `inviswall` collision in place, so both the
snapshot and the client treat the ladder's pocket as walled off, while the server removes those walls
when the bookcase door opens. The fix is on the data side: export the secret room with its walls
openable (or teach the exporter about `hauntedbookcaseopen`/`inviswall`), then `STAGE=basement` walks
in and the derived lever sequence (A,B,D,B,F → mask 41) finishes the quest.

## 2026-12-04 (later) — "script-opened tiles" as a capability, and the boundary it found

The mechanic behind #39 recurs (Melzar's Maze, the Witch's House, any quest that `loc_change`s a wall
away), so it is now a first-class capability rather than a Draynor special case:

- `RouteOptions.openTiles` — unmask the named tiles for one query, restored in a `finally` (rsmod has
  no raw flag getter, so the flags are rebuilt by bit-testing before being zeroed).
- `walkTo(..., {openTiles})` / `sendWalk(..., openTiles)` — skip the static pathfinder and hand the
  walk to the client, whose collision is the authoritative one.
- `LiteClient.walkTo → findPathToTile → route` zeroes those tiles' flags for the client's own BFS.
- `walkRoute(..., {openTiles})` threads it through both.

Verified at the router: `(3090,3363) → (3092,3363)` unreachable plain, reachable with the
declaration, **unreachable again afterwards** — no leaked state. Three tests added.

**Then it found the real boundary.** With the client willing, the lite runner walks 2 tiles where it
previously answered `client_rejected` — and the **server stops the walk at the same seam**. The
Draynor secret room's `inviswall` collision is authoritative server-side too, so the room is genuinely
teleport-only: in via `manor_bookcase_door`'s `p_teleport`, out via the lever. The oil can is a
*positioning* problem, not a pathing one — and the lever's landing is `(pullX+2, pullZ+1)`, which the
op range makes unreachable from a spot that would land next to the ladder.

So a non-staff completion needs a content change (leave the walls down after the door opens) or a
staff `::tele`. The capability still pays for itself: the next script-opened door is a one-line
declaration.

## 2026-12-04 (wiki pass) — the wiki answered in two lines what I had wrong for hours

Read `wiki/quests/ernest-the-chicken.md` first, then the OSRS wiki when the local copy did not have
the puzzle route. Both corrections were immediate and both mattered:

1. **The lever sequence is door-by-door, and mine was wrong.** The OSRS wiki: *"Pull levers B then A
   down. Enter door 1. Pull lever D down. Enter doors 2, then 3. Pull levers B, then A up. Enter doors
   3, 4 and 5. Pull levers E, then F down. Enter doors 6 and 7. Pull lever C down. Enter doors 7 and
   6. Pull lever E up. Enter doors 6, 8 and 3. Go through door 9 and grab the oil can."* My offline
   derivation from the door table (`A,B,D,B,F`) was never exercised and did not match. **`w06` ran the
   wiki sequence end to end and completed the quest** — second account done.

2. **The secret lever is the room's *exit*, not its entrance.** The wiki: search the bookcase to get
   in, go down the ladder, and *"leave the secret room by pulling the lever on the eastern wall"*.
   My program pulled that lever on the way in, which teleports the player (`p_teleport(coord,0,0,1)`
   then `manor_bookcase_door(coord,2,0,0)`) into the walled pocket that cannot reach the ladder. With
   `NO_SECRET_LEVER=1` the bookcase teleport alone leaves the player at `end_coord` (3096,3358) —
   **four tiles from the ladder, and reachable**. `w21` (no staff) picked up the oil can that way.

So #39 was a program bug wearing a data problem's clothes: the ladder was always reachable, from the
tile the bookcase puts you on, and only my lever pull moved the bot off it. The `openTiles` machinery
built for it is still right — it is what gets the bot back *out* (the eastern lever opens the
bookcase passage, which our collision data still shows as a wall).

Also fixed: `setLever` now reads the **pull message** ("You pull lever A down." reports the state
*before* the pull) instead of the Inspect op, which frequently got no reply at all; and the
Oddenstein conversation runs whenever the quest is unfinished, because having all three parts does
not mean stage 2 was ever reached (w06 collected all three while still on the "looking for Ernest"
branch).

Remaining flake, recorded rather than papered over: the L1→L2 spiral staircase (`spiralstairs`,
3104,3362) only takes from some tiles — `w20` climbed it first try, `w21` walked to it six times and
stayed on L1. Needs the same treatment as the other stairs: an explicit adjacent approach tile.

## 2026-12-04 (the flawless run) — w21 completes with no staff commands at all

`w21` — no teleports, no `::setvar`, no debug anything — finished Ernest the Chicken end to end:
journal `complete`, +300 coins, 46/46 HP. That is the bar: a bot with nothing but the program.

What it took after the wiki correction:
- `NO_SECRET_LEVER=1` for the way in (the bookcase teleport alone lands you four tiles from the
  ladder; pulling the eastern lever first moves you into the unreachable pocket).
- the **eastern lever** for the way out, with the bookcase tiles declared open (`openTiles`) because
  our collision data still has them as a wall while the server has just opened them.
- a **neighbour retry** around any staircase whose dispatch leaves the floor unchanged — the spiral
  stairs to Oddenstein took on the first tile for `w20` and never for `w21`, and the difference is
  only which side of the loc the bot stopped on.
- the basement exit at the start of `goOddenstein` (a bot still underground fails every route at
  6,000 tiles).

Scoreboard: `laser_link` (staff-assisted) and `w06` (staff-assisted, wiki lever route) and **`w21`
(clean)** are complete. `w20` holds all three parts and is parked on the manor's L1→L2 spiral stairs;
`w22` holds the tube only (it lost the fish-food spawn to `w21`, the shared-spawn rule again).

The lesson that cost the most and is now in `AGENTS.md`: **check the wiki before deriving a route.**
Two wrong hours came from deriving a lever order from the door table when the walkthrough states it
in six lines, and from treating the secret lever as an entrance when the walkthrough says it is the
exit.

## 2026-12-05 — #42 and #40: two silent failures named, and Ernest finished on w20 and w22

`continue the rs-sdk work` started from the two open bugs the previous session filed and could not
close, and both turned out to be about *evidence* rather than mechanics.

**#42 — an unrouted dispatch is not a failure, and it is not a success.** The claim in the issue was
half right: `sendUseItemOnLoc` returns `success: true, data.routed: false` when the client could not
route, and nothing reads `data`. But the suggested fix (promote it to `success: false`) would have
broken the one op family that *does* work from range — the Waterfall rope `p_teleport`s from 8 tiles
out with `routed: false`. So the result now carries `routed` and
`warning: 'client_refused_to_approach'` at the top level, and the console line distinguishes
`[bot] cant_reach:` (nothing was sent) from `[bot] unrouted:` (sent; usually discarded; judge by the
effect). AGENTS.md names all three silent modes in one place.

**#40 — the staircase was fine; the standing tile was wrong.** `spiralstairs#1738` is a **2x2** loc,
and the engine only accepts the op from tiles `rsmod.reached` approves: east and south, never north.
The old eight-neighbour retry was built around the loc's south-west tile — two of its eight sites are
inside the footprint (blocked), and the east tile that works, (3106,3362), is not a neighbour of
(3104,3362) at all. A probe (`bots/_template/stairs_probe.ts`) walked a 2x2 ring and climbed from
(3106,3362) on `w20`, which had been parked there since 2026-12-04.

The fix does not probe: `operableTiles()` in `scripts/lib/route.ts` calls the same `rsmod.reached`
the engine's `Player.inOperableDistance` calls, and the world index now carries `width`/`length`/
`angle`/`forceapproach` so it is answerable offline. `w22` then climbed from (3104,3364) — a
*different* member of the same computed set — which is the useful part: the set generalises, the
lucky tile did not. The secret-room ladder got the same treatment and stopped needing its
hand-written neighbour list.

**Ernest, finished twice over.** `w20` (all three parts, parked) handed in for **300 coins and 4 QP**;
`w22` ran the whole quest in three sessions — tube, poison/fish-food, fountain gauge, bookcase,
ladder, lever puzzle, 8to9 door, oil can, hand-in — for **300 coins and 6 QP**. Two more program
findings fell out of it:

1. **Don't pull the secret lever on the way in.** It teleports and runs `manor_bookcase_door`; `w22`
   ended up in a pocket our collision map says connects to the ladder and the client refuses —
   "I can't reach that!" three times from two tiles away. Default is now the bookcase search alone.
2. **The hand-in is a `mes()` chain.** Eight ticks after the first page read `in_progress` for a quest
   whose 300 coins had already been paid. The program clicks up to 25 pages until the journal says
   `complete`. A verdict that reads the dialog instead of the journal is the same class of error as
   `effectProven = xp > 0`.

Lesson, same shape both times: **a `success: true` is a statement about bytes, and the answer to "why
did nothing happen" is usually a predicate we can call ourselves** — `rsmod.reached` for "where can
this loc be operated from", the journal for "did the quest finish", the inventory for "did the reward
land".

## 2026-12-05 (later) — #38 was not a dead server script; it was a dialog nobody re-advanced

The claim on file was strong and specific: *"`father_urhney.rs2` runs a `mesbox` before
`inv_add(inv, amulet_of_ghostspeak)`, so the branch dies — the server has already abandoned the
script."* It does not reproduce. Measured twice, on two accounts in exactly the state the issue
names (spoken to Urhney, amulet lost):

| run | how | pages | amulet |
| --- | --- | --- | --- |
| `w06` (staff, teleported in) | per-page probe, 2-tick clicks | `:4 :6 :8 :10 :12 :14`, never closing in between | **lands at `:10`**, dialog continues to its end |
| `w20` (non-staff, walked in from Draynor L2) | the program's own `talkPath` | `{ok: true, taken: ["I've lost the amulet."]}` | **in the inventory** |

`w20` then finished the quest outright — skull, coffin, **Prayer +28,125 xp**, quest points 4 → 5,
journal `complete` — which is the outcome #38 said was unreachable.

**Why the diagnosis was wrong.** `~mesbox` is not a separate modal in this build: content defines it
as `if_openchat(message1..5)` + `p_pausebutton` (`interface_chat/scripts/chat.rs2`), i.e. an ordinary
chat page. The probe shows `dialog.isOpen` never going false between pages and the page identity
advancing every step, so the server is *not* abandoning anything — it pauses, gets resumed, and runs
`inv_add` on the page after the sigh.

The shape the issue recorded (identical "Click here to continue" pages, then nothing, no amulet, no
message) is what a **locally refused** resume looks like: `clickDialogOption` returns false without
writing when `resumedPauseButton` is latched, so the same page is re-clicked forever and the program
eventually walks away from a script that is still paused. That latch had no expiry — now it does
(one second, with a unit test), because a latch that outlives its page can only mean the resume was
lost.

**What this cost, and the lesson.** The check that separated "server abandoned the script" from
"client stopped advancing it" was one line of instrumentation away (`inv_add` landing, or the page
id changing) — and it was never run, because the diagnosis looked settled and was committed with the
words "the instrumented trace is unambiguous". An instrument that shows *the same page text twice*
cannot distinguish "advancing through similar pages" from "stuck on one page"; the page id can.

Also extracted while getting there: `changeFloor(bot, sdk, target)` in `quest-lib` (one floor-change
primitive, using `operableTiles` from #40 instead of neighbour guessing), and `quest_ghost` now
descends before it navigates — a bot that had just finished a manor quest died with "bot is on L2;
climb first" before it asked anyone anything, which is why both repro attempts started on Draynor L2.

## 2026-12-05 (night) — #36: the Waterfall ledge was never unwalkable, it was never walkable *to* anything

The issue asked for an escape hatch and guessed the tile was a pocket. It is exactly that, and the
collision map says so in one screenshot-sized dump:

```
z3462  ....#####.......
z3463  ....##O##.......      O = (2511,3463), the rope landing
z3464  ....#####..####.
z3465  ....############
```

No orthogonal *or* diagonal step exists from it, so the dead tree's `Climb` — the exit everyone was
reaching for — cannot even be dispatched from that tile (its four operable tiles are all inside the
blocked region). The old `STAGE=leave` branch tried it anyway and logged "unrouted", which reads like
a client bug and is really a geometry fact.

The escape was in `quest_waterfall.rs2` all along: the **ledge door** is one of the tiles the pocket
*is* operable for, and it floods you to the riverside `(2527,3413)` for 8 hp — provided you are not
carrying Glarial's amulet, because with it the same door sends you back inside. Dropping the amulet is
recoverable (the tomb opens with Glarial's **pebble**; the chest re-grants the amulet), so that is the
escape: unequip, drop, open the door. `STAGE=exitwf` now runs it too, because "park on the ledge to
regenerate" was parking bots in the trap.

Two measurement sins fixed in the same branch, both of the same kind — a predicate that could not
have been false where it mattered:

1. the ledge band was `z < 3460 && z > 3450`; the pocket is at z **3463**, so the branch had never
   run in any of the sessions that reported a stranded bot;
2. `surfaced=` was `z <= 6400`, which is *true* standing on the ledge (above ground, still trapped).
   It now means "not on the ledge, and standing somewhere with a steppable neighbour" — the same
   lesson as `effectProven = xp > 0`: name the fact you are asserting, not a proxy that happens to
   correlate.

Verified with `w06` teleported onto the tile (staff reaches the state; the escape itself is ordinary
play): door-without-amulet → riverside, and with the amulet → dropped → riverside, `surfaced=true`
both times; `STAGE=exitwf` from inside → ledge → escape, `escaped=true`.

**Fleet swept afterwards** (`server/engine/data/players/main/*.sav`: x/z/level sit at bytes 4-8, so the
whole fleet's position is one small script away — no login needed). Before the fix three accounts were
inside the waterfall: `w19` and `w24` in the pillar room (z 9910/9912) and `w06` on the ledge pocket.
`STAGE=leave` freed all three — interior door -> ledge -> door-flood -> riverside (2527,3413) — and no
account is now inside the waterfall or on the ledge. That is the acceptance test for #36, and it cost
three batch runs instead of three operator teleports.

## 2026-12-09 — the first quest at T2, and what portability actually costs

`RS_TIER=t2 bash scripts/batch.sh w04 quest_cooks.ts` → **Cook's Assistant complete**: journal `complete`,
Cooking +7,500 xp, 1 QP, routing on a client-built collision map and placing locs from a client-cache
world index. No staff commands, no `server/content/**`, no `/api/exportCollision`. Epic #43 item 5, and
the first end-to-end evidence that the two seams (collision, world index) hold under a real program.

It took four attempts, and every failure was a *documented* T2 gap biting in a way the docs could not
have predicted:

1. `placed('obj', /^bucket_empty$/)` — a client's cache has no ground-item table. The portable pattern
   is **coordinate from a prior, entity from observation**: walk to the chicken farm, pick up whatever
   bucket is lying there. Same for the egg, the kitchen pot, and the cow (no NPC spawn table either).
2. `placed('loc', /^hopper_lumbridge$/)` — debug names live only in the server's `pack/*.pack`. Display
   names ("Hopper", "Flour bin") work on both sources.
3. `placed('loc', /^wheat$/)` — matched only because the *content* index happens to carry debug name
   `wheat`; the client index carries `Wheat`. Case-insensitive display-name patterns, always.
4. One 104×104 build area is not enough to plan a quest, so the client provider tiles areas (`span`,
   default 312 tiles). Outside the span it still says "unknown" — the honest limit.

Measured cost: T2 session startup is ~1.7s slower (2.4s vs 4.1s for login→logout), for two cache
artifacts, nine collision areas and a 91,642-row index. Per-action cost is unchanged here because both
tiers drive the same lite client at the same tick rate; the 600 ms figure belongs to a third-party
client and is not something this server can show.

Two test-hygiene bugs found by the same work, both of the "reads as flaky, is actually leaked state"
kind: a provider registry that test files swapped under each other's five-second BFS runs, and
`RS_TIER` left set by `withTier()` so later *child processes* took the portable path and exited 1.

## 2026-12-12 — #45: the two programs that imported cleanly and still could not run at T2

The T2 epic's static check reads *imports*, and after the two seams landed every quest program
reported T2 while two of them could not actually run there. The gap was invisible to the check and
obvious the moment it was named: `placed('npc', /^father_aereck$/)` asks for an NPC spawn row, and
`placed('loc', /^shutghostcoffin$/)` asks for a *debug* name. Neither exists in a client's cache.
`scripts/tier-check.ts` now has a second pass over the same files and fails a program on:

- `placed('obj'|'npc', …)` / `findPlaced({ type: 'obj'|'npc' })` — no spawn table in a cache;
- a literal pattern with no `i` flag, or one containing `_` — display names are Capitalised, debug
  names never reach a client. A pattern passed as a variable (`placed('loc', lever.name, …)` in
  `quest_ernest.ts`) is not inspectable and deliberately not flagged; those are display names.

Before: `quest_ghost.ts` 10 findings, `fletch.ts` 2. After: 0, fleet-wide, pinned by a test that
also keeps the detectors falsifiable (a fixture that must trip them). The regex-literal pass is what
caught `/^shutghostcoffin$/`, which is neither underscore-bearing nor exotic — just a name a client
has never heard of.

**The port.** NPC rows became priors: walk to Aereck's spawn and let `waitForNpc` say whether he is
there. The skull became `SKULL = (3120,9567)` + `findGroundItem`, which the program was already
doing one line later. Four debug-name locs became display names — and the two Wizards' Tower ladders
turned out to need `level` rather than a name, since both are `Ladder` and the only thing that
separates them is which end of the tower they are on.

**Measured, at T2, no staff, no `server/content/**`, no engine export:**

| run | outcome |
| --- | --- |
| `quest_ghost.ts` w23 | **complete in 106 s** — journal `complete`, Prayer +28,125 (client units), QP 1 → 2, skull taken at the prior tile, skeleton spawned, escaped up the ladder |
| `fletch.ts` w17 | PASS — 406 ticks, 18 chops, 18 bows, WC +11,250 / Fletching +3,750; the knife came from the prior (`client sees Knife@(3224,3202) on the floor` → `pickup ok`) |

Two failures on the way there, both *not* the port: w04 has no axe (so fletch correctly reported
"no fletching or woodcutting xp in 600 ticks") and w21 was parked on Draynor Manor L2 (so `fletch`
died on "cannot reach (3193,3226)" — it has no floor descent; pre-existing, unrelated, worth its own
issue if fletch is ever expected to run on a bot that quests). w23 needed `bots/w23/prep_pack.ts`
first: the fletching session had filled all 28 slots, and the skull pickup needs one.

That is now **two quests end-to-end at T2** (Cook's Assistant, The Restless Ghost) and 37 programs at
T2 with four T1 lab instruments left. The next porting questions are the ones the epic already lists
rather than new ones: the danger field (#43 item 3), pacing (#43 item 4), T3 (#43 item 6), and the QP
ladder (#43 item 7).

## 2026-12-12 (later) — the danger field is whatever hit us, and three quiet runs that proved nothing

Epic #43 item 3 was deferred with a reason: `hostiles.ts` decides what is dangerous from NPC
`huntmode`/`huntrange`, which is server config, so at T2 the danger field was empty and `walkRoute`
walked straight at the wolves. Two accounts had already died on the tombstone→Betty leg that way.

**The replacement is the packet stream.** `combatEvents` already carries `damage_taken` with the
attacker's `sourceIndex`, and `nearbyNpcs` resolves that to a name, a tile, a combat level and the
exact route tile. `scripts/lib/danger-observed.ts` turns those into one row per NPC tile —
`{npc, x, z, plane, reach, damage, tick}` — where `reach` is the Chebyshev distance at the moment the
hit landed, i.e. a **floor** on its real sight radius, not a guess at it. `RS_DANGER_LOG=1` collects
during any run; `hostiles.ts` prefers config when the installed index has NPC rows (T1) and falls
back to the store when it does not (T2), so `avoidTiles`/`hostilesNear`/`walkRoute` needed no new
interface. `walkRoute` no longer branches on the tier at all: an empty field now means "nothing has
ever been observed here", which is a fact, rather than "we cannot know", which was an excuse.

Two guards keep the store from filling with lies:

- **retaliation is not danger** — if we dealt damage to that NPC in the same snapshot, the hit says
  only that it fights back;
- **ambiguous attribution is dropped** — the client's player splat names no attacker (it reports
  whoever the player faces), so a splat with no facing NPC and more than one candidate in range is
  counted as `unattributable`, never guessed.

**Three runs that recorded nothing, and why each null was worthless on its own:**

| run | what happened | what it taught |
| --- | --- | --- |
| w23, highwayman (3110,3295), 25 ticks | hp 37 → 37 | a level-5 Highwayman will not attack a level-36 player: the engine skips players above `vislevel * 2`. "It is aggressive" is not "it will attack *me*". |
| w23, dark wizard (3088,3238), 12 ticks | hp 37 → 37 | the target was found from a spawn tile and the bot stood 3 tiles from it. Correct prediction, wrong instrument — the tile said where the wizard *belongs*. |
| w23, /dark wizard/i, 20 ticks | hp 37 → 37 | the live NPC it actually found was **level 7** (the young Draynor wizards), not 20. Same `vislevel * 2` skip, now measured rather than assumed. |

So `danger_probe.ts` was rewritten mid-session to follow a **live** NPC by name rather than a
hardcoded tile (the same lesson `prayertest.ts` learned first), and to print what it can see before
it waits — a quiet run is now explainable from the log instead of inferred afterwards.

**The run that worked** (w25, combat 12, 12 hp, so a level-7 wizard does engage it):

```
[danger] Dark wizard (3084,3236) L0 hit us for 0 from 1 tile(s) — unprovoked (facing)
[danger] 3 unprovoked hits seen: 1 recorded, 0 inferred from the scene, 1 retaliation, 1 unattributable
[danger] recorded 1 unprovoked attack(s) for the danger field
```

and at T2, with a loc-only index (what a client cache gives you):

```
$ bun scripts/lib/danger-observed.ts
Dark wizard          tiles=1   reach<=1 maxHit=0 level=7
$ # client-cache index + that store:
[hostiles] no NPC rows in the installed index (client cache has no spawn table)
           — danger field from 1 observed attack(s), RS_DANGER_LOG=1 to collect more
avoidTiles has 3084,3236: true   (the 3x3 patch; 2 tiles away stays open)
```

Honest limits, recorded rather than fixed: the reach is only as large as the closest we have ever
stood (an NPC that shoots from 5 tiles is under-modelled if we always fight it at 2); the store is
local (`/data/` is gitignored) so a fresh machine starts with no field; and `prayertest.ts` stays
flagged T1 until a T2 program has actually run on the observation path — the flag now says that,
instead of claiming the data does not exist.

## 2026-12-12 (evening) — T3: the client does bend to pixels, and three measurements that lied first

Epic #43 item 6 wanted a number, not a bot. `scripts/vision-spike.ts` drives the **rendered** client
with a screenshot and a mouse and nothing else: its own Chromium attached over CDP, the canvas
element as the only input, no SDK, no cache, no world files. `scripts/lib/vision.ts` is the layer —
a hand-rolled PNG decoder (`zlib.inflateSync` + the five filters), colour-cluster finder, frame diff,
and a zero-mean block matcher.

Measured on rsntest01 (Lumbridge east bank), 20 walk attempts + 6 scenery attempts:

| task | result |
| --- | --- |
| minimap walk | **20/20** produced a scene change, median **313 ms** to respond, **12.5 settled moves/min**, 33 clicks (61% accepted), 20/20 also scrolled the minimap |
| scenery click | **5/6** produced a chat response, 390-780 ms after the click |

So T3 can drive the game at ~12 settled actions/minute — for coverage, not volume, exactly as the
directive predicted. The binding limit is not vision per se, it is **not knowing what is walkable**:
40% of minimap clicks are refused with no feedback a pixel-only agent can see, so it retries.

The part worth keeping is the three false starts, all of the same shape — an oracle that could not
have failed where it mattered:

1. **The minimap is player-centred.** The first walk oracle watched the player marker and scored
   **0/6 at every click**, each one "timing out". The marker never moves; the map scrolls under it, and
   a frame that read "frozen" was a 33-48% scene change. Measure the 3D view, not the marker. (An idle
   control — 0.7% change in 3 s — is what gives the 10% threshold its margin.)
2. **The canvas is not a fixed size.** In the page's default "auto" canvas mode the element shrank
   from 765x503 to 750x493 when the SDK panel reflowed *mid-run*, silently moving every hardcoded
   region: scenery clicks then scored 0/6 against the wrong pixels. Pin `canvasSize=1`, hide the
   panel, refuse wrong-sized frames, and let `diff` compare the overlap instead of throwing.
3. **"green pixels > 500" failed at a stone chapel.** Waiting for "a rendered world" required foliage;
   the Lumbridge chapel is gravel and gravestones, so the wait timed out on a perfectly good session.

Also: blob detection accepted 80x6 strips of grass as "trees" until candidates were required to have
two dimensions. And a build note for whoever touches this next — `puppeteer.launch()` throws
`(0, debug_1.default) is not a function` under bun here (`@puppeteer/browsers` -> `proxy-agent` CJS
interop); spawn Chrome with `--remote-debugging-port` and `puppeteer.connect` instead.

14 unit tests pin the primitives (`scripts/test/vision.test.ts`), including the round trip through a
765x503 PNG and `bestOffset` recovering a known shift. Suite: 155 pass, 0 fail.
