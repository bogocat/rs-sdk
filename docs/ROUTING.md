# Routing and reachability — `scripts/route.ts`

Answer "can this be walked to, and if not why?" from the server's own collision map, before
spending a session finding out. Written for issue #29 after three sessions of probing tiles around
the Tree Gnome Village, where the answer turned out to be "the destination is in a sealed region;
there is nothing to probe".

```bash
bun scripts/route.ts 3222 3218 2533 3155            # Lumbridge -> the cellar ladder
bun scripts/route.ts 2407 3411 2408 3417 --frontier # what could get me in? (seam locs)
bun scripts/route.ts 2533 9554 2515 9575 --path     # every tile, not just the corners
bun scripts/route.ts <sx> <sz> <dx> <dz> --json     # waypoints for a program
```

Exit code is 0 when a route exists, 1 when it does not — so a shell pipeline can gate on it.

| flag | what it does |
| --- | --- |
| `--radius N` | BFS bound in tiles from the source (default 800; a cross-map route needs 900+) |
| `--approach N` | how far to look for a walkable approach tile (default 4) |
| `--prefer N/E/S/W` | try approach tiles on this side first — the client enforces `forceapproach` |
| `--level N` | plane (default 0; basements are `z > 6400` on level 0, not a different level) |
| `--path` | print all tiles |
| `--frontier` | on failure, list locs with movement ops standing on the sealed seam |
| `--explain` | always print the reachable-region summary |
| `--json` | `{ok, target, tiles, waypoints, region, reason}` |

## The three things it expresses that nothing else did

1. **Blocked tile vs disconnected tiles.** A tile is *blocked* when a loc or floor flag stands on
   it. Two walkable tiles are *disconnected* when a wall flag sits on the edge between them — the
   Tree Gnome Village hedge is exactly this: (2407,3411) and (2407,3412) are both open, and the
   step between them is not. `isTileWalkable` cannot say that; `rsmod.canTravel(level, x, z, dx, dz,
   …)` can, and it is the engine's own predicate, so BFS over it is the server's notion of reachable.
2. **A destination is usually a loc, and a loc's tile is blocked.** Routing to (2408,3417) — the
   4x4 hollowed rock — returns nothing no matter how good the router is. The tool resolves the
   nearest walkable *approach* tile and reports it (`approach -> (2407,3417)  [interact from here]`).
   Try several approaches: "closest to the loc" and "reachable from here" are different questions.
3. **The waypoints, not the path.** The client paths each leg itself, so the useful product is a
   handful of corners. BFS breaks ties arbitrarily and an open run of 40 tiles can arrive as 40
   alternating diagonal steps (320 waypoints for Lumbridge → Khazard); the compression uses
   `hasLineOfWalk` — jump to the furthest later tile that is reachable in a straight line — which
   is the primitive the client itself uses to move without pathfinding. 1225 tiles → 137 waypoints.

## Reading a failure

```
route (2407,3411) -> (2408,3417) level 0
  destination is blocked (a loc or wall stands on the tile)
  NO ROUTE: destination (2408,3417) is blocked and no approach tile within 4 is reachable;
            closest reachable tile is (2407,3410), 7 tiles away
  the region containing (2407,3411) has 98945 tiles (search bound reached — treat the size as a
            floor), x 2365..2807 z 3011..3734
```

`search bound reached` matters: a region size measured with a small `--radius` is a floor, not a
fact. The village result — 10,869 tiles, zero overlap with the mainland — was confirmed with the
bound well outside the region in every direction.

With `--frontier`, a failure also lists locs with movement ops (open/squeeze/climb/enter/swim) on
the boundary. An empty list is a strong claim: **the entrance is not a walking route from here**,
so look for a teleport or telejump handler in `server/content/scripts/**` instead. That is how the
gnome "maze" resolved — no seam locs at all, and the way in is a cellar ladder 250 tiles south.

## Hostile awareness — danger as a price, not a wall

`world-index.ts` now carries every NPC's `huntmode` and `huntrange` from the server configs, and
`huntmode` is the honest test for "will this attack me": every hunt behaviour except `type=obj` and
`type=scenery` (50 of 53) has `type=player`. 3,315 of the 8,142 spawns qualify, each with a sight
radius of 1–5 tiles.

