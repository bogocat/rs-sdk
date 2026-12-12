# Directive — portable agents, not privileged scripts

Status: **decided 2026-12-05** by the operator. Supersedes the objective statement in
`docs/ACCOUNT-PROGRESSION.md` §0 and the "no network lookups" rule in `AGENTS.md`.
Kept, not superseded: `docs/AGENT-DESIGN.md` (capability model, trace format) and every
measurement rule in `AGENTS.md` that is about *evidence* rather than about *where information
may come from*.

---

## 1. The directive

> **Build agents that could play RuneScape on a client we do not control.**
>
> The privileged SDK in this repo is a *lab*: it exists to find facts quickly, not to be the
> deliverable. A capability counts when it runs on an unmodified / third-party client — this
> LostCity server, another 2004scape server, or a RuneLite client on OSRS free-to-play — with no
> staff commands, no server content files, and no human in the loop.

Two consequences, both deliberate:

- **Information provenance becomes a design constraint.** The old rules answered "may I look
  that up?" The new question is "could a bot on someone else's client have known that?", and if
  not, the capability is lab-only until it has a portable source.
- **The scoreboard stops being the objective.** Levels and quest points are the *evidence* that a
  capability works; the objective is how much of the game the fleet can drive at the lowest tier it
  claims. A session that closes five silent-failure classes and un-strands three accounts is
  on-objective even if it moved no xp.

## 2. Tiers

Every program declares the tier it claims. The claim is testable, so it is measured, not asserted.

| tier | what it may assume | what it must not touch | works on |
| --- | --- | --- | --- |
| **T1 privileged** | everything: `/api/exportCollision`, `server/content/**` via `scripts/world-index.ts`, staff `::` oracles, the gateway, 6× tick | — (it is the lab) | this fork only |
| **T2 portable protocol** | the client's own packets and cache: inventory, equipment, dialog text+options, chat, quest journal, position/plane, nearby entities; the map from a **public cache**, not from our engine's export; external priors (wiki, transcripts, other frameworks) | staff `::` commands, `server/content/**`, `sdk/collision-data.json` from our export, our gateway's extra state, server tick rate | our server; any protocol-compatible 2004scape/LostCity server; anything a RuneLite-shape plugin can feed |
| **T3 vision** | pixels and the keyboard/mouse: screenshots, template/colour/YOLO detection, OCR | everything above | any client, including official OSRS |

T2 is the **floor for quests and skills** (operator decision). T3 exists because RuneLite-on-OSRS
and the official client are in scope, and because it is the only tier that is client-agnostic by
construction. T1 stays forever as the lab — it is how facts T2/T3 need get found cheaply.

## 3. Rules

Replaced:

| old rule | new rule | why |
| --- | --- | --- |
| "No network lookups for game facts." | **External sources are priors, welcome and encouraged.** Every fact a program encodes must name the observation that could falsify it *against this build*, and that observation must have run. | The ban existed because the wiki is wrong about this build (willows need FM 30, the river spot is `_freshfish`, the castle range is quest-locked). That argues for verification, not ignorance. Other frameworks' notes, transcripts and map dumps are exactly the priors a portable bot would have. |
| "Done = a fresh account, one session." | **Done = the claimed tier, end-to-end, on a fresh account, with the oracle moved** (journal, inventory, xp, or quest points). T1 may do it in one session; T2/T3 may be resumable, and must be idempotent. | Ernest took three sessions; Waterfall is a stage machine. The invariant that matters is "reruns converge", not "one sitting". |
| (implicit) staff commands are a normal tool | **Staff may create a state; never resolve one.** Reaching a broken tile with `::tele` to measure it is correct. An escape that uses `::tele`, `::give` or `::setvar` is a lab finding, not a capability. | Two of this week's fixes were found by teleporting onto a broken tile and then proving an ordinary-play escape. The distinction is what made the result portable. |
| (implicit) our collision export is the map | **The map must be derivable from the public cache** (the artifact every client downloads), or from observation. `sdk/collision-data.json` is a T1 convenience until it is regenerated from cache; `scripts/world-index.ts` (built from `server/content/**`) is T1-only. | This is the single biggest portability leak: every routing/positioning result in `docs/ROUTING.md` currently rests on server files. |
| (implicit) the server is the spec | **The server is the spec for this server; the client is the spec for portable behaviour.** Where they differ, the difference is a bug or a build-specific quirk, and gets recorded as one. | Unchanged in substance for T1 work, but it stops "read the rs2" from being a portable answer. |

Kept, unchanged, and load-bearing:

1. **Effects are the oracle.** A `send*` that returns success has written bytes, not caused
   anything. Judge by inventory/xp/journal/messages, and check `opFeedback.opRejectedCount`.
2. **Name the check that could have falsified the claim** — in commits, issues and code comments.
   An assertion from a check that could not have failed is the repo's dominant failure mode
   (see `bots/bogocat/lab_log.md` 2026-12-05: a "dead server script" that was a locally refused
   click).
