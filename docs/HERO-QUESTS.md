# Hero accounts: quest running (2026-11-28)

## Do 2004 worlds have members areas? Yes — and our bots are already members

- `server/engine/prisma/singleworld/schema.prisma:31` — `members Boolean @default(false)` on
  the account.
- `server/engine/src/server/login/LoginServer.ts:514-518` — on login, if the **world** is
  members (`NODE_MEMBERS`) and the account is not, and `autoSubscribeMembers` is set, the
  login path sets `account.members = 1` and continues. Non-members worlds reject with
  response 9 instead.
- Both of our worlds run members: `scripts/local-world.sh` (`NODE_MEMBERS=true`) and the
  community server (`fly.toml:24 NODE_MEMBERS = "true"`).

So Kandarin/Ardougne/Seers/Catherby, Karamja's members side, the Gnome Stronghold, and the
members-only quests (Plague City, Waterfall, Holy Grail, Temple of Ikov, …) are all open.
Nothing has to be unlocked — `w19`'s first login already flipped its account flag.

## Why quests are worth a dedicated bot role

The board scores **total level**, and a level costs ~2x the previous one. A quest reward is
therefore worth "levels gained in an *untouched* skill", which is the cheapest level there
is — and at 25x xp with a flattened curve, one quest can carry a skill from 1 to the mid-teens
or twenties.

`bun scripts/quests.ts [--no-req] [--json]` ranks all 40 quests with measurable rewards by
levels gained at level 1, parsed straight from `wiki/quests/*.md` (the same docs an agent
reads), so the ladder is reproducible rather than folklore.

Best rewards, all gates included:

| levels | xp | QP | quest | rewards | gates |
| --- | --- | --- | --- | --- | --- |
| +28 | 37,300 | 2 | Dragon Slayer | 18,650 Str, 18,650 Def | 32 QP, 33 Magic, kill Elvarg (83) |
| +24 | 31,750 | 5 | The Grand Tree | 11,200 Agi, 18,400 Atk, 2,150 Magic | 25 Agility, kill Black Demon (172) |
| **+22** | **27,500** | 1 | **Waterfall Quest** | 13,750 Atk, 13,750 Str | **none** |
| +21 | 26,300 | 2 | Holy Grail | 15,300 Def, 11,000 Prayer | 20 Atk, Merlin's Crystal, Black Knight Titan |
| +16 | 18,500 | 1 | Temple of Ikov | 10,500 Ranged, 8,000 Fletching | 42 Thieving, 40 Ranged |
| +14 | 17,300 | 2 | Digsite | 15,300 Mining, 2,000 Herblore | 25 Thieving, 10 Agi, 10 Herblore |
| +13 | 15,550 | 2 | Fight Arena | 12,175 Atk, 3,375 Thieving |  none |
| +10 | 12,725 | 1 | The Knight's Sword | 12,725 Smithing | 10 Mining, ice dungeon |
| +10 | 12,000 | 4 | Watch Tower | 12,000 Magic | 14 Magic/Herblore/15 Thieving/25 Agility |
| +10 | 11,500 | 2 | Tree Gnome Village | 11,500 Atk | none |

The **19 gate-free quests total +66 levels and 35 quest points** — that alone clears Dragon
Slayer's 32 QP requirement, which is the endgame prize (+28 levels for two combat skills).

## The hero ladder

**Stage 0 — no gates, no combat** (framework tests, safe): Cook's Assistant (300 Cook),
Sheep Shearer, Doric's Quest (1,300 Mining), Goblin Diplomacy, Witch's Potion, Imp Catcher,
The Restless Ghost (1,125 Prayer), Monk's Friend (2,000 WC), Gertrude's Cat, Druidic Ritual
(4 QP, needs 250 Herblore + taverley), Murder Mystery (+1 Crafting, some dialogue work).

**Stage 1 — no gates, *dangerous*** (the real prizes): Waterfall (+22), Fight Arena (+13),
Tree Gnome Village (+10), Witch's House (+6, 4 QP), Vampire Slayer (+5), Plague City (+2,
1 QP). All of these can kill a level-3 account; each needs food and a route.

**Stage 2 — light gates**: The Knight's Sword (10 Mining), Hazeel Cult, Digsite (25 Thieving
/10 Agi/10 Herblore), Temple of Ikov (42 Thieving/40 Ranged — Thieving is one of the
fastest skills, so this is a real target).

