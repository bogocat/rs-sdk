# Better botting methods — what the ecosystem actually does (researched 2026-11-28)

Scope: this is a **bot-only research emulator** (LostCity 2004scape + rs-sdk fork), so the
classic OSRS-botting stack (colour detection, RuneLite injection/reflection, client
obfuscation, ban-evasion, multi-account proxying) is **irrelevant here** — there is nothing
to evade, and the community norm is one bot per person on the shared server. What matters
is: *how do the best agents on this stack turn API calls into xp?*

Sources (all read this session):

| source | what it is |
| --- | --- |
| [MaxBittker/runebench](https://github.com/MaxBittker/runebench) + [site](https://maxbittker.github.io/runebench/) | the benchmark: 40 tasks, each a docker container running the rs-sdk server at 8x speed (50 ms ticks), agent drives it over MCP; scored on **peak xp per 15 s window**. Full per-task trajectories and model costs are in `results/` |
| [CornThatLefty/OSRSBot](https://github.com/CornThatLefty/OSRSBot) | an LLM agent for rs-sdk: writes TS against `bot`/`sdk` via `execute_code`, 10 s experiments → grind loops, per-session memory notes, model benchmarking against the demo hiscores |
| [MomoStudios/rs-daytrader](https://github.com/MomoStudios/rs-daytrader) | Strategist / Operator / Development agent split; deterministic policy keeps ownership of prices, inventory and all executable actions; a **trace-review agent re-reads multi-hour traces against the server source** every 30 minutes |
| [lostcity.rs](https://lostcity.rs) / [2004.lostcity.rs](https://2004.lostcity.rs) | the era this emulates: 24 Nov 2004 |
| [thesneilert.github.io/2004scape](https://thesneilert.github.io/2004scape/) | searchable drop tables (useful: "which NPC drops coins/bones cheaply") |

## What wins, per skill (measured, not asserted)

I aggregated `peakXpRate` across five model runs (fable-5, glm-5.3, deepseek-flash,
gemini-3.5-flash-lite, gpt-5.4-nano; 30-minute tasks, tasks that scored <1k xp excluded):

| skill | mean peak xp/min | best | why it dominates |
| --- | --- | --- | --- |
| firemaking | 901 | 2,025 | burn-stockpile: 1 log = 1 action, ~507 ms/cycle, xp scales with log tier |
| fishing | 662 | 1,000 | one click per catch, no travel once at a spot |
| cooking | 612 | 1,170 | same burst shape as firemaking (raw → cooked, ~277 ms/item) |
| woodcutting | 565 | 875 | server-side loops, one action per tree |
| thieving | 420 | 835 | 1–3 picks/s, xp per pick rises steeply with target tier |
| mining | 350 | 385 | like woodcutting but slower respawns |
| fletching | 265 | 1,079 | **only** with batch dialog control + bank stockpile |
| strength / smithing / defence / ranged / attack | 126–207 | 487 | combat xp is per damage; gated by weapon and Strength |
| hitpoints / magic / prayer | 35–60 | 101 | slow or supply-hungry |

**Model economics** for the same 16 tasks (cost is the run's reported spend):

| model | mean peak xp/min | best | cost |
| --- | --- | --- | --- |
| fable-5 (Opus-class) | 611 | 2,025 | $128.94 |
| glm-5.3 | 357 | 1,620 | $16.01 |
| deepseek-flash | 218 | 844 | $5.74 |
| gemini-3.5-flash-lite | 141 | 469 | $18.10 |
| gpt-5.4-nano | 37 | 200 | $8.81 |

GLM-5.3 gets ~58% of the top score at ~12% of the cost; deepseek-flash gets ~36% at 4%.
That matches our fleet practice (cheap models for search, strong models for novel work).

## The methods that actually move the numbers

### 1. Stockpile → burst (the single biggest lever)

The firemaking run went from an 80 xp/min naive loop to **2,025 xp/min (25x)** purely by
separating gathering from processing: chop/collect inputs, stage them (inventory, bank, or
literally on the ground next to the fire), then execute the processing action *back to back*
with no travel between actions.

- Burning 26 logs in 29.6 s ≈ **507 ms per burn**, including the level-up dialogs.
- The launcher's own auto-step after a burn means `burnLogs` can be called consecutively —
  but fires fail on occupied tiles, so a move-aside/skip-free-tile step is required.
- Fletching burst: bank at Draynor is 10 tiles from willows → `open bank → deposit bows →
  withdraw 27 → batch fletch` ≈ 28k raw xp per ~7 s cycle.

### 2. Batch through the count dialog, not the porcelain

`bot.fletchLogs()` was broken in the benchmark's SDK: it clicked "Make X" and never filled
the count dialog, after which every menu click hit a dead interface. The working shape is
raw dialogs: use knife on logs → `sendClickDialog(MakeX index)` → `sendCountDialog(30)`,
which fletches a whole inventory at 1 log per 2 ticks. Our fork *does* implement the count
dialog (`sendCountDialog`, `sdk/actions.ts:1401`) and its `fletchLogs` handles the dialog
path, so this needs re-testing rather than assuming. Same class: `withdrawItem(slot, -1)`
silently failed there; our fork validates `-1` as withdraw-all (`allowAll`) — again: verify,
don't assume.

### 3. Combat: damage first, then burst

Combat xp is proportional to damage dealt, so the winning order is:

1. **pump Strength** (Aggressive style) — every level raises max hit, which multiplies
   *all* later combat xp, on every style;
2. **pump Attack** (Accurate) for accuracy;
3. **then burst** on high-HP/low-defence targets: Lumbridge cows (`-21` defence, field at
   3253–3260 × 3270–3295), Varrock sewer zombies (22–30 HP; manhole at (3237,3458) needs
   *Open* then *Climb down*, and the graveyard ladder at (3230,3504) drops straight into the
   level-24 den).

That run scored 438 xp/min with Defence 15→86, and the agent's own conclusion was that the
21.9k-in-15 s window was at the ceiling for max hit 9 with a bronze sword.

Micro-optimisations from the same trace:
- **Fast retarget**: when the target is ≤2 tiles away, `sdk.sendInteractNpc(index, opIndex)`
  directly — `bot.attackNpc` pays pathfinding overhead per engagement.
- `state.player.hitpoints` is **undefined** in that build; use `getSkill('hitpoints').level`.
  (A bad check caused a death.)
- `state.player.combatStyle` is often undefined — confirm the style from world state text.

### 4. Tier gating must come from the server, not the wiki

Two hard-won corrections in one run:
- **Willows need Firemaking 30**, not the 15 the wiki claims. Verified in our own content:
  `server/content/scripts/skill_firemaking/configs/firemaking.obj` →
  `logs 1/400xp`, `oak 15/600`, `willow 30/900`, `maple 45/1350`, `yew 60/2025`.
  So once FM ≥ 30 a willow burn is **2.25x** the xp of a normal-log burn for the same tick.
- The **Lumbridge castle kitchen range is quest-locked** ("Hey! Who said you could use
  that?"). A range at (3230,3196) works, and a self-lit fire works anywhere —
  cooking 15 shrimp in 4.2 s on a fire.

This is the same lesson as our own fishing bug: the *server* is the spec; the wiki is a hint.

### 5. Session memory: write the playbook, or re-derive it next run

Both agents converged on per-session notes: `firemaking-burst-strategy.md`,
`combat-training-playbook.md`, `learnings/fletching.md`, indexed by a `MEMORY.md`, carrying
locations, tier gates, SDK quirks and the *measured* rates. That is the cheap version of our
T3 idea: the knowledge lives in files, not in a context window.

### 6. Operational traps (all cost real runs)

- **MCP calls longer than ~3–4 minutes drop the connection.** Big loops must be standalone
  scripts, not `execute_code`.
- **A background script and MCP cannot share a bot**: the background runner owns the socket,
  so MCP reads stale state and the agent debugs ghosts. One controller at a time (our
  `runScript` controller pre-emption is the same rule, enforced in the gateway).
- **Background scripts must be detached** (`setsid … </dev/null &`), or the tool's timeout
  kills them mid-run.
- `pkill -f <pattern>` matched the launcher's own shell and killed its own chain.
- **Pathfinder gaps**: a gate at (2933,3320), the Varrock manhole (Open/Climb ordering), and
  Lumbridge doors all defeat routing; open the obstacle, re-read state, then continue.
- Death respawns at Lumbridge (3221,3216) with items unequipped/lost — the reason our
  `repair.ts` exists.

### 7. Architecture direction (rs-daytrader)

Three roles with different tools: a **Strategist** that reads untrusted context and sets
goals, an **Operator** that turns goals into bounded declarative workflows and diagnoses
stalls, and a **Development** agent that reviews multi-hour traces against the server source
every 30 minutes and publishes validated knowledge. A deterministic policy keeps control of
prices, inventory ownership, tools and every executable action.

Mapped to our stack: supervisor = Operator, `plan.json` = the declarative workflow,
`bots/<bot>/progression.json` + trace = the review corpus, and the Development agent is the
role we do not have yet (we have `lab_log.md`, written by hand).

## Adoption list for our fork

| # | method | value | cost | state |
| --- | --- | --- | --- | --- |
| 1 | **Tiered firemaking** (willow ≥ FM 30, oak ≥ 15) instead of always normal logs | 2.25x–5x xp per burn | 30 min | **implemented 2026-11-28** (`chopburn.ts`: tree tier chosen from the server's own table) |
| 2 | **Combat damage-first pumping + fast retarget** (Strength → Attack → Defence; `sendInteractNpc` at ≤2 tiles) | 2–4x combat xp/tick | 30 min | **implemented 2026-11-28** (`combat.ts`) |
| 3 | **Better combat targets**: Lumbridge cows (`-21` def), sewer zombies (22–30 HP) instead of rats/goblins | 3–5x xp per engagement | 1 h | next (needs a `cow field` spot + sewer route in the plan) |
| 4 | **Stockpile → burst via the bank** for processing skills (fletching, cooking, smithing) | 3–10x on those skills | 2 h | next (needs bank round-trip + `sendCountDialog` batching; knife spawn for fletching) |
| 5 | Re-test our porcelain (`fletchLogs`, `withdrawItem(x,-1)`) — the benchmark's version of both was broken and ours may differ | avoids silent no-ops | 30 min | queued |
| 6 | **Per-program learnings files** (`bots/_template/learnings/*.md`) indexed by a `MEMORY.md`, written from traces | compounding: no re-derivation | 1 h | queued |
| 7 | Development-agent trace review (agent reads traces + server source, publishes validated playbooks) | compounding | 1 day | queued |
| 8 | Colour bots / injection / anti-detection / multi-account fleets | — | — | **not applicable**: this is a bot-only research server, one bot per account, and there is no anti-cheat to defeat |

## The one thing this data says about *our* plan

Our scoreboard (**total level per logged-in tick**) and the benchmark's (**peak xp per 15 s**)
reward different things — that is why the plan's breadth policy still holds — but both are
served by the same mechanical rule: **minimise non-xp ticks**. Stockpile→burst, tier gating,
damage-first combat and dialog batching are all ways to buy more xp per tick, which is the
metric we care about. The benchmark also confirms the skill ranking to attack first:
firemaking, fishing, cooking, woodcutting, thieving — i.e. exactly the cheap-breadth skills,
not the slow ones (magic, prayer, hitpoints).
