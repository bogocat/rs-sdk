# Bogocat bot — goals, capabilities, and how work gets executed

Status: design, 2026-10-22. Ground truth: `sdk/API.md`, `sdk/types.ts`, `wiki/`, `server/content/scripts/quests`.
Companion: `/root/.pi/agent/handoffs/rs-bot-plan-v2.md` (execution model), `bots/bogocat/lab_log.md` (measurements).

## 0. The objective, stated once

The community server ranks the overall hiscore `ORDER BY level DESC, playtime ASC`
(`RankedHiscoresWorker.ts:16-19`). Playtime is the tiebreak and is stamped at the tick of a
level-up (`Player.ts:1905`), overall = `max(levelPlaytime)` (`LoginServer.ts:117`).

So the objective is not "play more". It is **levels per logged-in tick**. Every design choice
below is scored against that:

| Lever | Why it moves the metric |
| --- | --- |
| **Quests** | Bulk XP for a bounded, one-shot playtime cost (Cook's Assistant: 300 Cooking XP). Highest level-per-tick available at low playtime. |
| **Gear** | Raises xp/tick on every loop after it (a rune axe is more logs per tick than bronze). One-time playtime cost, permanent rate multiplier. |
| **Bank** | Removes round-trip waste and unlocks loops that need supplies (fish→cook, mine→smith). Turns a 20-minute session into a full one. |
| **Skills** | The bulk playtime sink. Only worth running at the best xp/tick the gear and bank allow. |

That inversion matters: a bot that idles "staying online" loses to a bot that logs in, spends
6 minutes efficiently, and logs out.

## 1. What any RS bot wants — the invariant set

Every bot, regardless of goal, needs the same seven capabilities. Five are loops, two are
substrate.

```
                       ┌───────────── STATUS / RISK (always on) ─────────────┐
                       │  levels, playtime, deaths, stalls, hiscore oracle   │
                       └───────────────┬─────────────────────────────────────┘
                                       │
   OBSERVE ──► DECIDE ──► ACT ──► VERIFY ──► MEMORY
     ▲            │         │        │          │
     └────────────┴─────────┴────────┴──────────┘

   Loops:  train(skill)   bank(restock)   quest(one-shot)   acquire(gear/gold)   recover(death/stall)
```

### Coverage today (verified against the SDK, not assumed)

| Capability | What rs-sdk gives us | Gap we must build |
| --- | --- | --- |
| **Observe** | `BotWorldState`: skills, inventory, equipment, bank, shop, dialog, interface, nearby npcs/locs/players, ground items, combat events, prayers, GE, trade, chat, `lifeId`/`respawnCount` | No session history, no trace store, no derived "what changed" model |
| **Act** | pathfinding/walk, doors, interact loc/npc, dialogs, shops, bank, GE, trade, equip, attack/cast/eat, prayer, craft/smith/fletch, cook, mine, chop | Per-skill *policies* (what to do when the tree is a stump, inventory full, level target hit) |
| **Bank** | `openBank`/`closeBank`/`depositItem`/`withdrawItem(asNote)` | A **bank planner**: "to train X for N ticks I need these items, from these bank slots" + a wealth ledger (inv + equip + bank − cost basis) |
| **Skills** | All primitives + `learnings/` snippets (some stale — `thieving.md` has 2 live bugs) | Loop library: one bounded, self-verifying script per skill, scored on xp/tick |
| **Quests** | **Nothing quest-specific.** No quest state in `BotWorldState` (verified: no quest fields), no quest API | Quest state read (quest journal / points), prereq graph, item gathering, step sequencer. Knowledge exists: `wiki/quests/` 59 guides + 70 server quest scripts |
| **Gear** | `equipItem`/`unequipItem`/`getEquipment`, `wiki/items` | Slot model, requirement filter (level/quest), best-in-slot scoring, affordability from own gold |
| **Status** | `sdk/getState` snapshots, hiscores HTTP (`/hiscores/player/<name>?profile=main`), batch exit codes | A persisted `status.json`, anomaly rules, and one command that answers "how is the bot doing" |

The important asymmetry: **observe/act are done; decide/remember/verify are not.** That is
where all remaining work is.

## 2. How work gets executed — four tiers, one promotion ladder

The composition question ("script vs. agent") is not either/or. It is a ladder, and moving
*up* is the intent: the agent is the explorer, the script is the production runtime.

| Tier | Runtime | Cost/decision | Use for | Failure mode |
| --- | --- | --- | --- | --- |
| **T0 — script** | deterministic TS, no LLM | $0 | Repetitive, well-understood loops (chop, drop, logout) | Brittle to novelty: stalls on a locked door forever |
| **T1 — parameterized policy** | script + goal params + small decision menu | $0 | "Train Woodcutting to 60", "bank when full", "switch tree species if stump rate too high" | Menu doesn't cover the case |
| **T2 — agent in the loop** | LLM reads state + knowledge, picks the next step | tokens | Quests, gear acquisition, novel areas, recovering from surprises | Slow, expensive, can hallucinate steps |
| **T3 — learned policy** | small local model from traces | ~$0 | The parts where T2 is too slow and T1 too brittle | Distribution shift; needs eval |

**Promotion rule (the whole methodology in one line): anything the agent does more than a
handful of times gets rewritten as a script.** Demote back to T2 when the script's failure
rate rises.

Gates for promotion (all measured, none asserted):
- xp/tick at least equal to the tier below;
- failure rate (session ends without the intended effect) lower;
- playtime wasted (ticks without an observed delta) lower;
- for T3: beats T0 on actions-per-decision at equal xp/tick on a held-out session.

T2 is also the *authoring* mode: an agent session that solves a quest produces (a) the
outcome and (b) a trace; the trace is what a human or a script turns into T1.

## 3. Captures — the substrate for everything above

We currently log stdout, which is not enough to learn from or even to debug reliably. Add a
trace recorder as the first new component.

One JSONL record per observed decision:

```jsonc
{"ts":..., "tick":..., "session":"bogocat-20261022T174338Z", "tier":"T0|T2",
 "script":"woodcut.ts", "actor":"script|agent:<model>",
 "state":{"pos":[x,z],"hp":..,"lifeId":..,"inv":[[name,count]...],"skills":{"Woodcutting":[lvl,xp]},
          "dialog":null,"invFull":false,"nearbyLocs":[...]},   // digest, not the full dump
 "action":{"kind":"chopTree","args":{...}},
 "result":{"ok":true,"phase":"observation","reason":null},
 "effect":{"xpDelta":{"Woodcutting":625},"invDelta":[["Logs",1]],"tickCost":9},
 "gateway":"local|remote"}
```

Rules:
- **Chat is never recorded** (stripped at source, `SHOW_CHAT=false` + the `sdk/cli.ts` patch).
- Digests, not whole states: one `sdk/cli.ts --json` dump measured **27,928 bytes** at a quiet
  Lumbridge tile with ~48 players nearby (it scales with nearby entities). A fixed projection
  (pos, hp, `lifeId`, inventory, skills, dialog flag) should be roughly an order of magnitude
  smaller — **~2 KB estimated, not yet measured**; measure it when the recorder lands.
- Every record carries `tickCost` — the metric we score, measured in the unit the hiscores use.
- `runs/traces/<session>.jsonl` is gitignored; **episode summaries** (`bots/<name>/lab_log.md`
  rows) are committed.

Uses, in order of value: (1) replay/regression of a script against a recorded state, (2)
eval set for T2 decisions, (3) imitation corpus for T3 later on Nova — not before M5.

## 4. Status monitoring — one answer to "is it working"

`bots/<name>/status.json`, written at every batch end (and by the wrapper on failure):

```json
{"bot":"bogocat","updated":"...","levels":{"Woodcutting":39,"Overall":66},
 "hiscores":{"playtime":"7m 47s","readAt":"..."},"lastBatch":{"verdict":"PASS","script":"woodcut.ts",
 "chops":15,"xpGained":9375,"xpPerHour":278231,"ticksPerChop":25,"loggedOut":true},
 "anomalies":[]}
```

- **External oracle:** the hiscores row is the only proof a batch counted. Read it back after
  each batch and store it; a PASS that doesn't move the row is a bug in our verification.
- **Anomaly rules** (each is a falsifiable check, not a vibe):
  no xp delta in a batch; session ended without `logged-out`; `lifeId` changed; two
  consecutive `disconnected`/`idle` ends; hiscores playtime regression; xp/tick below 50% of
  the trailing median.
- **Surface:** start with `bun scripts/status.ts` (one screen). A home-portal tile is a later,
  cosmetic step — do not build it before there is something worth looking at.

## 5. Roadmap (each milestone has a verification, not a deliverable)

**M1 — measure (this week).** Trace recorder + `status.json` + fair A/B (fixed level,
alternating local/remote gateway, n=3). *Verify:* traces replay into the same action sequence;
`status.json` matches the hiscores row; A/B reports chops/tick with a stated sample size.

> Status 2026-11-27: recorder + status + commands shipped (`sdk/observe.ts`,
> `scripts/status.ts`, `scripts/trace.ts`; `RS_TRACE`/`RS_STATUS`, on by default from
> `scripts/batch.sh`). The trace check verifies chain continuity, tick costs, required
> fields and chat-freedom — *replay against a recorded state* is still outstanding, and
> is the honest prerequisite for scoring a policy change rather than an action budget.

**M2 — bank loop.** Pick the cheapest loop that needs a bank (Draynor willows → deposit, or
Varrock mine → smelt). *Verify:* 20+ inventory cycles unattended with zero manual intervention,
xp/tick no worse than the drop-based baseline, bank ledger balances (deposits = chops).

**M3 — gear.** Earn gold in-loop, buy one axe upgrade on the GE, equip it, re-measure.
*Verify:* xp/tick improves measurably at the same level; the wealth ledger shows the spend and
the equip actually happened (not just a dispatched click).

**M4 — quest.** One easy quest end-to-end, T2 (agent reads `wiki/quests/cooks-assistant.md`,
gathers items, runs the dialogs), trace recorded, then promoted to T1. *Verify:* quest completes,
reward XP observed in `skills`, and the promoted script reproduces it from a fresh session.

**M5 — learned policy pilot.** Train a small action picker on M1–M4 traces on Nova; eval on a
held-out session. *Verify:* adoption gate from §2 or it doesn't ship.

## 6. Guardrails (non-negotiable)

- Every batch ends with an in-game logout; a crashed script gets the logout helper run against
  the still-up client (`scripts/batch.sh`). Playtime is the metric, so an unattended leak is a
  scoring bug.
- No chat into an LLM loop. The server broadcasts public chat world-wide, and DMs need no
  consent — both are untrusted input.
- One login per batch, ≥10s apart (`TAKEOVER_MIN_MS`), one account, no fleets on someone
  else's server, no market manipulation, no bot-on-bot scams.
- Claims require observed effects: `sdk.send*` success is dispatch, not application. A batch
  that "passed" without an xp or inventory delta is a failed batch.
