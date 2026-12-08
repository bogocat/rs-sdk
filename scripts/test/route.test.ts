// Routing over the server's collision map (issue #29).
//
// These are facts about the shipped collision snapshot, verified against the local world's own
// `/api/exportCollision` (the two agree on every tile except six on level 3), not judgements:
//
//   - a wall flag between two *walkable* tiles is a real disconnect (`canTravel` says no even
//     though both tiles are open) — the distinction `isTileWalkable` cannot express;
//   - a loc's own tile is blocked, so a route to a loc has to resolve an approach tile;
//   - the Tree Gnome Village interior has no walkable adjacency to the mainland at all, which is
//     why a session of tile probing found nothing: there was nothing to find by walking.

import { beforeEach, describe, expect, test } from 'bun:test';

import { approachCandidates, canStep, findRoute, operableApproach, operableTiles, reachableRegion, toWaypoints, walkable } from '../lib/route';
import { avoidTiles, hostilesNear, hostileSpawns } from '../lib/hostiles';
import { selectExportCollision } from '../lib/route';

// The router and the world index are provider-agnostic (docs/DIRECTIVE.md): these tests assert the
// T1 map's behaviour, so they install both explicitly. `beforeEach` rather than once at module load
// because bun runs test *files* concurrently in one process and the provider registry is global —
// another file (collision-provider.test.ts) deliberately switches it to the client map.
const { useContentWorldIndex } = await import('../world-index');
beforeEach(async () => {
    await selectExportCollision();
    await useContentWorldIndex();
});

const LUMBRIDGE = { x: 3222, z: 3218, level: 0 };

describe('collision primitives', () => {
    test('open ground in Lumbridge is walkable in every direction', () => {
        expect(walkable(0, LUMBRIDGE.x, LUMBRIDGE.z)).toBe(true);
        expect(canStep(0, LUMBRIDGE.x, LUMBRIDGE.z, 0, 1)).toBe(true);
    });

    test('the gnome hedge is a wall flag between two walkable tiles, not a blocked tile', () => {
        // (2407,3411) and (2407,3412) are both open; the step between them is not.
        expect(walkable(0, 2407, 3411)).toBe(true);
        expect(walkable(0, 2407, 3412)).toBe(true);
        expect(canStep(0, 2407, 3411, 0, 1)).toBe(false);
        expect(canStep(0, 2407, 3412, 0, -1)).toBe(false);
    });
});

describe('approach resolution', () => {
    test('a blocked tile resolves to walkable neighbours', () => {
        // The hollowed rock is a 4x4 loc at (2408,3417); `forceapproach=west`, so its west
        // approach is (2407,3417) — walkable, but in a different region (see below).
        expect(walkable(0, 2408, 3417)).toBe(false);
        const candidates = approachCandidates(0, 2408, 3417, 4);
        expect(candidates.length).toBeGreaterThan(0);
        expect(candidates).toContainEqual({ x: 2407, z: 3417, level: 0 });
        for (const c of candidates) expect(walkable(0, c.x, c.z)).toBe(true);
        // Ring order: nothing further than the first ring, because the first ring had candidates.
        for (const c of candidates) expect(Math.max(Math.abs(c.x - 2408), Math.abs(c.z - 3417))).toBe(1);
    });

    test('a preferred approach side is honoured when the loc demands one', () => {
        const route = findRoute(
            LUMBRIDGE,
            { x: 2533, z: 3155, level: 0 },
            { radius: 900, preferDir: [-1, 0] },
        );
        expect(route.ok).toBe(true);
        expect(route.target!.x).toBe(2532);
        expect(route.target!.z).toBe(3155);
    });

    test('a walkable tile is its own approach and is not searched further', () => {
        expect(approachCandidates(0, LUMBRIDGE.x, LUMBRIDGE.z, 4)).toEqual([LUMBRIDGE]);
    });
});

describe('routes that exist', () => {
    test('Lumbridge to the Waterfall tombstone: reachable, and the tombstone is approached next to it', () => {
        const route = findRoute(LUMBRIDGE, { x: 2558, z: 3444, level: 0 }, { radius: 900 });
        expect(route.ok).toBe(true);
        expect(route.adjusted).toBe(true);
        expect(route.target).not.toBeNull();
        expect(route.tiles).toBeGreaterThan(800);
        expect(route.waypoints[0]).toEqual(LUMBRIDGE);
        expect(route.waypoints[route.waypoints.length - 1]).toEqual(route.target!);
    });

    test('waypoints are a monotone subsequence of the path, ends included', () => {
        const route = findRoute(LUMBRIDGE, { x: 3091, z: 3243, level: 0 }, { radius: 400 });
        expect(route.ok).toBe(true);
        const path = route.path.map(p => `${p.x},${p.z}`);
        let cursor = -1;
        for (const wp of route.waypoints) {
            const at = path.indexOf(`${wp.x},${wp.z}`, cursor + 1);
            expect(at).toBeGreaterThan(cursor);
            cursor = at;
        }
        expect(cursor).toBe(path.length - 1);
        expect(route.waypoints.length).toBeLessThan(route.path.length);
    });

    test('smoothing collapses a cleared straight run, and never fewer than its two ends', () => {
        // The field at z=3200 has trees in it, so the line-of-walk test keeps a few breakpoints;
        // the contract is "far fewer waypoints than tiles, ends preserved".
        const straight = Array.from({ length: 40 }, (_, i) => ({ x: 3200 + i, z: 3200, level: 0 }));
        const waypoints = toWaypoints(straight, 0);
        expect(waypoints[0]).toEqual(straight[0]!);
        expect(waypoints[waypoints.length - 1]).toEqual(straight[straight.length - 1]!);
        expect(waypoints.length).toBeLessThan(straight.length / 4);
    });
});