3. **Never end a session in a state the program cannot leave** (the Waterfall pocket, #36).
4. **Instrument before you program.** A new class of interaction gets a `*_probe.ts` first
   (`stairs_probe`, `ledge_probe`, `urhney_probe`, `getvar_probe` are the model).
5. **Bones before breadth.** A bot that dies keeps nothing; `survival.ts`, `repair.ts` and the food
   chain are preconditions, not optional.

## 4. What T2 needs, per capability

| capability | T2 source on our server | T2 source on a RuneLite client | status |
| --- | --- | --- | --- |
| inventory / equipment | packets → `lite/` state | plugin event bus | **already T2** |
| dialog text + options, chat | packets → `lite/` state | plugin / widget dump | **already T2** |
| quest journal (`questState`) | quest-tab interface | same widget tree | **already T2** |
| position, plane, nearby NPCs/locs | packets + scene | scene/plugin | **already T2** |
| **collision map** | `/api/exportCollision` (T1) — or the client's own build | cache-derived (RuneLite does this) | **done as a seam**: `scripts/lib/collision-provider.ts` (see §4 note) |
| **world index (loc/NPC coords)** | `server/content/**` (T1) | cache map dump + observation memory | **gap: same cache path** |
| quest varps (`::getvar`) | staff cheat (T1) | not available | **drop; journal-only** |
| tick rhythm | gateway, no GUI latency | ~600 ms GUI, input queue | **gap: pacing** |

So the portability work is smaller than it looks: six of eight capabilities are now packet- or
cache-derived. The two real gaps are **one shared artifact (a cache-derived world index)** and
**pacing**.

**The collision seam (2026-12-05).** `scripts/lib/route.ts` no longer knows where its map comes from.
It asks a `CollisionProvider` (`scripts/lib/collision-provider.ts`) for four things — may I stand
here, may I step this way, is the line of walk clear, and the opaque flag word `openTiles` saves and
restores — and there are two implementations: `collision-export.ts` (T1, rsmod over this engine's
export) and `collision-client.ts` (T2, `LocIndex` + the browser's `CollisionMap`, built from the same
`/versionlist<CRC>` + `/ondemand.zip` a client downloads, with a hook for the loc-mutation overlay the
server sends). Two invariants came out of it:

- **No default provider.** A run installs one (`selectExportCollision()` or `useClientCollision()`),
  and `walkable`/`canStep` throw with the fix if it did not. "Which map produced this result" is a
  fact about the program, not about what happened to be imported.
- **The client map is live, not shipped.** A static rebuild of the cache differs from what a running
  client sees, because the server also sends loc mutations (`loc_add`/`loc_del`/`loc_change`). The
  provider takes that overlay; the measurement and the adjudication are in `docs/ROUTING.md`.

## 4b. Measured at T2 (2026-12-09)

- **A quest runs.** `RS_TIER=t2 … quest_cooks.ts` completed Cook's Assistant on w04: journal `complete`,
  Cooking +7,500 xp, 1 QP, routing on the client-built collision map and placing locs from the
  client-cache world index. No staff, no `server/content/**`, no `/api/exportCollision`.
- **Session startup costs ~1.7s more** (T1 2.35/2.41s, T2 4.10/4.20s, `probe.ts` login→logout on this
  machine): the two cache artifacts, nine 104x104 collision areas (`T2_SPAN`, default 312 tiles) and a
  91,642-row world index. It is a fixed per-session cost, not a per-action one.
- **Per-action pacing is unchanged on this server**, because both tiers drive the same lite client at
  the same tick rate. The 600 ms/GUI claim is a property of a *third-party* client and stays unmeasured
  until the RuneLite bridge or the T3 spike exists — do not quote it as if it were observed here.
- **The porting rules the T2 run taught**, in order of how often they bit — each now has a program
  that follows it, so the rule is a shape in the code rather than advice:
  1. Ground items and NPCs have no spawn table in a client's cache. Portable programs get the
     *coordinate* from a prior and the *entity* from observation (walk to the field, milk whatever cow
     is there). Followed by `quest_cooks.ts` (`FARM`/`COW_FIELD` priors + `pickUp`, the cow from
     `findNearbyNpc`), `quest_ghost.ts` (Aereck/Urhney spawn priors + `waitForNpc`; the skull's
     `SKULL` prior + `findGroundItem`) and `fletch.ts` (`KNIFE` prior + `pickupItem`).
  2. Debug names (`hopper_lumbridge`, `shutghostcoffin`) exist only in the server's `pack/*.pack`. Match
     display names, case-insensitively, or the pattern silently works on T1 and misses on T2.
     Followed by `quest_cooks.ts` (`/^hopper$/i`, `/^flour bin$/i`), `quest_ghost.ts` (`/^coffin$/i`,
     `/^ladder$/i` — the two Wizards' Tower ladders are told apart by anchor *floor*, not by name) and
     `quest_ernest.ts` (the `LEVERS` table is display names).
  3. A client's collision is the static map **plus** the loc mutations the server sends. A provider
     built from the cache alone is right about scenery and can be wrong about a gate. Followed by
     `collision-client.ts` (the overlay hook), and by every program that routes at T2
     (`quest_cooks.ts`, `quest_ghost.ts`) — `map_adjudicate.ts` is the program that *measures* the
     two maps against each other.

- **The danger field is observed, not configured (2026-12-12, #43 item 3).** `hostiles.ts` used to
  answer "which tiles are dangerous" from `huntmode`/`huntrange`, which a client cache does not carry,
  so T2 routing had no danger field at all. `scripts/lib/danger-observed.ts` now records every
  *unprovoked* NPC attack — attacker tile, floor, and the distance it hit from, which is a floor on
  its real sight radius — and `hostiles.ts` falls back to that store whenever the installed index has
  no NPC rows. `RS_DANGER_LOG=1` collects during any run. Retaliation (we hit it first) is not
  danger, and an attack the scene cannot attribute to exactly one candidate is dropped, not guessed.
  `walkRoute` no longer branches on the tier: an empty field means "nothing observed here".

- **T3 works, and it is slow (2026-12-12, #43 item 6).** `scripts/vision-spike.ts` drives the rendered
  client from screenshots and a mouse only — its own Chromium over CDP, no SDK state, no game files.
  Measured on `rsntest01`: **20/20 minimap walks** produced a visible scene change (median 313 ms to
  respond), **12.5 settled moves/min**, 61% of clicks accepted; **5/6 scenery clicks** produced a chat
  response. The limit that matters: the agent cannot tell walkable ground from water at minimap scale,
  so ~40% of its clicks are refused silently and have to be retried. Numbers, method and the three
  measurements that were wrong first: `docs/T3-SPIKE.md`.

  `scripts/tier-check.ts` now fails a program on rules 1 and 2 statically
  (`placed('obj'|'npc', …)`, a missing `i` flag, an underscore-bearing regex), because both shapes
  import cleanly and then do nothing — an import-graph check cannot see them.
- **Two more programs ported (2026-12-12, #45).** `RS_TIER=t2 … fletch.ts` on w17: 406 ticks,
  18 chops, 18 bows, WC +11,250 / Fletching +3,750, and the knife came from its prior +
  observation ("client sees Knife@(3224,3202) on the floor", "pickup ok"). `RS_TIER=t2 …
  quest_ghost.ts` on w23 completed **The Restless Ghost** in 106 s — journal `complete`, Prayer
  +28,125 (client units), quest points 1 → 2 — with no NPC/obj index row and no debug-name lookup:
  Aereck and Urhney came from spawn priors matched by `waitForNpc`, the skull from the `SKULL`
  prior + `findGroundItem`, and the coffin and both Wizards' Tower ladders from `/^coffin$/i` and
  `/^ladder$/i` + `level`. Two quests are now T2 end-to-end (Cook's Assistant, The Restless Ghost).

## 5. Consequences, stated up front

- The QP ladder to Dragon Slayer (32 QP) is slower at T2: no `world-index` coordinates, no staff
  teleports to unstick, real 600 ms ticks. That is the price of a result that transfers.
- Every routing result in `docs/ROUTING.md`, and everything built on `scripts/lib/route.ts`, is T1
  until the map comes from cache. Those files should carry a T1 badge rather than silently imply
  portability.
- T3 will be 10–100× slower per action than T1. It is for *coverage*, not for throughput: "can the
  agent do this at all on an opaque client?" — then T2/T1 for volume.

## 6. First milestones (in order)

1. **`docs/DIRECTIVE.md`** (this file) + `AGENTS.md` patched to match. Make the tiers visible where
   an agent actually reads.
2. **A tier guard that fails**: `RS_TIER=t2` makes privileged calls throw at runtime, plus a static
   check that flags `scripts/world-index`, `sdk/collision-data.json` and `::` chat in a program's
   import graph. A tier claim that cannot fail is not a measurement.
3. **Run one existing program under the guard** and record what it actually needed. That list is the
   T2 backlog, measured rather than guessed.
4. **Cache-derived map**: read maps out of the client cache into the same shape `world-index` emits,
   so routing/world data becomes a public artifact. This is the load-bearing one.
5. **First T2-native quest** (a dialog-only one: Rune Mysteries / Doric's / Sheep Shearer), then the
   QP ladder, then Dragon Slayer.

## 7. Open questions

- Which RuneLite-side bridge is the reference for T2-on-OSRS: a plugin we ship (Java, state over
  localhost) or a screen-only T3 bot with RuneLite as just another client? The plugin keeps T2
  semantics; the screen keeps one code path. Probably both, with the plugin as the primary.
- Whether the fleet's board metric (`docs/ACCOUNT-PROGRESSION.md`) should keep running at all, now
  that `bogocat` on the community server is the only place it means anything. Recommendation: keep
  it as one dashboard, stop treating it as the objective.