**Stage 3 — endgame**: Dragon Slayer (32 QP, 33 Magic), The Grand Tree (25 Agility, a
level-172 demon), Holy Grail (Merlin's Crystal first).

## What a hero quest needs from the rest of the hivemind

Quests are **item-gated**, not just skill-gated, which is where collaboration pays:

| quest | items | who supplies them |
| --- | --- | --- |
| Waterfall | rope, 6x air/6x water/6x earth runes, food | worker bot buys runes/rope in a shop run; fisher/cook supplies food |
| Witch's House | (none, but a level-53-ish fight) | combat-trained hero, food from the supply chain |
| Knight's Sword | 2 iron bars, blurite ore (ice dungeon) | miner/smelter worker |
| Digsite | trowel, specimen jar, panning tray, cup of tea | shop runner (digsite exam centre) |
| Druidic Ritual | raw bear/beef/chicken/rat meat | combat/fishing worker |

So the fleet split is: **heroes take bounded, verifiable quest runs; workers keep the hero in
items.** The quartermaster from `docs/COLLABORATION.md` already reads every bot's inventory,
which is exactly the input needed to decide "who fetches the rope".

## The technical gap: there is no quest state in `BotWorldState`

`docs/AGENT-DESIGN.md` §1 verified that the SDK exposes no quest fields (no journal, no quest
points, no stage). A hero program therefore has to:

1. **keep its own progress ledger** — `bots/<bot>/quests.json`, keyed by quest id:
   `{ "waterfall": { "stage": 4, "evidence": "…", "at": "…" } }`;
2. **verify each step by effect**, not by intent: item gained with the right count, xp delta
   in the rewarded skill at the end, a dialog branch observed, quest-point interface text;
3. **resume rather than replay** — a crashed run restarts at the recorded stage, and the
   supervisor treats a quest as a task with a target ("waterfall complete") and a bounded
   session budget.

This is the same discipline the rest of the stack already uses (positive evidence, per-run
status, no claim without a delta), applied to a domain where the only oracle is the reward.

## Field notes from the first quest run (2026-11-28)

`bots/_template/quest_cooks.ts` + `bots/_template/quest-lib.ts` are the framework
(`bots/<bot>/quests.json` holds the resumable stage ledger). What the first real run proved,
and what it found out the hard way:

| step | result |
| --- | --- |
| talk to the Cook, accept the quest | ✅ works — multi-page dialog, option preference (`What's wrong?` → `Yes, I'll help you.`) |
| bucket of milk | ✅ works — **item-on-NPC** (`use bucket on Cow`). Worth recording: this content's cow is named `Cow`, and grepping the unpacked npc config for a `Milk` option returns nothing, which made me wrongly conclude the step was unimplementable. The live interaction accepts the bucket. **Lesson: verify the interaction, not the config.** |
| egg | eggs and chickens are at **(3220-3240, 3290-3300)** — the wiki's "northeast of Lumbridge" note is roughly 40 tiles off on this map; the scout found them |
| wheat | field at **(3205-3230, 3340-3355)**; **dark wizards (level 20+) patrol the north edge** — a real hazard for a 10 HP account |
| windmill / hopper / bin | ~~not found~~ **resolved** — it was on L2 inside the scanned box; see "Both stage-0 quests complete" below |
| hand-in | not reached |

Consequence for the ladder: Cook's Assistant is a *bad* first quest on this build — not because
of the milk (that works) but because the flour step needs an unfound multi-floor windmill and
a wheat field guarded by dark wizards. The cheapest *completable* first heroes are:

- **Fight Arena** (+13 levels): **no items at all**, only fights — pick it once the account can
  survive a level-20ish opponent (our `combat.ts` gets HP to 25-30 quickly).
- **Tree Gnome Village** (+10 levels): needs **6 normal logs** — we can chop those ourselves,
  no shop, no windmill.
- **Vampire Slayer** (+5): beer, garlic (Morgan's cupboard), stake + hammer (Dr. Harlow) — all
  obtainable, one weak boss.

## Implementation plan

| step | what | verify | effort |
| --- | --- | --- | --- |
| 1 | `quest-lib.ts`: talk/confirm/buy/walk helpers + `quests.json` ledger + reward verifier | a no-op quest run writes and re-reads the ledger | 1 h |
| 2 | ◐ **Cook's Assistant** — framework + 3 of 5 stages verified (accept, milk, egg field located); blocked on the unfound windmill, and the wheat field is wizard-guarded | 300 Cooking xp observed + 1 QP | 2 h done, 1 h left |
| 2b | **Tree Gnome Village** or **Fight Arena** as the first *completable* hero quest | reward xp observed | 2-3 h |
| 3 | **Waterfall Quest** — the first real prize: prep items (rope/runes/food), dungeon route, 2 gems for the statue | +13,750 Atk and Str observed, ledger stage = done | 3 h |
| 4 | `Doric's Quest`, `Monk's Friend`, `Restless Ghost` — cheap xp/QP to build the 32 QP pool | xp deltas per quest | 2 h |
| 5 | Quartermaster rule: "hero needs item X" → worker task | a hero run that never stalls for an item | 2 h |

Steps 1–2 are the framework check (no combat, no danger), step 3 is the payoff, step 4 is
the QP ladder, step 5 is where the hivemind starts paying for itself.

The first three quests are **T2 work** (an agent reads the wiki, discovers the dialog paths,
records a trace) and then get promoted to T1 programs — exactly the ladder in
`docs/AGENT-DESIGN.md`, and the reason the ledger records stages: a quest only promotes once
the promoted script reproduces it from a fresh session.

## Quest state is now observable (upstream #74 ported 2026-11-28)

`BotWorldState` gained `quests: [{ name, status: 'not_started' | 'in_progress' | 'complete' }]`
and `questPoints`, read from the quest journal tab's line colours plus varp 101. The PR was
marked CONFLICTING only because it predated newer main; the conflicts were two "both sides
added fields" cases, resolved by keeping both. Its 22 tests (including a lite test that drives
real IF_SETCOLOUR/VARP_SMALL packets against the interface archive) pass here.

Live check on the local world: 68 quests in tab order, `Cook's Assistant: in_progress`,
`The Restless Ghost: not_started`, `questPoints: 0` — an independent confirmation of what our
ledger recorded, which is exactly why it matters.

`quest-lib.ts` now exposes `questState(sdk, name)` / `questPoints(sdk)`. The journal is the
authority on whether a quest is started or complete; the per-quest ledger stays for sub-step
resume, because the journal cannot see "got the egg, still needs flour".

**It immediately earned its keep**: the ghost quest's Aereck step *looks* like it works in the
dialog transcript ("I'm looking for a quest!" is clicked) but the journal still says
`not_started`, so that step is not actually taking effect. Before this port, that failure would
have been invisible.

## The quest-dialog bug that blocked every hero (root-caused 2026-11-28)

Both hero quests stalled at their first question. The cause was not the scripts:

| path | result |
| --- | --- |
| `sdk.sendClickDialog(3)` (raw index) | **`Failed to click dialog option`** — option index 3+ is rejected by the lite client |
| `sdk.clickDialogByText(/…/)` (guarded: page id + component id) | **works**, and it flipped `The Restless Ghost` to `in_progress` on the first try |

Every real quest branch we needed lives at option 3 of a `p_choice3`: Aereck's
"I'm looking for a quest!", Urhney's "Father Aereck sent me to talk to you." and
"I've lost the amulet.". The joke branches ("Well, that's friendly.", "I've come to
repossess your house.") are options 1–2 and always worked, which is what made it look like a
dialog-content problem rather than an index problem.

`bots/_template/quest-lib.ts` now always uses the guarded click (`clickDialogText()`), retries
`stale_dialog` on the same intent instead of advancing, and only uses the bare RESUME for
"Click here to continue" pages. Two supporting fixes: `hasItem()` counts **equipment** as well
as inventory (the amulet is worn; an inventory-only check reported it missing and made the bot
re-run a conversation that no longer offered it), and advancing a stage clears any earlier
`blocked` flag.

Instrument that found it: `bots/_template/dialog_probe.ts` — prints every page's options with
their indices, the click result, and the quest journal status before/after.

**State after the fix:** The Restless Ghost is `in_progress` with the ghostspeak amulet
obtained and worn, coffin opened, ghost spoken to, and the ladder descended into the Wizard's
Tower basement (3104, 9576). Remaining: locate the `ghostskull` — it is a map-placed object with
no spawning script, so it has to be found in the basement rooms beyond the first door (the altar
slab loc exists; the skull was not in the entry room).

## Both stage-0 quests complete — and how the next one should be written (2026-11-28, late)

**Result.** `quest_cooks.ts` and `quest_ghost.ts` each complete from a **fresh account in one
session** (`w23` Cook's Assistant, `w22` Restless Ghost, ledger `attempts: 1`, ~3 min each),
confirmed by three independent oracles: the journal reads `complete`, quest points move, and
the reward xp lands (Cooking +7,500 = 300×25, Prayer +28,125 = 1,125×25 — this world runs
`xpRate: 25`). `w21` finished both too, resuming from its old partial state.

**What unblocked them was not more scouting — it was reading data already in the repo.**
Both "blockers" in the table above were answered by `server/content` in seconds:

| blocker | what we believed | what the data says |
| --- | --- | --- |
| the windmill | not in (3150-3245, 3290-3370) | hopper `hopper_lumbridge` at **(3166,3307) L2**, controls (3166,3305) L2, flour bin (3166,3307) **L0**, ladder chain at (3164,3307) L0→L1→L2. Inside the scanned box, two floors up. Wheat is right outside at (3160,3300) — not the wizard-guarded field |
| the skull | "search the altar" somewhere in the basement | `ghostskull` is a **map-placed ground item** at **(3120,9567) L0**, `[opobj3,ghostskull]` = Take, 16 tiles from the basement ladder. Taking it below stage 3 only says "That skull looks scary"; at stage 3 it spawns a level-13 skeleton (we climb out instead of fighting at 10 HP) |
| the "altar" | a separate loc | it is the **opened coffin**: `shutghostcoffin` → `loc_change(restless_ghost_altar)` for 300 ticks. Skull-on-shut-coffin says "Maybe I should open it first" |
| Aereck / ghost dialog | keyword scoring | exact branches: Aereck `"I'm looking for a quest!"`; Urhney `"Father Aereck sent me…"` → `"He's got a ghost haunting…"`; ghost `"Yep, now tell me what the problem is."` (the only branch that sets `spoken_ghost`). Keyword scoring had `no` in `prefer`, which matches the ghost's dead-end `"No, you sound like you're speaking nonsense"` |
| milk | "unimplementable" | cows offer `Milk` (PR #118). The stale block message is gone |

### The recipe (do this for every new quest)

1. **Read the quest's rs2** (`server/content/scripts/quests/quest_<id>/` plus the NPCs' area
   scripts): the varp stages (`*.constant`), each `~p_choiceN(...)` on the path, what each op
   does, what spawns (`npc_add`), what changes (`loc_change`). Write the stage list *from
   the varp*, not from the wiki.
2. **Resolve every map-placed target** with `bun scripts/world-index.ts` (or `placed()` in
   code): coords **and floor**. Only script-spawned NPCs and moving animals need live search.
3. **Write the program with the index helpers** in `quest-lib.ts`:
   `placed()` → `goTo()` / `useLoc()` / `useItemOnLocAt()` / `climb()` (proves the floor
   changed; retries a dropped click) / `talkPath()` (exact option strings; waits for the page
   to change; stops on an unplanned choice instead of guessing) / `messagesSince()` (a
   cursor over game messages — the server's own account of what an op did).
4. **Gate steps on observable state** — inventory for items, journal for started/complete,
   floor for position — and use the ledger for evidence/resume only. Stage-number gates went
   wrong both ways.
5. **Prove it on a fresh account in one session** before calling it done (the promotion rule
   in `AGENT-DESIGN.md`). Resume-only success hides first-run bugs: `talkPath` passed on a
   resumed bot and failed on a fresh one.

### Things the SDK does that will bite the next quest

- **Published state lags an action by 1+ ticks** — dialog pages, loc swaps (`loc_change`),
  messages. Wait for the *changed* thing (`waitForNewPage`, "coffin shows Close", message
  cursor), never re-read immediately and never sleep a fixed count.
- **A click during a previous action's animation/arrive-delay is dropped silently** (ladder
  right after the hopper controls, controls right after the grain). Retry on the absence of
  the effect.
- **`bot.interactLoc` can report `success:false` ("Nothing happened") when the effect did
  land** (flour bin: pot filled). Judge by inventory/messages.
- **`gameMessages` is a capped buffer** — index-based "new since" marks break once it
  fills; key on `observationId`.

### Next quests (unchanged ranking, now cheaper to build)

Waterfall Quest is the prize (two skills to ~73 — see the stage map above) but it is gated on
banking + the raft/Hudon sequence + a rune puzzle, so it is a multi-session build; Fight Arena
(+13, combat) and Tree Gnome Village (+10, 6 logs) are the cheaper next rungs;
Doric's Quest / Sheep Shearer / Imp Catcher are stage-0 QP fillers that should each be
~1 hour with the recipe above. Waterfall (+22) is the first real prize.

## Quests as supervisor tasks (2026-11-28, #2)

Quests are now plan entries, so the fleet climbs the ladder unattended. The shape:

```jsonc
{
  "id": "quest:cooks_assistant",
  "program": "quest_cooks.ts",
  "priority": "quest",
  "quest": "Cook's Assistant",                 // journal name (substring, case-insensitive)
  "reward_xp": { "Cooking": 300 },              // wiki units, as scripts/quests.ts prints them
  "preconditions": ["quest_not_complete:Cook's Assistant"],
  "duration_ms": 240000
}
```

Four things make it work, and each fixed a way the old setup was wrong:

1. **The journal is the effect, not the xp.** `status.<world>.json` now carries `quests`,
   `questPoints` and `equipment` (`sdk/observe.ts`), captured from the journal tab the client
   already publishes. A quest session PASSes when the journal says `complete`; a journal that
   says otherwise refutes a green batch and the session is `ABORTED`. With **no** journal in the
   status file the xp reward is the fallback evidence — absence of telemetry may not select a
   negative claim. A journal that *is* present but does not list the name is a plan typo and
   refutes the quest (`aborted: incomplete`), not "unknown" — the journal lists every quest.
2. **A completed quest never reruns.** Two independent guards: the declared precondition
   `quest_not_complete:<name>`, and an implicit journal check in `selectTask` (so a plan without
   the precondition still cannot re-attempt a done quest).
3. **Ranking is levels-per-tick, like training.** `reward_xp` is quoted the way the wiki and
   `scripts/quests.ts` quote it (1x units), and the supervisor converts with
   `plan.xp_rate`: `levels = level(xp + wikiXp * 10 * xpRate) - level(xp)` summed over the
   rewarded skills, cost = median ticks of that task's recorded sessions. The `* 10` is not a
   fudge: the engine sends experience as `exp / 10` (`UpdateStatEncoder.ts:12`), so every xp
   number in the wiki, the SDK and this repo's docs is server-xp ÷ 10. Without the conversion
   Cook's Assistant looks like 300 xp (level 1) instead of 75,000 (Cooking 1 → 28) on this
   world's `xpRate: 25`. Unmeasured quests score highest (explore first), and quests skip the
   degeneracy floor — a one-off is not degenerate for being slow. Both sides of that formula must
   be in server units: `status.xp` is client units, so the current xp is multiplied by 10 as well,
   or a quest in an already-trained skill looks 3x more valuable than it is. A quest that keeps
   aborting has its score halved per abort, so a cheap-but-failing quest cannot outrank training
   forever.
4. **Preconditions are only as good as the file they are read from.** That file is written only
   by funded, recorded runs, so fleet runs and manual sessions leave it stale (#5). Past
   `max_status_age_s` (default 1800) state-dependent preconditions are treated as unknown, and
   the supervisor spends one session on `probe.ts` (login, publish state, logout) instead of a
   login on a task that cannot work. `--dry-run` prints the age of the file it decided on.

**Acceptance run** (`w06`, total level 30 → 167, five sessions, no operator input):

```
session 1/5: probe (probe.ts)                    [status no status file - STALE]
  PASS probe: 0 xp over 0 ticks
  skip repair: missing_axe: axe held
session 2/5: quest:cooks_assistant (quest_cooks.ts) [status 9s old]
  PASS quest:cooks_assistant: 7500 xp over 596 ticks (12.6 xp/tick), +29 levels
session 3/5: quest:restless_ghost (quest_ghost.ts)  [status 9s old]
  PASS quest:restless_ghost: 28125 xp over 1053 ticks (26.7 xp/tick), +46 levels
session 4/5: chopburn (chopburn.ts)                 [status 9s old]
  PASS chopburn: 21000 xp over 730 ticks (28.8 xp/tick), +64 levels
session 5/5: chopburn (chopburn.ts)                 FAIL stall (inventory full - see below)
```

Rerun: `--dry-run` selects `chopburn` only; the journal reads `Cook's Assistant: complete`,
`The Restless Ghost: complete`, quest points 2. Next rungs (unchanged ranking): Tree Gnome
Village (+10) and Fight Arena (+13), then the stage-0 fillers.

`chopburn.ts` has no drop-on-full branch (found twice now): with a 28/28 pack it spends a whole
session on one chop and the stall guard ends it. `woodcut.ts` has the branch; port it before
running chopburn on a full pack.

## Waterfall Quest — stage map from the server scripts (2026-11-29)

Read of `server/content/scripts/quests/quest_waterfall/**` before writing a program, because this
is the highest-value quest in the game here and the one with the most hidden gates.

**Reward** (`quest_waterfall.rs2:491-492`): `stat_advance(attack, 137500)` +
`stat_advance(strength, 137500)` — at `xpRate: 25` that is 343,750 client xp in **each** of Attack
and Strength, i.e. both from level 1 to ~73, for one quest.

**Stages** (`configs/quest_waterfall.constant`, varp `%waterfall_quest`):

| stage | meaning | what advances it |
| --- | --- | --- |
| 1 | started | Almera, choice **2** ("How can I help?") — `p_choice2`, so it is option 2 of two |
| 2 | spoke to Hudon | Hudon refuses unless the player is **in zone 0_39_54 (14,20)-(18,25)** — "Hudon can't hear you because of the noise of the waterfall \\| Perhaps the acoustics would be better from that island?" That zone is the island, i.e. the raft/rope sequence |
| 3 | opened the book on Baxtorian | reading the book |
| 4 | entered Glarial's tomb | use the **pebble** on Glarial's tombstone, then the slab slides back and teleports the player to 0_39_153_58_52 |
| 5 | entered the waterfall | needs **Glarial's amulet equipped** |
| 6 | entered the puzzle room | — |
| 8 | placed the amulet on the statue | — |
| 10 | poured the ashes, took the treasure | quest complete |

**The gate that shaped this session.** `waterfall_can_enter_glarials_tomb()` refuses entry if the
player carries **any** weapon, armour, cape, shield, tool (knife, needle, thread), rune, arrow,
bow, log, leather or clue — in the inventory *or* worn. A working bot carries an axe, a knife, a
pickaxe, a tinderbox and runes; every one of them blocks the tomb. So the quest is gated on a
**banking** primitive that did not exist — now it does (`bots/_template/bank.ts`, verified:
deposited 425 items, pack empty, withdrawals whitelisted).

**Puzzle room** (`waterfall_pillars.rs2`): six pillars at `0_40_154 (2,54) (2,56) (2,58) (9,54)
(9,56) (9,58)`, each accepting an air, earth or water rune via *use rune on pillar*. Progress is
18 bits in `%pillar_waterfall_quest` — 3 runes × 6 pillars — so the correct assignment is a
brute-forceable 3^6 = 729 states against an observable (the door), not something to guess from the
wiki.

**Failure mode**: the whirlpool/chalice path can wash the player downstream
(`p_teleport(^waterfall_fail_coord)` = 0_39_53_31_21), so step verification must be
"where am I now", not "did the click succeed".

**Ordering of work left**: (1) banking ✓, (2) raft/rope to the island + Hudon ✓ (measured
below), (3) the waterfall ledge + Golrie/pebble, (4) book, (5) tomb with an empty pack + pillars,
(6) amulet/statue/urn/chalice.

### What is measured so far (2026-11-30, `w24`/`w06`)

| step | result |
| --- | --- |
| Almera (2522,3498) | ✅ journal `not_started` → `in_progress`. The choosing page is `p_choice2`: **option 2 "How can I help?"** |
| Board the raft (2509,3493) | ✅ teleports to **(2512,3481)** — inside Hudon's zone — and at stage 1 **force-runs the Hudon dialogue** (`[oploc1,lograft_waterfall_quest]`). No need to talk to him separately |
| Hudon talk from the zone | ✗ `sendInteractNpc` returns `unrouted` — he stands at (2511,3484), **3 tiles outside** the zone's south edge (3481). The forced dialogue on the raft is the intended path |
| Rope | **buy it** — the map-placed "Rope" objects the index lists are scenery with no ops (pickup fails at all four spawns). Khazard General Store (2641,3171) stocks 30 at 25 gp; `lathas_shopkeeper` (2514,3385) is nearer |
| Throwing the rope | ✅ stand **exactly 8 tiles south of the rock** (2512,3476) and dispatch `sendUseItemOnLoc(itemSlot, 2512, 3468, 1996)`: `bot.useItemOnLoc` correctly refuses (`cant_reach` — the river is unroutable), while the raw dispatch lands the player on the rock at **(2513,3468)** = `forcemove(movecoord($rock_coord, 1, 0, 0))` |
| Dead tree (2512,3465) "Climb" | ✗ **fail path** — tumbles the player over the waterfall to `0_39_53_31_21` = **(2527,3413)** |
| Rockslide / Overhanging rock | ✗ inert: dispatch `unrouted`, no op registered, no movement |
| Waterfall ledge doors (2510-2512,3464) | **not yet tried** — the next thing: `Open`, then walk north onto the ledge behind the waterfall |
| Barrel (2512,3463) L1 "Get in" | not yet tried (the script's `barrel_waterfall_quest` handler sends the player to the fail coord) |

### The full chain, from the scripts (2026-11-30)

Each link below is a line in `quest_waterfall.rs2` / `golrie.rs2`, not a wiki claim:

| step | loc / NPC | what it does |
| --- | --- | --- |
| 1 | Almera (2522,3498) | stage 1, `p_choice2` option 2 |
| 2 | log raft (2509,3493) | teleport to (2512,3481) + forced Hudon dialogue → stage 2 |
| 3 | bookcase (2520,3426) **L1** | `Search` → Book on Baxtorian; reading it (`opheld1`) → stage 3 |
| 4 | **Golrie** (2515,9575) | talking yields **Glarial's pebble**, and takes the large key if you have it (`golrie.rs2:10-20`) |
| 5 | crate (2548,9565) → gate (2515,9575) | crate `Search` gives the large key; the gate is locked from outside until you have the pebble |
| 6 | tombstone (2558,3444) | **use the pebble** with an EMPTY pack → teleport into Glarial's tomb |
| 7 | coffin `glarials_tomb` | `Search` → **urn full of ashes** |
| 8 | chest `glarials_chest_closed` → `open` | `Open` then `Search` → **Glarial's amulet** |
| 9 | ledge door (2510-2512,3464) | `Open` **with the amulet** (worn or carried) → teleport to the puzzle room; without it you are flushed back over the waterfall |
| 10 | six pillars (2562,9910-9914) | *use* air/earth/water runes on each; 18 bits in `%pillar_waterfall_quest` |
| 11 | statue of Baxtorian (2566,9916) | use the amulet on it → stage 8 |
| 12 | chalice `baxtorian_chalice` | use the **urn full** on it → stage 10, quest complete, `stat_advance(attack, 137500)` + `(strength, 137500)` |

**Glarial's tomb, measured 2026-11-30.5 (`w06`):** use the pebble on the Tombstone of Glarial
(2558,3444) with a **peaceful pack** (`waterfall_can_enter_glarials_tomb` refuses a weapon, armour,
cape, shield, rune, arrow, bow, log, knife, needle, thread, leather or clue — carried *or* worn;
`bank.ts KEEP="Glarial's pebble,Shrimps,Anchovies"` is the tool) → "The stone slab slides back
revealing a ladder down" → **(2554,9844)**. Inside: the closed chest `#1994` at (2530,9844)
`Open` then `Search` → **Glarial's amulet**; the coffin "Tomb of glarial" `#1993` at (2542,9811)
`Search` → **Glarial's urn**. Both obtained.

**The tomb is a third combat room** — the landing tile publishes a zombie, a moss giant, a skeleton
and two goblins within 6 tiles — and the first attempt died *standing over the opened chest* after
taking the coffin detour first. **Do the chest first.** More important than any ordering tweak:
`w06` could not survive these rooms at HP 34 / Strength 1 / Defence 1 and died three times losing
the quest items; ten minutes of `combat.ts COMBAT_PUMP=strength` (HP 34 → 49, Strength 1 → 59,
13.6 xp/tick) made the identical program run clean. **Capability is a precondition for the dungeon
legs, not a variable to tune around.**

Two instrument notes: missing an item at the end of a session is not proof it never arrived (the
coffin's urn showed up at the start of the next session — the published-state lag outlived the
session boundary), and cooked-food detection is a whitelist that must include `anchovies`.

### Waterfall Quest — COMPLETE on `w06`, 2026-11-30

**Reward observed:** journal `complete`, **Attack 49 → 90, Strength 59 → 86** (`stat_advance(attack,
137500)` + `(strength, 137500)` at `xpRate: 25` = 343,750 client xp in each), plus 2 diamonds, 2 gold
bars, 40 mithril seeds and 3 quest points. One account, one afternoon: the whole chain from
scratch (stages 1-5 earlier in the day, the puzzle room at the end).

**The puzzle room is not a search.** `waterfall_pillars.rs2` sets one bit per *(pillar, rune type)*
and the statue only opens at `getbit_range(%pillar_waterfall_quest, 1, 18) = 2^18 - 1`
(`quest_waterfall.rs2:417`) — so **all 18 pairs**: six pillars × air, water and earth, 18 runes,
not "3^6 = 729 states to brute-force". Re-placing a pair answers "You remember putting that type of
rune there." and costs nothing, which makes the loop idempotent and safe to re-run.

**The measured sequence** (`waterfall.ts STAGE=enter` then `STAGE=pillars`, `w06`):

| step | evidence |
| --- | --- |
| raft (2509,3493) | → (2512,3481), inside zone 0_39_54_14_20..18_25 |
| rope on the crossing rock (2512,3468) | **only from exactly 8 tiles south** — stand at (2512,3476); the raft lands 13 tiles out and the client answers "I can't reach that!" without ever reaching the handler |
| rope on the dead tree (2512,3465) | → the ledge (2511,3463) |
| ledge door (2511,3464) | with the amulet carried: "You walk through the door." → interior **(2575,9861)** |
| crate `#1999` (2589,9888) | "and find a large key" (item is **A key**) |
| key on door `#2002` (2568,9893), then `#2002` (2566,9901) | "You open the door and walk through" ×2 → the pillar room |
| 18 rune placements on pillars `#2004` (2562/2569, 9910/9912/9914) | "You place the rune on the stand. / The rune stone disappears in a puff of smoke." |
| amulet on Statue of Glarial `#2006` (2565,9916) | "The ground raises up before you!" → teleport (2603,9914), amulet consumed |
| urn on Chalice of Eternity `#2014` (2603,9910) | "You carefully pour the ashes… as you remove the Treasure of Baxtorian" → journal `complete` |

**Six traps, each one a session:**

1. **The name is not the identity.** The reward item is `A key`, the crate message says "large key",
   and the room holds 25 generic crates — `findNearbyLoc(/^crate$/)` picked one and answered the
   *generic* handler's "You search the crate but find nothing." Dispatch by **coordinate + loc id**.
2. **`recentMessages(n)` cannot judge an effect.** Reading the last two messages matches the
   *previous* pillar's success text, so a silent no-op counts as placed — that is how one water
   rune "landed" three runs in a row without being consumed. Use `messagesSince()` (a cursor) plus
   the inventory delta.
3. **A gate has two sides**, and so does a door: the first `baxtorian_door_2` is at z 9893 and
   `[oploc1]` refuses below z 9895, so the key is mandatory there; the second (z 9901) opens with
   the key from the north side. The key is not consumed.
4. **Rope throws have a range.** The handler force-walks the player to 8 tiles south of the rock
   itself, so a dispatch from 13 tiles out is refused by the client before the server sees it.
5. **The room is a fire-giant camp** (5 × level 86, 111 HP, plus `giantskeleton`s by the crate). The
   route to the crate is giant-free; the route from the crate back to the doors is not. Walk it
   waypoint by waypoint, eat *before* each leg, and abort rather than fight.
6. **Hitpoints regenerate only while logged in** — `[timer,health_regen]` = 1 HP per 100 ticks
   (`stat.rs2:59`), which on this 100 ms-tick world is **1 HP per 10 s, measured: 12 → 49 in 370 s**.
   `bots/_template/regen.ts` is the answer to a bad fight; logging out preserves the wound.

Also: dying inside the waterfall loses the amulet, the urn and the runes (only the three priciest
items survive), which costs a Golrie run + a tomb run + a supplies run to recover — budget for it,
and do the dungeon in one session at full HP with food.

### The route, from the local wiki (`wiki/quests/waterfall-quest.md`)

I spent a session probing locs for the dungeon entrance while the answer sat in the repo's own
wiki. Read it first next time:

1. Almera → 2. raft, talk Hudon → 3. **rope on the rock** to cross, *then* **rope on the dead
tree** to swing across (its op1 "Climb" is the fail path) → 4. **the barrel** washes you
downstream to Hadley's house (the "fail" teleport is the intended route) → 5. **bookcase upstairs
in Hadley's house** (2520,3426 L1) → Book on Baxtorian, read it → 6. **Tree Gnome Village maze →
dungeon cave entrance** → 7. search **crates** for the key, rescue the imprisoned gnome →
8. the gnome gives **Glarial's pebble** → 9. **tombstone** (no weapons/armour/runes) → **amulet +
urn** → 10. back to the waterfall, **equip the amulet**, raft again, rope on the rock, **enter the
waterfall door** → 11. crate inside → key → 12. past the **Fire Giants** → 13. 6 air + 6 water +
6 earth runes on the 6 pillars → 14. amulet on the statue → 15. urn on the **Chalice of Eternity**
= complete.

Measured against that route so far: Almera ✓, raft + forced Hudon dialogue ✓, rope-on-rock ✓
(lands on the rock at 2513,3468), stairs to L1 ✓, bookcase search ✓ (**the book arrives a tick
after the message** — the inventory dump right after showed nothing, the next login showed
`Book on baxtorian` in the pack). My earlier "Golrie is reachable only via the tomb" reading was
wrong: he is in the **Tree Gnome Village** cave.

**The one gate still unmeasured — RESOLVED 2026-11-30.4, see "The maze is not a maze" below: the
cellar ladder at (2533,3155).** How a first-time player reaches Golrie: The rock crossing lands
on the rock (2513,3468); the dead tree is the fail path; rockslide and overhanging rock are inert;
the ledge door needs the amulet, which comes *from the tomb*, which needs the pebble, which Golrie
gives. So there is an entrance we have not found yet — candidates are the `baxtorian_door`
(`oploc1` teleports to 0_39_54_15_7 = (2511,3471)), the barrel at (2512,3463) L1, or a route
through the tomb itself (the tomb teleport target decodes to ~(2554,9844), and Golrie sits at
(2515,9575) — the same basement, ~270 tiles away).

**Gnome cave located (steps 6-8, measured 2026-11-30):** the entrance is
`Hollowed rock [gnome_caveentrance#194] ops=Enter` at **(2408,3417)** — found by arithmetic, not
scouting: the interior `gnome_caveladder` sits at (2409,9818), and 9818 − 6400 (the basement
offset) = 3418. Two routing facts came out of trying to walk there:

- `walkTo` cannot cross floors: from upstairs in Hadley's house it reports "destination
  unreachable ... may be underground or on a different plane". Climb down first.
- from the village side the path stops **6 tiles short at (2407,3411)** — "the rest is unroutable
  (locked door or separate room?)" — with a **Gnome guard** at (2412,3417). The hollowed rock is
  inside the village's gated area, i.e. the wiki's "navigate the maze" step is a real gate and not
  flavour text.

**The cave entrance is a telejump, and adjacency is still required (measured 2026-11-30.2):**
`[oploc1,gnome_caveentrance]` is literally `p_telejump(0_37_153_41_27)` =
**(2409,9819)** — the cave floor where the `gnome_caveladder` stands. The handler checks nothing,
but the **client does**: a raw dispatch from 6 tiles away comes back
`unrouted - ap-range attempt` and the player does not move. So the rock must be reached on foot,
and it is enclosed by the village's hedge maze: six approach tiles all failed to path from
(2407,3411), with a **Gnome guard** standing at (2411,3416) — the maze gate. Next step is therefore
the maze route itself, entered where that guard stands.

**The maze is a spiral, and tile probing does not solve it (measured 2026-11-30.3):** six approach
tiles, three routes around the hedge block, and **walking south at every x from 2396 to 2426** all
failed — not one leg got past z≈3412, so the player is confined to a corridor at z 3408-3411 and the
rock sits in a different free region ~6 tiles south. The instrument is wrong, not the coordinates:
we own the collision data (`server/content/maps`, `sdk/pathfinding.ts`, the engine's collision
module), so an offline BFS gives the waypoint list for any maze in one command. Filed as #29.

**The maze is not a maze, and the rock is not the way in (settled 2026-11-30.4, #29).** The
collision map answers what three sessions of tile probing could not: the Tree Gnome Village
interior — everything south of the hedge line at z≈3412, 10,869 tiles including the gates at
(2380-2384, 3425-3437) and the hollowed rock — has **no walkable adjacency to the open world at
all**. Not "a route we have not found": zero tiles shared with the mainland region, and no loc
with a movement op on the seam (the seam carries one loc, a flax plant). The corridor the bot was
stuck in is the *mainland* side of that hedge; `walkTo`'s "six tiles short" was correct and
telling the truth.

The snapshot is not stale either: `sdk/collision-data.json` was fetched from the community server
on 2026-11-07, and the local world's own `/api/exportCollision` agrees with it on every tile except
six on level 3 elsewhere. Both worlds say the same thing.

So the entrance is an op, not a walk, and the world index says which one. **Glarial's pebble comes
from Golrie's chamber, entered by the cellar ladder `ladder_cellar#1754` at (2533,3155)**
(`Climb-down` → `+6400` in z, `ladders.rs2:83-85`) which lands at (2533,9555), 35 tiles from
Golrie (2515,9581). Measured end to end on `w06` 2026-11-30:

| step | evidence |
| --- | --- |
| surface walk to the ladder | `walkRoute` 141 waypoints from Lumbridge to (2533,3156), no combat |
| `Climb-down` | L0 (2533,3156) → L0 (2533,9556) |
| crate `golrie_crate_waterfall_quest#1990` (2548,9565) | "You search the crate / and find a large key" — but the *item is named "A key"* |
| gate `golrie_gate_waterfall_quest#1991` (2515,9575) | from the north side: "The gate is locked."; one tile further out: "The key fits the gate / You open the gate and walk through" |
| Golrie `golrie_waterfall_quest#306` (2515,9581) | dialogue runs, "You give Golrie the key.", **`Glarial's pebble` in the pack** |

Three traps in that table, all of them the repo's recurring failure shape:

- **The item is not the message.** The crate says "large key"; the obj config
  (`quest_waterfall/configs/*.obj:17`) names it **A key**. A `/large key/i` inventory test never
  matched, so the program re-searched the crate for twelve rounds while the hobgoblins ate a
  34-HP account to zero. Message evidence and inventory evidence have to be checked separately.
- **A 3x3 loc has more than one side.** Using the key from (2515,9575) answered "locked"; the same
  key from (2515,9576) worked. Try both sides before concluding a gate is impassable.
- **The chamber is a combat dungeon.** Nine hobgoblins (level 28) ring the ladder and the gate,
  zombies and giant bats ring the crate (`bun scripts/world-index.ts '.*' --type npc --near
  2520,9570 --radius 45`). `w24` died there on the first attempt. Go in with cooked food, eat
  above 60%, and only fight below 40% — it is a smash-and-grab, not a grind.

**Book read (step 5b, measured 2026-11-30):** `opheld1` on `Book on baxtorian` dispatches and
`waterfall.ts STAGE=readbook` clicks through the pages — the stage-3 varp is server-side and not
readable from the client, so the *observable* check is indirect: the L1 bookcase then answers
"you find nothing of interest" instead of handing over a second book.

**Rune provisioning for step 13** (measured 2026-11-30): `w06` had **Air 25 / Water 6 / Earth 4
already in the bank** — banking is the cheap answer, not a shop trip. `Betty` (3012,3259, Port
Sarim) and `Aubury` (3253,3402, Varrock) both trade runes if a bot genuinely has none; a first
attempt where `walkTo` silently failed reported "Betty not found near Port Sarim", so the walk
result must be checked before concluding the NPC is missing.

**Not stranded — swimming out is always available.** An earlier note in this doc called a bot that
boards the raft without a rope "stranded". That was wrong on two counts:

- logging out does not help (position persists, `PlayerLoading.ts:75`), but
- the crossing rock's op1 **"Swim to"** drowns the player and washes them ashore at
  `^waterfall_fail_coord` = **(2527,3413)** — the mainland — for 8 HP. Measured on `w06`:
  `{"from":{"x":2512,"z":3476},"to":{"x":2527,"z":3413}}`.

So the island is a *soft* trap: any session can leave it in one click, at the price of 8 HP. The
program still buys a rope first (`ensureRope()`) because that is the quest path, and
`STAGE=escape` exists as the recovery action.

### Reproduced on other accounts — `scripts/waterfall-run.sh`

`w06` finishing the quest proved the stages work. It proved nothing about whether they are
*reproducible*, so the whole chain became one command:

```bash
scripts/waterfall-run.sh w24            # prep + every stage, stop at the first failure
FROM=tomb SKIP_BANK=1 DROP=Longbow scripts/waterfall-run.sh w24   # resume mid-chain
```

It runs prep (net -> food -> combat -> gold), then start -> raft -> escape -> book -> supplies ->
food -> golrie -> tomb -> surface -> supplies(runes) -> enter -> pillars, verifying each stage by
`verdict=PASS` and reporting the journal at the end.

**`w24` completed it unattended on 2026-12-01**: Attack 64 -> 87, Strength 48 -> 84, journal
`complete`, 3 QP, and **all 18 pillar placements landed in a single pass** (the effect-checked loop
from the w06 run). The stages needed no coordinate changes — every fix was a program bug, which is
the property that makes it a reproduction rather than a replay.

Seven bugs the second and third accounts exposed, none of them stage bugs:

| symptom | cause | fix |
| --- | --- | --- |
| every fishing spot "unreachable: walk failed" | a level-up dialog left open from the previous session blocks movement | `dismissBlockingUI()` before each walk and cook |
| `cooked 0` with 8 raw fish, no error | cook read the inventory after a fixed 3 ticks; fish were still on the fire, so every range looked broken | wait for the raw count to drop (up to 15 ticks), and treat a burn as progress |
| `no ladder in view` right after a clean golrie run | the raft stage's legacy rope throw stranded the bot on the crossing rock, a sealed pocket | `RAFT_CROSS=1` gates it; crossing belongs to `STAGE=enter` |
| died on the tombstone -> Betty leg holding five shrimp it never ate | `walkRoute` re-planned position but never ate | it eats to 70% before every leg |
| died one minute after a tomb PASS, losing amulet + urn | the stage ended standing on a zombie/moss-giant landing | climb out (`STAGE=surface` in the chain) |
| tomb refused the pack: 3 × Longbow | no arrows, no bank within 700 tiles | `DROP=Longbow` (explicit, not guessed) |
| the tomb "urn=false" although the coffin said "you find an urn full of ashes" | published-state lag, sometimes past the session boundary | the stage accepts message evidence and a re-run picks up the rest |

**The capability gate is real and quantifiable.** The same scripts that die at 25-34 HP finish
cleanly at ~50 HP with a real Strength level: `combat.ts COMBAT_PUMP=strength` for 10-12 minutes
turned w24's Strength 1 -> 48 and w19's 28 -> 63. Attack alone is not enough (w24 at Attack 64 /
Strength 1 died in the tomb twice with food); damage is proportional to Strength
(`docs/METHODS-RESEARCH.md`).

**Travel is the other cost.** Every long leg between the western shops/bank and the eastern quest
area crosses wolf and highwayman country — measured with `scripts/route.ts`: 20-32 hostile spawns
within 2 tiles on Draynor <-> Waterfall, 3 on the golrie-ladder -> tombstone leg. That is why the
chain buys everything on the west side first, then does the eastern block (book, golrie, tomb) in
one push instead of shuttling.

## Ernest the Chicken — complete on three accounts, one of them with no staff commands

Route (from `wiki/quests/ernest-the-chicken.md` + the OSRS walkthrough, then verified in game):

| step | where | how |
| --- | --- | --- |
| start | Veronica (3110,3330) | `p_choice2` option 1 |
| stage 2 | Oddenstein (3110,3367 **L2**) | "I'm looking for a guy called Ernest." then "Change him back this instant!" |
| rubber tube | closet (3111,3367) | spade (3120,3359) → compost heap (3084,3360) → **"Key"** → unlock the closet → grab → **use the key again to get out** (the door shuts behind you and `Open` always says "locked") |
| pressure gauge | Fountain (3087,3334) | fish food (3108,3356 **L1**) + poison (3097,3366) → poisoned food on the fountain → **search twice** (the gauge lands on the second pass) |
| oil can | basement (3092,9755) | search the bookcase (3097,3358) from its **east** side to enter the secret room, go down the ladder (3092,3362), then the wiki's lever route below |

**The lever route** (authoritative from the OSRS wiki; an offline derivation from the door table was
wrong): B,A down → door 1 · D down → doors 2,3 · B,A up → doors 3,4,5 · E,F down → doors 6,7 · C down
→ doors 7,6 · E up → doors 6,8,3 · door 9 → oil can. Levers are bits 0..5; "down" is the bit set; the
state resets when you climb out.

**Two things that are easy to get backwards:** the secret lever is the room's **exit**, not its
entrance (pulling it on the way in teleports you into a pocket that cannot reach the ladder — skip it,
the bookcase teleport alone puts you four tiles from the ladder), and after climbing back up you need
that same eastern lever (with the bookcase tiles declared open) to get out.

Program: `bots/_template/quest_ernest.ts` (`STAGE=all|start|oddenstein|items|fountain|closet|basement|handin|verify`).

### 2026-12-05 — the staircase was never broken, the standing tile was wrong

`w20` and `w22` both completed from the bookcase path with no staff commands, and the two fixes that
made the run reproducible are worth keeping in mind for every stair and ladder in this world:

**"Adjacent" is not "operable".** The manor's L1→L2 spiral stairs (`spiralstairs#1738`, **2x2** at
3104,3362, shape 10, angle 3) accept an op only from tiles the engine's `Player.inOperableDistance`
allows — for this loc the **east** (3106,3362 / 3106,3363) and **south** (3104,3364 / 3105,3364)
sides. The whole north ring is refused, which is exactly why `w21`'s eight-neighbour retry (built
around the loc's south-west tile, so two of the eight sites were inside the footprint and blocked,
and the east tile 3106 was outside the ring) never worked. `w20` climbed from (3106,3362) and `w22`
from (3104,3364) — both in the computed set, neither guessable.

The set is computed, not probed: `operableTiles()` in `scripts/lib/route.ts` calls
`rsmod.reached(level, px, pz, loc.x, loc.z, width, length, 1, angle, shape, forceapproach)` — the
same wasm call the engine makes — and the world index now carries `width`, `length`, `angle` and
`forceapproach` for every placed loc, so any loc's approach tiles are answerable offline. The same
change fixed the secret-room ladder: it climbs when you stand where the rule says, not where a
hand-written neighbour list says.

**Don't pull the secret lever on the way in.** It teleports to `end_coord` and runs
`manor_bookcase_door`, and the collision map we ship believes the pocket it leaves you in connects to
the ladder while the client does not — `w22` walked to two tiles away and got "I can't reach that!"
three times, on a quest that had just told it "The lever opens the secret door!". The default is now
the bookcase search alone (`PULL_SECRET_LEVER=1` to opt in), which lands four tiles from the ladder.

**The hand-in is a `mes()` chain, not one page.** After "Have you found anything yet?" the script runs
`mes()` + `p_delay` pages all the way to "Ernest hands you 300 coins."; a fixed 8-tick wait reports
`in_progress` for a quest the server has already completed. The program now clicks through up to 25
pages until the journal reads `complete`.

**Scoreboard (2026-12-05):** `w21`, `w20` and `w22` complete with no staff commands (`w20` 300 coins /
4 QP, `w22` 300 coins / 6 QP); `laser_link` and `w06` earlier, staff-assisted. `w20` also needed the
`STAGE=handin` rerun to be *verifiable* rather than merely finished — the coins and the journal are
the oracle, not the dialog text.

### 2026-12-05 — the Waterfall ledge is a one-tile pocket; leave by the door, not the tree

`p_teleport(0_39_54_15_7)` — the rope on the dead tree *and* the interior door
`baxtorian_door_waterfall_quest` — lands on **(2511,3463)**, and that tile has **no steppable
neighbour**, orthogonal or diagonal, in the engine's own collision data:

```
z3462  ....#####.......
z3463  ....##O##.......     O = the pocket at 2511,3463
z3464  ....#####..####.
z3465  ....############
```

The ledge proper (the doors at z 3464, the dead tree, `w19`'s old perch at 2513,3466) is a separate
region. So the ordinary exit — the dead tree's `Climb` — cannot be dispatched at all from the pocket:
its operable tiles are (2512,3464), (2512,3466), (2513,3465), (2511,3465), none walkable from there.
That is why the old `STAGE=leave` tried it and got "unrouted", and why two accounts sat here.

**The way out is the ledge door** (`waterfall_ledge_door#2010`, at 2511,3464 — the one loc the pocket
*is* operable for), and `quest_waterfall.rs2` decides what it does:

| carried/worn Glarial's amulet | door does | result |
| --- | --- | --- |
| yes | `p_teleport(0_40_154_15_5)` | back inside the waterfall (2575,9861) |
| no | "the corridor floods" | `p_teleport(fail_coord)` = **(2527,3413), the riverside**, 8 damage |

So the escape is *drop the amulet, open the door*. Dropping is safe: the tombstone opens with
**Glarial's pebble**, not the amulet, and the chest inside the tomb hands the amulet back
(`glarials_chest_open` → search). The two other ledge doors (`_left#2011`, `_right#2012`) have no
`oploc` handler and are inert; the barrel (`#2022`, "Get in" → fail coord) sits on **L1**, so it is
not operable from the L0 pocket.

`ledgeEscape()` in `bots/_template/waterfall.ts` does this on `STAGE=leave`, and `STAGE=exitwf` now
runs it too instead of ending a session parked on the trap (`EXITWF_PARK=1` restores parking). The
8-damage flood is why it eats first on a low-HP account.

Measured 2026-12-05 on `w06`: pocket → door → (2527,3413) `surfaced=true`, both without the amulet and
with it (dropped); `STAGE=exitwf` from inside the waterfall → ledge → escape, `escaped=true`.