describe('routes that do not exist, and why', () => {
    test('the Tree Gnome Village interior is sealed from the open world', () => {
        // The hollowed rock (the cave to Golrie's chamber in the wiki's reading) is inside the
        // village. From Lumbridge there is no route at any approach.
        const route = findRoute(LUMBRIDGE, { x: 2408, z: 3417, level: 0 }, { radius: 900 });
        expect(route.ok).toBe(false);
        expect(route.reason).toContain('no approach tile');
        // The mainland region is huge; the village is a hole in it, so the sizes differ by 20x.
        expect(route.region!.size).toBeGreaterThan(100_000);
    });

    test('the village region and the mainland region share no tile', () => {
        const mainland = reachableRegion(0, LUMBRIDGE.x, LUMBRIDGE.z, 900);
        const village = reachableRegion(0, 2407, 3417, 300);
        expect(village.size).toBeLessThan(20_000);
        let shared = 0;
        for (const tile of village.tiles) if (mainland.tiles.has(tile)) shared++;
        expect(shared).toBe(0);
    });

    test('the rope crossing is across the river: unreachable, which is why the rope is thrown', () => {
        const route = findRoute(LUMBRIDGE, { x: 2512, z: 3468, level: 0 }, { radius: 900 });
        expect(route.ok).toBe(false);
    });

    test('the way into Golrie is a ladder, not a walk: (2533,3155) is reachable on the surface', () => {
        // `ladder_cellar#1754` Climb-down at (2533,3155) lands at (2533,9555), which is 35 tiles
        // from Golrie (2515,9575). The surface half is a normal walk from Lumbridge.
        const surface = findRoute(LUMBRIDGE, { x: 2533, z: 3155, level: 0 }, { radius: 900 });
        expect(surface.ok).toBe(true);
        // And the two halves are different regions, i.e. the ladder is the only connection.
        const dungeon = findRoute(
            { x: 2533, z: 9554, level: 0 },
            { x: 2515, z: 9575, level: 0 },
            { radius: 120 },
        );
        expect(dungeon.ok).toBe(true);
        expect(dungeon.tiles).toBeLessThan(60);
    });
});

describe('hostile awareness (danger as a price, not a wall)', () => {
    test('the index knows which NPCs initiate, and how far they look', () => {
        const all = hostileSpawns();
        expect(all.length).toBeGreaterThan(2000);
        // A fire giant's row: huntrange 2, huntmode cowardly (which *does* hunt players — every
        // hunt config except type=obj/scenery has type=player).
        const giants = all.filter(s => s.debug === 'firegiant');
        expect(giants.length).toBeGreaterThan(0);
        expect(giants[0]!.huntrange).toBe(2);
        expect(giants[0]!.huntmode).toBe('cowardly');
    });

    test('nothing initiates in the middle of Lumbridge', () => {
        expect(hostilesNear({ x: 3222, z: 3218 }, 8)).toHaveLength(0);
    });

    test('the danger field is built around the spawn, sized by huntrange', () => {
        const giants = hostilesNear({ x: 2570, z: 9890 }, 12);
        expect(giants.length).toBeGreaterThan(3);
        const avoid = avoidTiles({ x: 2570, z: 9890 }, 12, { padding: 0 });
        const g = giants[0]!;
        expect(avoid.has(`${g.x},${g.z}`)).toBe(true);
        expect(avoid.has(`${g.x + g.huntrange},${g.z}`)).toBe(true);
        expect(avoid.has(`${g.x + g.huntrange + 1},${g.z}`)).toBe(false);
    });

    test('pricing danger shortens exposure on the White Wolf pass for a modest detour', () => {
        // The leg that killed w19: tombstone -> Port Sarim, 688 tiles, 19 hostile spawns within 2.
        const from = { x: 2558, z: 3444, level: 0 };
        const to = { x: 3012, z: 3262, level: 0 };
        const plain = findRoute(from, to, { radius: 900 });
        const avoid = avoidTiles(from, 900, { padding: 0, keepOpen: [{ ...from, r: 1 }, { ...to, r: 2 }] });
        const safe = findRoute(from, to, { radius: 900, avoid });
        expect(plain.ok).toBe(true);
        expect(safe.ok).toBe(true);
        const exposure = (path: Array<{ x: number; z: number }>) =>
            path.filter(p => avoid.has(`${p.x},${p.z}`)).length;
        // Measured 2026-12-01: 49 danger tiles -> 5, for +104 tiles (688 -> 792).
        expect(safe.dangerTiles).toBe(exposure(safe.path));
        expect(safe.dangerTiles!).toBeLessThanOrEqual(exposure(plain.path) / 4);
        expect(safe.tiles).toBeLessThan(plain.tiles * 1.5);
    });

    test('pricing danger can find a clean route where a partial one exists', () => {
        const from = { x: 2554, z: 9844, level: 0 };   // Glarial's tomb landing
        const to = { x: 2530, z: 9844, level: 0 };     // the chest
        const avoid = avoidTiles(from, 80, { padding: 0, keepOpen: [{ ...from, r: 1 }] });
        const safe = findRoute(from, to, { radius: 120, avoid });
        expect(safe.ok).toBe(true);
        expect(safe.dangerTiles).toBe(0);
    });

    test('without a danger field nothing changes', () => {
        const from = { x: 3222, z: 3218, level: 0 };
        const to = { x: 3091, z: 3243, level: 0 };
        const plain = findRoute(from, to, { radius: 400 });
        const withEmpty = findRoute(from, to, { radius: 400, avoid: new Set() });
        expect(withEmpty.tiles).toBe(plain.tiles);
        expect(withEmpty.dangerTiles).toBe(0);
    });
});

