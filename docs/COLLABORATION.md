# Can the bots collaborate? — design note (2026-11-28)

Short answer: **yes, but not for xp.** Levels and xp are per-account and cannot be shared.
What *is* shareable is everything the xp rate depends on: **food, tools, coins, and
targets**. That makes collaboration a supply-chain problem, not a levelling problem.

Two different questions hide in "can they collaborate":

| regime | does collaboration pay? |
| --- | --- |
| the canonical account (`bogocat`, community board) | **No.** One character, one name, one board entry. Nothing to share with itself. Its only lever is xp per logged-in tick. |
| the local fleet (18 accounts, free) | **Yes, and it fixes our worst failure.** A death currently costs the axe permanently, which ends that account's useful life. A stocked bot trading one axe to a broke one removes that wall in ten lines. |

## The mechanisms that actually exist

| mechanism | status | verdict |
| --- | --- | --- |
| gateway | one gateway fans state to N bots, but each script owns exactly one bot — **no inter-bot messaging** | not a comms channel |
| in-game trade | `bot.tradeWith(target, …)`, `offerTradeItems([…])`, `acceptTrade()`, `declineTrade()`; trade state is in `BotWorldState.trade` | **the only real in-game channel**; verified API surface, not yet exercised end to end |
| in-game chat | the demo server broadcasts public chat world-wide (400 chars) — a genuine message bus | **avoid for coordination**: it is untrusted input and the one prompt-injection surface we deliberately closed (`SHOW_CHAT=false`) |
| out-of-band blackboard | a JSON file / tiny service on tower | **recommended.** Deterministic, auditable, no injection surface; bots already publish `bots/<bot>/status.<world>.json` with their full inventory |
| shared learnings | `bots/_template/learnings/*.md` (queued) | the "knowledge transfer" idea the runebench author lists as future work: one agent's playbook improves another's rate for free |

## Proposed architecture: a quartermaster, not a chatroom

```
bots/*/status.local.json  ──►  quartermaster (deterministic, no LLM)
                                   │  reads inventories + levels
                                   │  writes runs/fleet/supply-plan.json
                                   ▼
                       [{from:"w11", to:"w19", item:"Bronze axe", qty:1}, …]
                                   │
                    each bot's next session runs supply.ts as a repair task
```

- The **quartermaster is deterministic** (bun script, no model): read every bot's status,
  compute surplus/deficit against per-role needs, emit trade pairs. It is cheap, auditable
  and reproducible — the same discipline as `plan.json`.
- A bot executes its slice: walk to the partner, `tradeWith`, offer, wait for accept, verify
  the item moved. That is a T0 program like `repair.ts`.
- **The LLM's job is the strategy, not the execution**: decide the pipeline ("w11 chops
  willows at Draynor, w19 fishes shrimp, w20 fights cows — everyone gets fed from w19's
  surplus"), review the traces, and promote what works. That is the strategist/operator split
  RS-DayTrader uses, and it matches the tiers in `docs/AGENT-DESIGN.md`.

## Why the supply chain is worth it (concretely)

Our measured failure modes, and which role removes each:

| failure | today | with a supply chain |
| --- | --- | --- |
| death costs the axe → account is dead (happened to `w17`, `w18`, `w19`, `w02`, `bogocat`) | `repair.ts` sells spare kit for 16 gp — works only while there is spare kit | a stocked bot trades an axe; zero gold needed, instant |
| food runs out mid-session and HP caps the run (our current wall) | each bot fishes and cooks for itself (~2 min of its own playtime) | one fisher/cook bot supplies 3–4 fighters; the fighters never spend playtime on food |
| tree contention at 8+ bots ("Tree was felled by someone else") | separate spots per bot | role assignment: one bot per resource cluster, not eight on the same trees |

The economics: food is a **cost paid in playtime** on the canonical account, and playtime is
the scoreboard's tiebreak. On the local fleet it is only wall-clock. So the supply chain
matters most for the *fleet's* usable uptime and for any future multi-account experiment —
not for climbing the board with one character.

## The first experiment (cheap, and it unlocks everything)

**Axe mule.** Two bots, one item, one direction:

1. `w11` (stocked) and `w17` (axeless) both log in on the local world, adjacent in Lumbridge;
2. `w11` runs `supply.ts --to w17 --item "Bronze axe" --qty 1`;
3. verify on `w17`'s side that the axe arrived (its own `status.local.json` inventory),
4. then the supervisor on `w17` should pick `chopburn` instead of `repair`.

Success criterion is the *receiving* bot's next session passing without a repair run. If
trade turns out to be flaky (both clients must be online at the same instant), the fallback
is the current sell-and-buy path, which already works.

## Roadmap addition: the recovery runner (idea, not built)

Desired future role — a bot that answers a death: when a hero dies, its items drop on the
ground at the death tile (the engine keeps only the 3 most valuable), and they despawn.
A recovery runner would:

1. **carry the death away from the loss**: `Protect Item` (Prayer 25) keeps one extra item on
   death, so the hero's prayer level and overhead prayer management come before the run;
2. **reach the tile fast**: run energy from Agility, plus teleports (Varrock/Lumbridge/
   Falador teleport spells at 25/31/37 Magic, or an amulet of glory) instead of walking;
3. **sweep the pile**: `sdk.findGroundItem` over the death tile, oldest-first (items despawn on
   a timer), banking immediately to avoid a second death;
4. **know when not to bother**: if the death tile is in a monster den (Varrock sewers, the
   level-24 graveyard) the recovery runner is a resupply task, not a retrieval task.

Two honest caveats for planning: on the **community** server we run one account, so a recovery
runner is only possible on the **local** fleet (it needs a second character in the world); and
in 2004 a death's drops are visible to other players only after a delay, so the window is
tighter than it looks. Effort: ~4 h once a hero exists (needs Prayer 25, a teleport unlock,
and a route table per training area). Queued after the hero ladder, not before it.

## Risks / open questions

- **Synchronisation**: trade needs both bots online simultaneously, so the fleet scheduler has
  to publish a rendezvous (both run a `supply.ts` task in the same window). Our supervisor is
  single-bot; a fleet-level scheduler is a new component (the quartermaster can own it).
- **Trust**: irrelevant between our own bots; the untrusted-input surface stays closed
  (`SHOW_CHAT=false`). Do not open chat to coordinate.
- **Etiquette**: collaboration belongs on our local world. The community server is one bot
  per person; running a supply chain there is exactly the behaviour its README asks against.
- **Diminishing returns**: division of labour divides *levels* too. Since every account is
  scored on its own total level, a specialised bot levels fewer skills than a generalist.
  On the board (one account) this never applies; on the fleet it is a throughput question,
  not a score question.