```bash
bun scripts/route.ts 2558 3444 3012 3262 --radius 900 --avoid-hostiles
bun scripts/route.ts 2570 9890 2570 9890 --hostiles 20   # what can attack me here, and how far
```

```ts
const avoid = avoidTiles(from, radius, { keepOpen: [{ ...from, r: 1 }, { ...to, r: 2 }] });
findRoute(from, to, { radius, avoid });   // dangerTiles / detourCost / detoured in the result
```

Danger is charged **25 tiles of walking per danger tile** rather than blocked, and that distinction
was measured rather than assumed: blocking every dangerous tile finds *no route* in the White Wolf
pass and in the fire-giant room (the field covers 8–37% of the room and the pass is the only
corridor), so a blocking implementation silently falls back to the same path — a feature that looks
shipped and changes nothing. Pricing degrades gracefully instead:

| leg | plain | priced | danger tiles |
| --- | --- | --- | --- |
| tombstone → Port Sarim (the leg that killed w19 twice) | 688 tiles | 792 tiles | **49 → 5** |
| Glarial's tomb landing → chest | 25 tiles | 27 tiles | **5 → 0** |
| golrie landing → gate | 35 tiles | 35 tiles | already 0 |

`walkRoute` builds the field once per journey and prices it by default (`ROUTE_AVOID=0` turns it
off). It logs any route that still crosses danger, because that is the signal to mitigate rather
than detour.

**The predicate is deliberately broad** (`huntmode != null`, 3,315 spawns): 52 of the 53 hunt
behaviours in `all.hunt` have `type=player`. Narrowing it to `opplayer2`-style hunts with `op2=Attack`
drops the count to **68** — and drops the White Wolves, whose only op is `Attack` on op1 while their
hunt config is the same `cowardly` as the fire giants'. It also cannot explain a measured null (a bot
stood next to Lumbridge giant spiders for 90 ticks and took no damage, most likely `checkAfk` — the
A option in the engine skips players in AFK zones — but that is a guess). Over-inclusion costs a
detour; under-inclusion costs an account. `hostileSpawns({ strict: true })` is available and marked
unvalidated.

## In a bot program

```typescript
import { walkRoute } from './quest-lib';

const r = await walkRoute(bot, sdk, { x: 2533, z: 3155 }, { preferDir: [-1, 0] });
// r = { ok, reached, waypoints, message? }
```

`walkRoute` plans the whole route offline, resolves the approach tile, walks each leg with
`bot.walkTo`, and **re-plans from where the player actually is** after every failed leg — so an
opened door, a pushed player or a short stop costs one re-plan instead of the session.

## Where the data comes from, and how to know it is current

`sdk/collision-data.json` (27 MB, tracked) is exported by the engine at `/api/exportCollision`;
`sdk/fetch-collision-data.ts --force` refreshes it from the community server. A stale copy is the
classic trap, so it is cheap to check any area you are about to reason about:

```bash
curl -s http://10.89.97.10:8888/api/exportCollision -o /tmp/collision-local.json
# then diff the tiles you care about against sdk/collision-data.json
```

Last verified 2026-11-30: the community snapshot and the local world's export agree on every tile
except six on level 3, so a routing conclusion holds for both worlds.

## The seam: one router, two maps (2026-12-05)

