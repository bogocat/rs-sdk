// Offline routing over the server's own collision map — the instrument tile probing was missing.
//
// Why: `walkTo` asks the *client's* pathfinder, which is correct but opaque when it fails. A
// session spent probing tiles around the Tree Gnome Village (see #29) produced "16 legs south,
// every one stops at z~3412" and no explanation. The same question answered from
// `sdk/collision-data.json` takes 150 ms and returns a fact instead of a dead end:
//
//   the hollowed rock sits in a region of 10,869 tiles that has no walkable adjacency to the
//   open world at all. There is nothing to probe.
//
// The distinction that matters, and that `isTileWalkable` cannot express:
//
//   - a tile is *blocked* when a loc or floor flag stands on it (a hedge, a rock, a wall);
//   - two walkable tiles are *disconnected* when a wall flag sits on the edge between them.
//
// `rsmod.canTravel(level, x, z, dx, dz, …)` is the direction-aware predicate — the same one the
// engine uses — so BFS over it is the server's own notion of reachable. `isTileWalkable` alone
// would happily route a bot through a hedge, which is exactly the mistake that cost a session.
//
// Two more things this gets right, both learned the hard way:
//
// 1. **A destination is usually a loc, and a loc's tile is blocked.** Asking to route to
//    (2408,3417) — the hollowed rock, a 4x4 loc — returns nothing no matter how good the
//    router is. So an unwalkable destination is resolved to the nearest walkable *approach*
//    tile, and `forceapproach` (a client-side range check) means the approach has to be the
//    right side, not merely the closest.
//
// 2. **The path is not the output; the corners are.** The client pathfinds each leg itself, so
//    the useful product is a handful of waypoints a program can walk in order, plus a re-plan
//    from wherever the player actually is after each leg.

import * as rsmod from '../../server/vendor/rsmod-pathfinder';
import { activeCollision, collision, type CollisionProvider } from './collision-provider';

export type Tile = { x: number; z: number; level: number };

export type RegionInfo = {
    level: number;
    size: number;
    bbox: { minX: number; maxX: number; minZ: number; maxZ: number };
    /** True when BFS hit the search bound instead of a wall — the size is then a floor, not a fact. */
    bounded: boolean;
};

export type RouteResult = {
    ok: boolean;
    from: Tile;
    /** The destination asked for. */
    to: Tile;
    /** The tile actually routed to (differs from `to` when it was blocked and an approach was used). */
    target: Tile | null;
    adjusted: boolean;
    /** Tiles walked, 0 when there is no route. */
    tiles: number;
    /** Turn points: source, every change of direction, target. */
    waypoints: Tile[];
    /** Every tile of the path, in order. */
    path: Tile[];
    /** Reachable-region summary. Populated on failure, or on success with `explain`. */
    region?: RegionInfo;
    /** True when an `avoid` set was supplied and the route found one that respects it. */
    detoured?: boolean;
    /**
     * True when an `avoid` set was supplied and **no** route respected it, so the direct route was
     * used. Not an error: the danger field sometimes saturates a corridor (the White Wolf pass, the
     * fire-giant room), and refusing to move is worse than walking through. Callers that care
     * should treat this as "you will take hits, mitigate them" — prayer, food, more HP.
     */
    avoidFailed?: boolean;
    /** Danger tiles the chosen path still crosses (0 when the route is clean). */
    dangerTiles?: number;
    /** Extra tiles paid for the detour (0 when the direct route was already safe). */
    detourCost?: number;
    reason?: string;
};

