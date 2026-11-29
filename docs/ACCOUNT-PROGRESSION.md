# Account progression plan — "always active, always progressing"

Status: plan, 2026-11-28. Supersedes the milestone sketch in `docs/AGENT-DESIGN.md` §5
(that document stays authoritative for the capability model and trace format).
Ground truth: `server/engine/src/engine/entity/Player.ts:80-86` (xp curve),
`server/engine/src/web/pages/hiscores.ts:162-173` (what the board shows),
`RankedHiscoresWorker.ts:16-19` (rank order), plus the measurements in
`bots/bogocat/lab_log.md`.

---

## 0. The objective, stated properly (this changes the plan)

The board ranks `ORDER BY total_level DESC, playtime ASC`, where `playtime` is
**logged-in ticks**, stamped at the tick of a level-up and flushed on logout.

Two consequences, both counterintuitive:

1. **"Always logged in" is a losing strategy on the community server.** Playtime is the
   tiebreak and only counts ticks you were online; a client sitting idle after its last
   level-up banks nothing and then charges that idle time to the *next* level-up. The
   correct duty cycle is: **log in only when there is work, log out the instant the work
   is done.**
2. **Breadth beats depth, by ~7x.** Each level costs roughly double the previous one
   (`delta = level + 2^(level/10)·300`, `Player.ts:82), while every level is worth exactly
   +1 on the board:

   | plan | xp | total levels | xp per level |
   |---|---|---|---|
   | all 21 skills to 20 | 716,100 | 420 | 1,705 |
   | one skill to 60 | 710,080 | 60 | 11,835 |
   | one skill to 99 | 10,701,400 | 99 | 108,095 |

   So the policy is not "grind woodcutting". It is: **always run the activity with the
   best levels-per-tick right now**, which is almost always the lowest-level skill you can
   train cheaply.

So "ensure they are always active & progressing" means two distinct regimes:

| regime | world | success metric | duty cycle |
| --- | --- | --- | --- |
| **canonical** (`bogocat`) | community `rs-sdk.maxbittker.com` | total level per logged-in tick | sessions only; never idle online |
| **training fleet** (`w01`…) | local world | progression per wall-clock hour | continuous; idle only costs CPU |

---

## 1. Invariants the supervisor must enforce

Every one of these is currently violable, and three of them were violated today.

- **I1 — no login without a task.** A session starts only when a runnable task exists, and a
  task is runnable only on evidence that is *current*: a state-dependent precondition read from
  a status file older than `max_status_age_s` is unknown, not satisfied, so the supervisor probes
  (`probe.ts`, one short session) rather than spending a login on a task that cannot work (#5).
- **I2 — every session ends in a real logout** (`sendClickComponent(2458)`), including
  failures. A wedged action must not leave the character online (that is a scoring bug).
- **I3 — every session must prove an effect**: xp delta > 0, or an explicit non-xp
  objective (bank deposit, gear equipped, quest step). `success: true` from a dispatch is
  not an effect. On the community character the hiscores row is the external oracle.
  A session is recorded on **three** facts, not one bit (`scripts/lib/session-outcome.ts`):
  `progressed` (did it move something), `aborted` (`hp`/`stall`/`precondition`/`timeout`/
  `error`, classified from the run's own message), and `degenerate` (progressed, but below
  the task's xp/tick floor — 1.0 by default, 5x under the slowest legitimate session
  measured). Verdicts: `PASS`, `ABORTED` (progressed, but stopped early or below the floor),
  `FAIL` (no progress), `ERROR` (no per-run status file). The split exists because a single
  bit was wrong in both directions: w17's 34,125-xp session that stopped on HP was filed as
  a bare FAIL (its 88.6 xp/tick never reached the rate table), and w19's 265-xp-in-640-ticks
  combat session was filed as a PASS.
- **I4 — no death.** Death keeps only the 3 most valuable items: today it cost `w18` its
  axe, which permanently stops woodcutting (`You do not have an axe which you have the
  level to use`). Pre-empt at 70% HP: eat, disengage, or abort.
- **I5 — self-repair before training.** If a precondition is missing (axe, tinderbox, food,
  gold), run the repair task instead of failing the training task. Quests are tasks too
  (`priority: "quest"`, `quest`, `reward_xp`): their effect is the **quest journal**, a completed
  quest never reruns, and they rank against training by levels-per-tick using `plan.xp_rate`
  (see `docs/HERO-QUESTS.md`).
- **I6 — bounded and spaced**: one task per session, session ≤ N ticks of *productive*
  time, one login per session, ≥10 s between logins (`TAKEOVER_MIN_MS`).
- **I7 — failure accounting**: 3 consecutive **no-progress** sessions of the same task ⇒
  mark blocked, stop retrying, escalate to operator. No infinite retry loops. A session that
  progressed and then aborted (HP, or below the rate floor) resets the counter instead of
  incrementing it — the task demonstrably works, and blocking it would throw away the
  productive arm.

---

## 2. Architecture

```
plan.json  ──►  supervisor  ──►  bounded batch  ──►  verifier  ──►  ledger
(goals,          (pick+lock,      (lite runner +      (trace +         (progression
 preconds,        always logout)   one program)        status +         .json +
 verifiers)                                             hiscores)        alerts)
```

A task may declare `area: {x, z}`. The policy then scores it as
`rate * session_ticks / (session_ticks + travel_ticks + death_chance * death_cost)` — see
`scripts/lib/travel.ts`. A bot that is already in the area pays nothing, so it keeps winning
ties (that is the hysteresis), and unmeasured ("explore") tasks are tried nearest-first instead
of in plan order.

**`bots/<bot>/plan.json`** — declarative, not code. An ordered ladder of tasks. Task kinds:
`repair` (pre-empts), `quest` (one-off, journal-gated), `train` (default, ranked by rate):

```jsonc
{"tasks":[
  {"id":"chopburn","program":"chopburn.ts","priority":"train",
   "preconditions":["has_axe","has_tinderbox"],"target":{"Firemaking":30},
   "duration_ms":45000,"why":"65 xp/log in two skills, zero travel"},
  {"id":"quest:cooks_assistant","program":"quest_cooks.ts","priority":"quest",
   "quest":"Cook's Assistant","reward_xp":{"Cooking":300},
   "preconditions":["quest_not_complete:Cook's Assistant"]},
  {"id":"repair","program":"repair.ts","priority":"repair","preconditions":["missing_axe"]}
]}
```

Plan-level knobs: `xp_rate` (this world is 25 — quest rewards are quoted at 1x, so the
conversion is `wikiXp * 10 * xpRate`), `max_status_age_s` (default 1800), `default_min_xp_per_tick`.

**Supervisor** (`scripts/supervise.sh` + `sdk/supervise.ts`) — a loop, not a daemon that
holds a session: resolve preconditions → pick the highest-priority runnable task → acquire
the bot lock → run `scripts/batch.sh` (which already guarantees the logout, the per-run
status file and the trace) → verify → update ledger → sleep. On the local world it runs
continuously; on the community character it is a systemd timer (`*/20`) with a daily
playtime budget.

**Verifier** — three independent checks, all already built: the trace (did the action
apply: xp/inventory deltas), `status.json` (per-run verdict, and `RS_STATUS_OUT` for
attribution), and hiscores (external truth on the community char). A session that reports
PASS without moving an oracle is a failed session.

**Ledger** (`bots/<bot>/progression.json`) — per task: attempts, successes, aborts,
no-progress failures, xp/tick observed (median of the last 10 sessions — one sample per
session that spent ticks, not PASS only), ticks spent, levels gained, and `blocked` with a
reason. This is the input to the rate policy below, and the record an operator reads.
`bun scripts/supervise.ts <bot> --rebuild [--dry-run]` re-derives every recorded session
from the per-run status file that produced it (`runs/<bot>-<stamp>-status.json`), which is
how the pre-split ledgers were corrected.

---

## 3. The rate policy (what to run next)

For each trained skill `s`, the expected value of the next block of ticks is:

```
levels_per_tick(s) = xp_per_tick(s) / marginal_xp(level_s + 1)
```

where `marginal_xp(L)` comes from the curve (level 10 → 1,520; 20 → 3,050; 30 → 6,070;
40 → 12,100) and `xp_per_tick(s)` is measured, not assumed. Greedy: always pick the argmax.
That automatically yields breadth early, depth later, and it self-corrects when a measured
rate is worse than expected.

**The one thing that beats every row below: quests.** A quest pays a fixed reward, and at
`xpRate: 25` that reward is 250x the wiki number in server terms. Waterfall Quest is
`stat_advance(attack, 137500)` + `stat_advance(strength, 137500)` in the server's own script
(`quest_waterfall.rs2:491-492`) = 687,500 client xp across two skills for one quest, i.e. Attack
and Strength 1 -> ~73 each. Measured quest sessions: Cook's Assistant 596 ticks for +29 levels,
Restless Ghost 1,053 ticks for +46 — **~0.04-0.05 levels per tick, roughly 100x any training
rate in this table** (chopburn at Woodcutting 68 is ~0.0004). Questing is not a side activity;
it is the argmax whenever an unlockable quest is available, which is why quests are plan tasks.

Measured so far (local world, 100 ms ticks; the community server pays the same ticks per
action at 400 ms). Survival, not speed, is what caps these numbers today: sessions end when
HP runs out, not when the xp budget does. Thieving is the sharpest case — it is the best
xp/tick of any single untouched skill measured so far (30–39), and it pays for that in HP
(one damage per stun, 8 stun ticks each). **Food buys session length there, not survival:** a
death in Lumbridge respawns you at (3221±2, 3218±2) — on top of the thieving targets — keeps the
three priciest items, and drops the rest at the death tile for `lootdrop_duration` = 200 ticks
(`player/scripts/death.rs2`, `drop tables/configs/lootdrop.constant`). Death cost is a property
of the *area*, not a constant:

```
death_cost(area) = walk_back(respawn → area)
                 + value of items beyond the keep-3
                 + loot lost when walk_back > lootdrop_duration (200 ticks)
```

At Lumbridge that is ~10 ticks and nothing lost. In a distant area — or carrying something
pricier than the keep-3 — it is not, and that is where the food chain earns its place.

| activity | xp/tick | notes | source |
| --- | --- | --- | --- |
| chop trees | 50–57 | one skill | traces, `w11`/`bogocat` |
| **chop + burn** | **68.5–88.6** | 2 skills; 19 logs in 451 ticks → WC +11,875, FM +19,000 = **77 total levels** | `w17`, `w18`, `w11` |
| chop + burn, contested spot | 46.9 | same program, fighting between chops | `w11` |
| **combat** (rats/goblins, styles rotated) | 6.2–8.2 | 4 skills, and raises max HP (10 → 21 in ~2 min) | `w19`, `w20` |
| fishing (net, shrimps) | ~1 shrimp / 4-5 ticks incl. retries | spot moves between clicks | `w20` |
| firemaking alone, fletching, cooking | ? | M2 | — |
| `throughput.ts` probe (walk loop) | 0 (no xp) | capacity baseline: 380 act/s at 8 bots | 8-bot run |
| **mining** (copper/tin, SE Varrock; zero hostiles within 12) | **15.3–23.3** | 11 ore per 30 s, 28 ticks/ore, no damage taken across 5 traces; Mining 1→51 | traces `w06`, 30-45 s |
| **cooking** (net shrimp -> campfire, food chain) | **3.1–3.8** (cook share); 4.0–7.5 whole chain | 20 shrimp cooked in 484 ticks; the chain also pays Fishing, Woodcutting (the fire's log) and Firemaking, and it leaves food in the pack | traces `w06`, 4× |
| **burning alone** (logs pre-stocked) | **41.4** | 12 logs in 290 ticks, 24 ticks/burn, 1,000 client xp per log — the burn is nearly free next to the chop | `w06`, 3 traces |
| **chopping alone** (same spot, no burning) | **12.5** | 10 logs / 50 s; 625 client xp per log, ~50 ticks/log. Chopburn's 47–88 comes from *burning* those logs for Firemaking | `w06` stock phase |
| **fletching alone** (logs pre-stocked) | **6.2** | 250 client xp per longbow, ~40 ticks/bow once batched — the action itself, not the dialog | `w06` fletch phase |
| fletching + WC, same session | 14.0 | sum of the two halves, so the split above is additive and checkable | `w06` 100 s |
| **fletching + woodcutting** (self-sourced, make-10) | **18.7–25.0** (2 skills) | 11 bows in 410 ticks; Fletching 1→27 in one session | traces `w06`, 3×40 s |
| fletching, make-1 (the SDK's named-button path) | 3.5 | 231 ticks/bow — one dialog per item | `w06`, 46 s — the *before* number |
| fletching only (its own share) | 5.3–6.8 | WC is diluted by the fletching dialog | same traces |
| **thieving** (men/women, Lumbridge) | **30.4–39.2** | untouched skill; 46/154 and 59/146 steals succeeded, **1 HP lost per stun** (server table: `pickpocket.dbrow` — 8 stun ticks, 1 damage, xp 80) | traces `w19`, 2×30 s: level 1→43 |
| thieving, level 1–32 | 30.4 | 108 stuns in 303 ticks: the cost is food, not time | `runs/w19-*thieve*` |
| thieving, level 32–43 | 39.2 | success rate improves with level (46/154 → 59/146) | same |

Chop+burn is the first rung and it demonstrates the breadth point: the same 45 seconds
that pure chopping spends on one skill at ~55 xp/tick buys **two** skills at 68.5 xp/tick,
and because both start at level 1 the level gain is front-loaded (WC 1→36, FM 1→42).

**Spot selection is part of the rate.** The trees at `(3191-3195, 3222-3228)` sit next to
two giant spiders: a 45 s chop+burn survived, but the follow-up pure-chop run dropped to
6/10 HP and aborted. Candidate spots must be measured once, recorded in `plan.json`, and a
spot that damages the bot is a spot to stop using.

---

## 4. Failure taxonomy → detection → recovery

Every entry is a failure we have actually seen in the last two days, except where marked.

| failure | detected by | recovery |
| --- | --- | --- |
| died, lost axe (seen: `w18`, `bogocat` local, `w02`) | `lifeId` change; `chopTree` message "You do not have an axe" | run `repair-axe`: buy at Bob's Axes (Lumbridge, ~16 gp); if no gold, `earn-gold` (sell logs / rats) — **not built yet** |
| eaten to death by rats/spiders at Lumbridge (seen twice) | HP < 70% | eat food → retreat to a low-traffic tile → abort if still low; long run: fight back (bronze sword one-shots rats) |
| tree felled by another bot (seen at 8 bots) | chop failure streak "felled by someone else" | spread bots across spots (`fleet.sh` does); single bot: walk to a fresh cluster |
| fishing spot moved mid-click (seen) | "Server discarded the interaction ... mid-action" | retry until a catch lands (built into `food.ts`) |
| wrong fishing spot type (seen) | no catch, no message | spot must be `_saltfish` for a net; Lumbridge river is `_freshfish` |
| no cooking surface (seen) | `no reachable range` | light a campfire (log + tinderbox) and cook on it |
| unreachable target (seen: loc 1278) | `reason: cant_reach`, no tick cost | always `findNearbyLoc(..., {reachable: true})`; treat 3 consecutive as "area exhausted" → move |
| wedged action / silent disconnect | no state update for N ticks | `SCRIPT_TIMEOUT` bound + batch logout recovery (built today) |
| login takeover / already logged in | login error 5 | back off ≥10 s, one login per session |
| level-up / quest dialog blocking | `dialog.isOpen` at action start | `dismissBlockingUI()` (built into the actions) |
| bank/GE needed but empty (willows → banking) | `openBank` fails / preconditions | repair task: walk, deposit, withdraw supplies |
| upstream client revision bump | runner exit 3 | rebuild clients (`local-world.sh build`), don't retry |
| nothing left that beats the current best rate | policy argmax returns nothing | stop; escalate with the ledger (that is a "goal reached", not a failure) |

---

## 5. Milestones

Each milestone has a verification, not a deliverable. Effort is my estimate at current
velocity (the last three were 1-2 hours each).

**M0 — supervisor skeleton (½ day).** ✅ SHIPPED 2026-11-28: `scripts/supervise.ts` +
`bots/<bot>/plan.json` + ledger + lock + escalation (`bots/<bot>/NEEDS-OPERATOR.md`,
cleared with `--unblock`). Verified: 3-session unattended runs, repair pre-empting
training, and a deliberately broken task escalating after 3 failures instead of retrying
forever. Original scope: `scripts/supervise.sh` + `plan.json` + ledger + lock,
reusing `batch.sh` unchanged. *AC:* 6 consecutive unattended community sessions, each with
a per-run status file, each ending `logged-out`, zero idle ticks between them (checked
against the hiscores playtime delta vs the sum of session durations).

**M1 — trace replay (½ day, carried over).** Re-run a recorded action sequence against the
recorded state digests so a policy change can be scored without spending playtime.
*AC:* a replay of a recorded `woodcut` trace reproduces the same action sequence and the
same xp deltas.

**M2 — the rate table (1 day).** Measure `xp/tick` for: chop, chop+burn, firemaking alone,
fletching (knife + logs), cooking (shrimp at a fire). *AC:* every activity in the table has
a measured median from ≥3 traces, and the greedy policy picks a different activity than
"woodcutting" at least once. This is where breadth-first first shows up as a number.

**M3 — self-repair (1 day).** ◑ WORKING 2026-11-28 (axe ✅, food ✅, quantity still short). `repair.ts` is shipped and verified
end to end: `w18`, stripped to 3 items by a death, sold a bronze sword and wooden shield at
the Lumbridge general store (18 gp), bought the 16 gp bronze axe and a 1 gp tinderbox from
Bob, and verified the axe in the inventory. `food.ts` also works now, and getting there was three separate findings:
1. net fishing is the NPC's own option (`[opnpc1,_saltfish]`), not item-on-NPC — item-on-NPC
   only works on the matching spot type and answers with a message box otherwise;
2. **the spot matters**: Lumbridge's river spot is `0_50_50_freshfish` (lure/bait, needs
   Fishing 20), which silently refuses a net. Net-fishable `_saltfish` spots are keyed by map
   region (`0_<x/64>_<z/64>`), so the nearest one is at **(3085,3230)**;
3. fishing spots move (`timer=1`, wanderrange 20), so an interaction is often discarded — the
   loop retries until a catch lands (6 shrimps caught in one session).
Cooking then failed on the Lumbridge kitchen range being unreachable, and is now done on a
**campfire**: carry a log, `burnLogs`, cook on the resulting `fire` loc (`[oplocu,_cooking_fire]`).
Verified: 3 shrimps cooked. Still short of a stock that survives a long session.

Original AC:

**M4 — breadth ladder on the canonical character (2 days).** Run the greedy policy on
`bogocat` under a daily playtime budget. *AC:* total level rises every session; hiscores
playtime delta ≈ productive session time (no idle leak); the local training fleet is what
finds the rates, the community character only *spends* playtime on proven activities.

**M5 — quests where they change the rate (2 days).** Quests are not bulk xp on this board
(300 xp for a 500-tick walk is ~0.6 xp/tick vs ~50 chopping) — they earn a slot only when
they unlock a faster loop (a tool, an area, a shop). *AC:* each adopted quest has a
before/after rate measurement justifying it; quest state read from the journal (there is
no quest API in `BotWorldState` today, so this is the actual work).

**M6 — learned policy / Jev (later).** Only once M1 traces exist. Jev fits the T1/T3 slot
(routing a state digest to one of a known action menu), not the planner. Adoption bar is
the design doc's promotion gate: equal xp/tick and lower failure rate than the script.

---

## 6b. Cost model — runtime is $0, authoring is a one-off (tracked)

`bun scripts/cost.ts <bot> [--session <pi-session.jsonl>]` reports both halves:

- **runtime**: $0 per session. The supervisor runs deterministic TypeScript through the
  gateway; no model is in the loop. That is the T0/T1 tiers doing their job.
- **authoring**: real money, once per program. Measured by summing `usage.cost.total` over a
  pi session log: this whole stack (upstream merge, local world, supervisor, repair, the
  fishing investigation, combat, the research pass) cost **$0.96** across 406 model calls.

Amortised over the runs so far that is ~$0.008 per level and ~$0.03 per 1k xp — and it
trends to zero as the same programs keep running. For comparison, LLM-in-the-loop agents on
the same emulator pay **every time**: $0.002–0.027 per 1k xp (deepseek-flash → fable-5), at
0.9–4.1 xp/tick versus our scripted 47–68 xp/tick.

So "cheap" has two levers, and we use both:
1. **runtime**: scripts, not models, in the loop (a 17–75x rate advantage at $0 marginal);
2. **authoring**: spend the expensive model on the *novel* problem once (the fishing bug,
   the supervisor design), then let cheap or no model run it forever. Break-even against the
   cheapest per-decision agent is ~600k xp of scripted play — about 45 real training
   sessions — after which the whole stack is free.

## 6c. Timing jitter — an engineering tool, not camouflage

There is no anti-cheat on a bot-only server, so jitter buys nothing in stealth. It is still
in the toolbox for two real reasons: de-synchronising a fleet (bots that act on the same tick
fell each other's trees and collide on login takeovers) and robustness testing (shifted
timings expose races a periodic loop hides). `ACTION_JITTER_TICKS` (uniform 0..N) and
`BOT_PHASE_OFFSET` implement it in `survival.ts`; it is **off by default** because the cost is
exact and unavoidable: expected extra ticks per action = N/2, so at a measured 30 ticks/chop,
N=2 costs ~3% of the rate and N=6 costs ~10%.

## 6. Observability and escalation

- `bun scripts/status.ts <bot>` — levels, last batch, hiscores cross-check (exit 2 on
  mismatch), plus the supervisor's per-task `pass / abort / fail` split and median xp/tick
  from the ledger.
- `scripts/watch.sh` for live actions; `bun scripts/trace.ts` for per-run integrity.
- Escalate to operator when: 3 consecutive **no-progress** sessions on one task; no level
  gained in 3 sessions; playtime accrued with no xp; hiscores row does not move after a PASS.
  A task that is degenerate (progressed but below its rate floor) three sessions running is a
  **warning**, not a block — retiring a slow-but-working task is a rate-policy decision (§3),
  and blocking it would hide it from the measurement that answers the question. Channel:
  Telegram DM (the bot stays for DMs) or a home-portal tile once there is something worth
  watching.
- The community character's discipline is also *etiquette*: one account, batched, no
  fleets, no chat. The fleet stays on the local world.

---

## 7. Operator decisions needed

1. **Target.** Climb the community board with `bogocat` (one account, batched sessions,
   polite), and keep the 18-bot local fleet as the *lab* that finds rates? Or make the
   local world the main game and treat the board as a scoreboard curiosity?
2. **Budget.** How much logged-in time per day for `bogocat` (e.g. 20 min/day in 3
   sessions)? The board rewards *not* playing, so this is a real choice, not a throttle.
3. **Tracking.** `bogocat/rs-sdk` has issues disabled. Mirror these milestones into
   `bogocat/tower-fleet` as issues (with `area:` labels) so the fleet can dispatch them,
   or keep them as tasks in this repo?

Defaults I will proceed with if there is no objection: (1) board-first for `bogocat`,
lab-first for the fleet; (2) ≤30 min logged-in per day, 3 sessions; (3) ~~keep plans in-repo
as markdown + `plan.json`, no issue tracker~~ — **decided 2026-11-28: issues enabled on
`bogocat/rs-sdk`** (#1-#4); plans stay as `plan.json`, work items are issues.