describe('script-opened tiles (a wall in the data that a quest script removes)', () => {
    // Draynor Manor's secret room is ringed by map-placed `inviswall` locs; `manor_bookcase_door`
    // removes them at runtime. The snapshot cannot know that, so a caller declares the tiles.
    const ROOM: Array<[number, number]> = (() => {
        const tiles: Array<[number, number]> = [];
        for (let x = 3087; x <= 3096; x++) for (let z = 3356; z <= 3366; z++) tiles.push([x, z]);
        return tiles;
    })();

    test('the pocket behind the secret door is sealed without the declaration', () => {
        const r = findRoute({ x: 3090, z: 3363, level: 0 }, { x: 3092, z: 3363, level: 0 }, { radius: 40 });
        expect(r.ok).toBe(false);
    });

    test('declaring the opened tiles opens exactly that route, and only for that query', () => {
        const open = findRoute({ x: 3090, z: 3363, level: 0 }, { x: 3092, z: 3363, level: 0 }, { radius: 40, openTiles: ROOM });
        expect(open.ok).toBe(true);
        expect(open.tiles).toBe(2);
        // Restored afterwards: nothing else inherits the opened walls.
        const again = findRoute({ x: 3090, z: 3363, level: 0 }, { x: 3092, z: 3363, level: 0 }, { radius: 40 });
        expect(again.ok).toBe(false);
    });

    test('the bookcase landing reaches the basement ladder once the room is declared open', () => {
        const r = findRoute({ x: 3096, z: 3358, level: 0 }, { x: 3092, z: 3362, level: 0 }, { radius: 40, approachRadius: 2, openTiles: ROOM });
        expect(r.ok).toBe(true);
        expect(r.target).toEqual({ x: 3092, z: 3362, level: 0 });
    });
});

// Where a loc can be operated from (issue #40). The failure mode this pins down is silent: an op
// dispatched from a tile the loc does not accept is dropped by the server with no message and no
// `opRejectedCount` bump, so "success: true, nothing happened" is all a program sees. The predicate
// is `rsmod.reached` with the same arguments the engine's `Player.inOperableDistance` passes.
describe('loc reach (the tiles an op is accepted from)', () => {
    // Draynor Manor's L1->L2 spiral stairs: map-placed `spiralstairs#1738`, 2x2 at (3104,3362),
    // shape 10, angle 3 (m48_52.jm2 line `1 32 34: 1738 10 3`).
    const STAIRS = { x: 3104, z: 3362, level: 1, width: 2, length: 2, shape: 10, angle: 3 };

    test('the operable side is measured, not assumed: east and south, never north', () => {
        const tiles = operableTiles(STAIRS).map(t => `${t.x},${t.z}`);
        expect(tiles).toContain('3106,3362'); // where w20 actually climbed from, 2026-12-05
        expect(tiles).toContain('3106,3363');
        // The north side is adjacent to the footprints and looks right; the server refuses it, and
        // every one of w21's eight-neighbour retries came from here.
        expect(tiles.some(t => t.endsWith(',3361'))).toBe(false);
    });

    test('an approach tile comes from that set and is actually routable', () => {
        const from = { x: 3103, z: 3361, level: 1 };
        const found = operableApproach(from, STAIRS, { radius: 60 });
        expect(found).not.toBeNull();
        // Which member of the set is preferred is a tie-break, not a claim: several sides satisfy
        // the predicate. What must hold is that the answer is inside the set and the route exists —
        // the caller retries the next candidate if the server refuses this one.
        const set = operableTiles(STAIRS).map(t => `${t.x},${t.z}`);
        expect(set).toContain(`${found!.tile.x},${found!.tile.z}`);
        expect(found!.route.ok).toBe(true);
    });
});