export type RouteOptions = {
    /** BFS bound, in tiles, from the source. */
    radius?: number;
    /**
     * How far to search for a walkable approach tile when the destination is blocked.
     * 0 disables approach resolution (route exactly to `to`).
     */
    approachRadius?: number;
    /** Compute the reachable-region summary even when the route succeeds. */
    explain?: boolean;
    /**
     * Tiles to route around — in practice the danger field from `scripts/lib/hostiles.ts`
     * (every tile within a hostile NPC's `huntrange` of its spawn). The safe route is used when one
     * exists and it is not absurdly longer than the direct one; otherwise the direct route wins and
     * `detoured` says so, because a bot that refuses to move is worse off than one that takes a hit.
     */
    avoid?: Set<string>;
    /**
     * Price of stepping onto a danger tile, in tiles (default 25). One tile of danger is worth a
     * 25-tile detour: enough to prefer the quiet side of a room, cheap enough to still walk through
     * a corridor that has no quiet side.
     */
    penalty?: number;
    /**
     * Tiles a content script has *opened* at runtime. Some quest geometry is a literal wall in the
     * map data — Draynor Manor's secret room is ringed by `inviswall` locs — and the only thing that
     * makes it passable is a script (`manor_bookcase_door` runs `loc_change(inviswall, 3)` when the
     * bookcase is searched). The exported collision keeps the walls, so a caller who knows the door
     * is open names the tiles and they are unmasked for this query only, exactly the way
     * `initPathfinding` unmasks doors. Restored before returning, so nothing else inherits them.
     */
    openTiles?: Array<[number, number]>;
    /**
     * Preferred side to approach a blocked destination from, as a unit direction — the client
     * enforces `forceapproach` on the loc's config (`gnome_caveentrance` is `forceapproach=west`),
     * so the nearest walkable tile is not necessarily one you can interact from. Candidates in
     * this half-plane are tried first, then the rest as a fallback.
     */
    preferDir?: readonly [number, number];
};

const DIRS: ReadonlyArray<readonly [number, number]> = [
    [0, -1], [1, 0], [0, 1], [-1, 0],
    [1, -1], [1, 1], [-1, 1], [-1, -1],
];

/**
 * Install the engine export as this run's map, unless one is already installed.
 *
 * Kept because every existing caller says `ensureCollision()` before routing, and that call is a
 * perfectly good statement of *what* it wants. The difference now is that it is a choice of provider
 * rather than an import side effect: a T2 run installs the client map instead (see
 * `collision-client.ts`), and nothing in this file cares which.
 */
export function ensureCollision(): void {
    if (!activeCollision()) {
        throw new Error(
            'no collision provider installed: call `await selectExportCollision()` (T1, this server\'s ' +
                'export) or `await useClientCollision({...})` (T2, the map a client builds) before routing'
        );
    }
}

/** Load and install the T1 provider (the engine export). Returns it for callers that want it. */
export async function selectExportCollision(): Promise<CollisionProvider> {
    const { exportCollision } = await import('./collision-export');
    const { useCollision } = await import('./collision-provider');
    return useCollision(exportCollision);
}

export function walkable(level: number, x: number, z: number): boolean {
    ensureCollision();
    return collision().walkable(level, x, z);
}

/** Can the player step from (x,z) by (dx,dz)? Direction-aware: respects wall flags between tiles. */
export function canStep(level: number, x: number, z: number, dx: number, dz: number): boolean {
    ensureCollision();
    return collision().canStep(level, x, z, dx, dz);
}

/** The eight neighbours of a tile that the player could step onto. */
export function neighbours(level: number, x: number, z: number): Tile[] {
    const out: Tile[] = [];
    for (const [dx, dz] of DIRS) {
        if (canStep(level, x, z, dx, dz)) out.push({ x: x + dx, z: z + dz, level });
    }
    return out;
}

/**
 * Walkable tiles near `(x,z)`, nearest first — the candidate approaches for a blocked
 * destination. Ring order is Chebyshev distance, so `[0]` is the closest one.
 */
export function approachCandidates(
    level: number, x: number, z: number, maxRadius: number,
): Tile[] {
    ensureCollision();
    if (walkable(level, x, z)) return [{ x, z, level }];
    const out: Tile[] = [];
    for (let r = 1; r <= maxRadius; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dz = -r; dz <= r; dz++) {
                // Ring only: at least one coordinate on the boundary.
                if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
                const nx = x + dx, nz = z + dz;
                if (walkable(level, nx, nz)) out.push({ x: nx, z: nz, level });
            }
        }
        if (out.length) return out;
    }
    return out;
}

/**
 * Sort approach candidates so the ones on the preferred side come first, preserving ring order
 * within each group. Without a preference this is the identity.
 */
function orderedByPreference(
    candidates: Tile[], to: Tile, preferDir?: readonly [number, number],
): Tile[] {
    if (!preferDir) return candidates;
    const [px, pz] = preferDir;
    const onPreferredSide = (t: Tile) => {
        const dx = Math.sign(t.x - to.x);
        const dz = Math.sign(t.z - to.z);
        // A tile is on the preferred side when its offset is aligned with the preference.
        return (px === 0 || dx === px) && (pz === 0 || dz === pz) && (dx !== 0 || dz !== 0);
    };
    return [...candidates.filter(onPreferredSide), ...candidates.filter(t => !onPreferredSide(t))];
}