Everything above describes the **T1** map. The router itself no longer depends on it: `walkable`,
`canStep`, `findRoute`, `neighbours` and `operableTiles` ask a `CollisionProvider`
(`scripts/lib/collision-provider.ts`), and a run installs whichever map its tier allows —
`selectExportCollision()` (T1, rsmod over `sdk/collision-data.json`) or `useClientCollision({ origin,
near })` (T2, `LocIndex` + the browser's `CollisionMap`). There is deliberately no default: routing
without an installed provider throws with the fix in the message, so a result always knows which map
it came from.

`scripts/test/collision-provider.test.ts` pins the parts that matter: the same Lumbridge and Waterfall
facts through either provider (the pocket has no steppable neighbour on both maps), and that a T2
provider says *unknown* — never "yes" — outside the 104x104 area it has loaded.

## Tests

`bun test scripts/test/route.test.ts` — the wall-flag distinction, approach resolution, a real
long route, waypoint monotonicity, and the two negative results (the village is sealed, the rope
crossing is across the river) that the quest work depends on.

## Two maps of the same world, and they disagree (measured 2026-12-05, T2 epic #43)

Everything above routes on **one** map: `sdk/collision-data.json`, which the engine exports from its
server-format map packets (`data/pack/.cache/maps-server.zip`). Every *client* builds a different
artifact from the client-format packets it downloads (`/ondemand.zip` + `versionlist<CRC>`), and our
lite client rebuilds it offline with `LocIndex` + `CollisionBuilder`.

`scripts/cache-collision.ts` compares them. The client side is trustworthy first: with

```bash
LITE_TEST_ORIGIN=http://127.0.0.1:8888 bun test server/webclient/src/lite/world/CollisionBuilder.test.ts
```

the lite rebuild is **byte-identical to the browser client's** across regions and levels (that test
skips by default because it defaults to the community server; point it at the local world and it runs).
So the comparison is client-build vs engine-export, both decoded from the same content revision.

| area | export-reachable | client-reachable | both | export-only | client-only |
| --- | --- | --- | --- | --- | --- |
| Lumbridge centre (3222,3218) r=20 | 781 | 639 | 619 | **162** | 20 |
| Varrock road (3212,3424) r=15 | 744 | 755 | 741 | 3 | 14 |
| Waterfall ledge pocket (2511,3463) r=12 | 1 | 1 | 1 | 0 | 0 |

Per-direction wall bits disagree on 13-14% of steps *globally* (the same wall attributed to the tile
on one side of the edge vs the other), which mostly does not change connectivity — except where it
does: Lumbridge's castle/fence/river geometry loses 162 tiles from the client's reachable set.
The Waterfall pocket agreeing exactly (one tile, no exit) is a useful control: both maps see the same
pocket, so the divergence is localised, not a systemic decoding failure.

Why it matters: a bot's steps are generated by the **client's** BFS and validated by the **server's**
collision. A route planned on the export through tiles the client refuses is exactly the
`cant_reach` / `unrouted` / "I can't reach that!" family we spent the week instrumenting; a route the
client would happily walk but the export calls blocked is a capability we never tried.

Open question, and the reason this is written down rather than fixed: **which decode is wrong?** The
client's is corroborated by the browser client (the reference implementation), the export is
corroborated by nothing except itself. Adjudicating it needs one of: an engine-side dump of the same
mapsquare for direct comparison, or a step-by-step walk test on a contested tile (e.g. 3216,3218
export-only) with a raw `sendWalk` that bypasses the client's pathfinder.

### Adjudication, same day: the live client walks through the static block

`bots/_template/map_adjudicate.ts` asks the server about one contested edge, using the `openTiles`
machinery from #39/#40 (declare both tiles open so the client's BFS will plan a step it would
otherwise refuse, then read whether the player actually crosses).

```
[adj] approach {"ok":true,"pos":{"x":3205,"z":3201,"level":0}}
[adj] plain walk {"ok":true,"msg":"Walking to (3205, 3202)","pos":{"x":3205,"z":3202,"level":0}}
[adj] RESULT {"serverAcceptedTheStep":true,"verdict":"export right, client map under-reports this edge"}
```

The **plain** walk worked — no declaration needed. So the live client's map does not block that edge
at all, while the same client code, built offline from the static index, does (`W_S` set on the tile).

The difference is the **overlay**: `SceneLite` keeps a map of loc mutations (`loc_add` / `loc_del` /
`loc_change`) the server sends on login and during play, and `ensureCollision()` folds them into the
collision rebuild (`overlayEntries`). The offline build in `scripts/cache-collision.ts` has no overlay,
so it is comparing the *static* client map against the export — and the export reflects the server's
loc state, which is what the overlay brings.

Two consequences for the T2 work:

1. The measured divergence is not purely a decode difference. Some of it is **runtime state a client
   receives as packets** — which is T2-legal and must be part of any portable map, so a T2 router has
   to rebuild from the client's scene (static index + overlay), not from a static dump.
2. The instrument's numbers are a *floor* on the static maps' difference, not a statement about what a
   bot experiences. The comparison to trust is "live client collision vs export", which needs the
   client's own maps, not an offline rebuild of them.