function key(x: number, z: number): string {
    return `${x},${z}`;
}

/**
 * BFS the whole reachable region from a tile — used to explain failures and to find the
 * frontier where a sealed area meets the world.
 */
export function reachableRegion(level: number, x: number, z: number, radius: number): RegionInfo & { tiles: Set<string> } {
    ensureCollision();
    const start = key(x, z);
    const seen = new Set<string>([start]);
    let frontier: Array<readonly [number, number]> = [[x, z]];
    let minX = x, maxX = x, minZ = z, maxZ = z;
    let bounded = false;
    while (frontier.length) {
        const next: Array<readonly [number, number]> = [];
        for (const [cx, cz] of frontier) {
            for (const [dx, dz] of DIRS) {
                const nx = cx + dx, nz = cz + dz;
                if (Math.abs(nx - x) > radius || Math.abs(nz - z) > radius) { bounded = true; continue; }
                const k = key(nx, nz);
                if (seen.has(k)) continue;
                if (!canStep(level, cx, cz, dx, dz)) continue;
                seen.add(k);
                next.push([nx, nz]);
                if (nx < minX) minX = nx;
                if (nx > maxX) maxX = nx;
                if (nz < minZ) minZ = nz;
                if (nz > maxZ) maxZ = nz;
            }
        }
        frontier = next;
    }
    return { level, size: seen.size, bbox: { minX, maxX, minZ, maxZ }, bounded, tiles: seen };
}

type Bfs = {
    path: Array<readonly [number, number]> | null;
    end: readonly [number, number] | null;
    visited: number;
    bounded: boolean;
    nearest: { x: number; z: number; d: number } | null;
};

/**
 * Cheapest path to one target, with an optional *cost* field.
 *
 * Plain BFS breaks on danger: the field around hostile spawns covers 8-37% of the walkable tiles in
 * the rooms we care about and 7% of the White Wolf pass, and "block every dangerous tile" usually
 * finds no route at all — the fallback then walks the same path anyway (measured 2026-12-01). So
 * danger is a **price**, not a wall: charging 25 tiles per danger tile always produces a route
 * (graceful degradation), prefers the quiet side of a corridor when there is one, and still walks
 * through when there is not. Uniform cost 1 is exactly a BFS, so this is the only search.
 */
/** The unpriced case, as a plain BFS: no heap, ~3x faster, and it is the common case. */
function bfsPlain(
    level: number, sx: number, sz: number, tx: number, tz: number, radius: number,
): Bfs {
    ensureCollision();
    const start = key(sx, sz);
    const prev = new Map<string, string | null>([[start, null]]);
    let frontier: Array<readonly [number, number]> = [[sx, sz]];
    let visited = 0;
    let bounded = false;
    let nearest: { x: number; z: number; d: number } | null = null;
    const cheb = (x: number, z: number) => Math.max(Math.abs(x - tx), Math.abs(z - tz));
    while (frontier.length) {
        const next: Array<readonly [number, number]> = [];
        for (const [cx, cz] of frontier) {
            visited++;
            if (cx === tx && cz === tz) {
                const path: Array<readonly [number, number]> = [];
                let cursor: string | null = key(cx, cz);
                while (cursor) {
                    const [px, pz] = cursor.split(',').map(Number) as [number, number];
                    path.push([px, pz]);
                    cursor = prev.get(cursor) ?? null;
                }
                path.reverse();
                return { path, end: [tx, tz], visited, bounded, nearest: { x: tx, z: tz, d: 0 } };
            }
            for (const [dx, dz] of DIRS) {
                const nx = cx + dx, nz = cz + dz;
                if (Math.abs(nx - sx) > radius || Math.abs(nz - sz) > radius) { bounded = true; continue; }
                const nk = key(nx, nz);
                if (prev.has(nk)) continue;
                if (!canStep(level, cx, cz, dx, dz)) continue;
                prev.set(nk, key(cx, cz));
                const d = cheb(nx, nz);
                if (!nearest || d < nearest.d) nearest = { x: nx, z: nz, d };
                next.push([nx, nz]);
            }
        }
        frontier = next;
    }
    return { path: null, end: null, visited, bounded, nearest };
}

function search(
    level: number, sx: number, sz: number, tx: number, tz: number, radius: number,
    options: { penalty?: Set<string>; penaltyCost?: number } = {},
): Bfs {
    if (!options.penalty?.size) return bfsPlain(level, sx, sz, tx, tz, radius);
    ensureCollision();
    const start = key(sx, sz);
    const penaltyCost = options.penaltyCost ?? 25;
    const prev = new Map<string, string | null>([[start, null]]);
    const best = new Map<string, number>([[start, 0]]);
    let visited = 0;
    let bounded = false;
    let nearest: { x: number; z: number; d: number } | null = null;
    const cheb = (x: number, z: number) => Math.max(Math.abs(x - tx), Math.abs(z - tz));

    if (sx === tx && sz === tz) {
        return { path: [[sx, sz]], end: [sx, sz], visited: 1, bounded: false, nearest: { x: tx, z: tz, d: 0 } };
    }

    const heap: Array<[number, number, number]> = [[0, sx, sz]];
    const push = (cost: number, x: number, z: number) => {
        heap.push([cost, x, z]);
        let i = heap.length - 1;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (heap[parent]![0] <= heap[i]![0]) break;
            [heap[parent], heap[i]] = [heap[i]!, heap[parent]!];
            i = parent;
        }
    };
    const pop = (): [number, number, number] | undefined => {
        const top = heap[0];
        const last = heap.pop();
        if (heap.length && last) {
            heap[0] = last;
            let i = 0;
            for (;;) {
                const l = i * 2 + 1, r = l + 1;
                let smallest = i;
                if (l < heap.length && heap[l]![0] < heap[smallest]![0]) smallest = l;
                if (r < heap.length && heap[r]![0] < heap[smallest]![0]) smallest = r;
                if (smallest === i) break;
                [heap[smallest], heap[i]] = [heap[i]!, heap[smallest]!];
                i = smallest;
            }
        }
        return top;
    };

    while (heap.length) {
        const [cost, cx, cz] = pop()!;
        const ck = key(cx, cz);
        if (cost > (best.get(ck) ?? Infinity)) continue; // stale entry
        visited++;
        if (cx === tx && cz === tz) {
            const path: Array<readonly [number, number]> = [];
            let cursor: string | null = ck;
            while (cursor) {
                const [px, pz] = cursor.split(',').map(Number) as [number, number];
                path.push([px, pz]);
                cursor = prev.get(cursor) ?? null;
            }
            path.reverse();
            return { path, end: [tx, tz], visited, bounded, nearest: { x: tx, z: tz, d: 0 } };
        }
        for (const [dx, dz] of DIRS) {
            const nx = cx + dx, nz = cz + dz;
            if (Math.abs(nx - sx) > radius || Math.abs(nz - sz) > radius) { bounded = true; continue; }
            const nk = key(nx, nz);
            const next = cost + 1 + (options.penalty?.has(nk) ? penaltyCost : 0);
            if (next >= (best.get(nk) ?? Infinity)) continue;
            if (!canStep(level, cx, cz, dx, dz)) continue;
            best.set(nk, next);
            prev.set(nk, ck);
            const d = cheb(nx, nz);
            if (!nearest || d < nearest.d) nearest = { x: nx, z: nz, d };
            push(next, nx, nz);
        }
    }
    return { path: null, end: null, visited, bounded, nearest };
}

/**
 * Compress a per-tile path into the handful of waypoints a program should walk.
 *
 * Turn points alone are not enough: BFS breaks ties arbitrarily, so an open run of 40 tiles can
 * arrive as 40 alternating diagonal/straight steps and turn-point compression keeps nearly all
 * of them (320 waypoints for a Lumbridge-to-Khazard walk). The useful compression is the
 * engine's own line-of-walk test — from waypoint *i*, jump to the furthest later tile that can
 * still be walked to in a straight line, then repeat. That is the same primitive the client uses
 * to decide whether it can move without pathfinding, so a smoothed leg is always walkable.
 */
export function toWaypoints(path: Tile[], level: number): Tile[] {
    if (path.length <= 2) return path;
    const smooth = (i: number): number => {
        for (let j = path.length - 1; j > i + 1; j--) {
            if (collision().hasLineOfWalk(level, path[i]!.x, path[i]!.z, path[j]!.x, path[j]!.z)) {
                return j;
            }
        }
        return i + 1;
    };
    const out: Tile[] = [path[0]!];
    let i = 0;
    while (i < path.length - 1) {
        i = smooth(i);
        out.push(path[i]!);
    }
    return out;
}

/**
 * Route from `from` to `to`.
 *
 * If `to` is blocked (a loc, a wall tile) it is resolved to the nearest walkable approach tile
 * within `approachRadius`, nearest first; each candidate is tried until one is actually
 * reachable, because "closest to the loc" and "reachable from here" are different questions and
 * the rock behind a hedge is the case where they disagree.
 */
export function findRoute(from: Tile, to: Tile, options: RouteOptions = {}): RouteResult {
    ensureCollision();
    const opened: Array<[number, number, number]> = [];
    if (options.openTiles?.length) {
        // rsmod has no raw flag getter, so the value is rebuilt by testing every bit — 22 calls per
        // tile, and it lets the tile be restored exactly instead of left open for every later query.
        for (const [tx, tz] of options.openTiles) {
            opened.push([tx, tz, collision().readFlags(from.level, tx, tz)]);
            collision().writeFlags(from.level, tx, tz, 0);
        }
    }
    try {
        return findRouteInner(from, to, options);
    } finally {
        for (const [tx, tz, flags] of opened) collision().writeFlags(from.level, tx, tz, flags);
    }
}

function findRouteInner(from: Tile, to: Tile, options: RouteOptions = {}): RouteResult {
    const radius = options.radius ?? 800;
    const approachRadius = options.approachRadius ?? 4;
    const level = from.level;

    const priced = (): Bfs => options.avoid?.size
        ? search(level, from.x, from.z, to.x, to.z, radius, { penalty: options.avoid, penaltyCost: options.penalty ?? 25 })
        : search(level, from.x, from.z, to.x, to.z, radius);
    const direct = search(level, from.x, from.z, to.x, to.z, radius);
    const searched = priced();
    const detoured = !!options.avoid?.size && !!searched.path && !!direct.path && searched.path.length > direct.path.length;
    const avoidFailed = !!options.avoid?.size && !!direct.path && !searched.path;
    const countDanger = (path: Array<readonly [number, number]> | null): number =>
        options.avoid && path ? path.reduce((n, [x, z]) => n + (options.avoid!.has(key(x, z)) ? 1 : 0), 0) : 0;

    const finish = (tile: Tile, search: Bfs, adjusted: boolean): RouteResult => {
        const path = search.path!.map(([px, pz]) => ({ x: px, z: pz, level }));
        const result: RouteResult = {
            ok: true,
            from, to,
            target: tile,
            adjusted,
            tiles: search.path!.length - 1,
            path,
            waypoints: toWaypoints(path, level),
            detoured,
            detourCost: detoured ? Math.max(0, (searched.path?.length ?? 0) - (direct.path?.length ?? 0)) : 0,
            avoidFailed,
            dangerTiles: countDanger(searched.path),
        };
        if (options.explain) {
            const region = reachableRegion(level, from.x, from.z, radius);
            result.region = { level, size: region.size, bbox: region.bbox, bounded: region.bounded };
        }
        return result;
    };

    if (searched.path) return finish(to, searched, false);

    if (approachRadius > 0) {
        for (const candidate of orderedByPreference(
            approachCandidates(level, to.x, to.z, approachRadius), to, options.preferDir,
        )) {
            if (candidate.x === from.x && candidate.z === from.z) continue;
            const attempt = options.avoid?.size
                ? search(level, from.x, from.z, candidate.x, candidate.z, radius, { penalty: options.avoid, penaltyCost: options.penalty ?? 25 })
                : search(level, from.x, from.z, candidate.x, candidate.z, radius);
            if (attempt.path) return finish(candidate, attempt, true);
        }
    }

    const region = reachableRegion(level, from.x, from.z, radius);
    const reason = !walkable(level, to.x, to.z)
        ? `destination (${to.x},${to.z}) is blocked and no approach tile within ${approachRadius} is reachable`
        : `no walkable route from (${from.x},${from.z}) to (${to.x},${to.z})`;
    return {
        ok: false,
        from, to,
        target: null,
        adjusted: false,
        tiles: 0,
        path: [],
        waypoints: [],
        region: { level, size: region.size, bbox: region.bbox, bounded: region.bounded },
        reason: searched.nearest
            ? `${reason}; closest reachable tile is (${searched.nearest.x},${searched.nearest.z}), ${searched.nearest.d} tiles away`
            : reason,
    };
}

// ------------------------------------------------------------------------------------ loc reach
//
// "Where do I have to stand to operate this loc?" is not answerable by "any adjacent tile", and
// the failure when you get it wrong is silent: the op packet reaches the server, the server's
// `Player.inOperableDistance` says no, and nothing is written back — no game message, no
// `opRejectedCount` bump (issue #40, the Draynor Manor spiral stairs).
//
// So the tile set is computed here with the engine's own predicate: `inOperableDistance` ->
// `reachedLoc` -> `rsmod.reached(level, px, pz, loc.x, loc.z, loc.width, loc.length, 1, angle,
// shape, forceapproach)`. Same wasm module, same arguments, same answer — no probing required.
//
// Measured against the live server on 2026-12-05 (Draynor `spiralstairs#1738`, 2x2 at (3104,3362),
// shape 10, angle 3): the computed set is (3106,3362), (3106,3363), (3104,3364), (3105,3364) — and
// the bot climbed from (3106,3362) while every north-side tile failed. See route.test.ts.

/** The fields of a placed loc that the reach predicate needs (`Placed` supplies all of them). */
export type LocReach = {
    x: number;
    z: number;
    level: number;
    /** `LocType.width` in tiles. Defaults to 1. */
    width?: number;
    /** `LocType.length` in tiles. Defaults to 1. */
    length?: number;
    /** Map-placed shape (the `.jm2` LOC line; `Placed.extra` for locs). Defaults to 10 (rect). */
    shape?: number;
    /** Map-placed rotation 0-3. Defaults to 0. */
    angle?: number;
    /** `LocType.forceapproach`, raw (the engine passes it unrotated). Defaults to 0. */
    forceapproach?: number;
};

/**
 * Tiles from which `loc` can be operated, nearest-first, ignoring whether they are walkable —
 * pair with `findRoute` to keep the ones the player can actually get to.
 *
 * `radius` is the Chebyshev distance outside the footprint to search (default 2, which covers
 * every `forceapproach` case; a loc that accepts an op from further away is the exception).
 */
export function operableTiles(loc: LocReach, radius = 2): Tile[] {
    ensureCollision();
    const width = loc.width ?? 1;
    const length = loc.length ?? 1;
    const shape = loc.shape ?? 10;
    const angle = loc.angle ?? 0;
    const forceapproach = loc.forceapproach ?? 0;

    const out: Tile[] = [];
    for (let dx = -radius; dx < width + radius; dx++) {
        for (let dz = -radius; dz < length + radius; dz++) {
            // The loc's own tiles are blocked by definition; skip them.
            if (dx >= 0 && dx < width && dz >= 0 && dz < length) continue;
            const x = loc.x + dx;
            const z = loc.z + dz;
            if (rsmod.reached(loc.level, x, z, loc.x, loc.z, width, length, 1, angle, shape, forceapproach)) {
                out.push({ x, z, level: loc.level });
            }
        }
    }
    // Nearest to the footprint first, then reading order, so callers get a stable preference.
    const dist = (t: Tile) => Math.max(
        Math.max(0, loc.x - t.x, t.x - (loc.x + width - 1)),
        Math.max(0, loc.z - t.z, t.z - (loc.z + length - 1)),
    );
    return out.sort((a, b) => dist(a) - dist(b) || a.x - b.x || a.z - b.z);
}

/**
 * The nearest tile from `from` that both operates `loc` and can be routed to, or null.
 * This is the answer `ensureFloor`/`climb` should have been using all along.
 */
export function operableApproach(from: Tile, loc: LocReach, options: RouteOptions = {}): { tile: Tile; route: RouteResult } | null {
    for (const candidate of operableTiles(loc, options.approachRadius ?? 2)) {
        if (candidate.x === from.x && candidate.z === from.z) {
            return { tile: candidate, route: findRoute(from, candidate, { ...options, approachRadius: 0 }) };
        }
        const route = findRoute(from, candidate, { ...options, approachRadius: 0 });
        if (route.ok) return { tile: candidate, route };
    }
    return null;
}
