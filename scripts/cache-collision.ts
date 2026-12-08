#!/usr/bin/env bun
// Does a client-built collision map agree with the engine export our scripts route on?
//
//   bun scripts/cache-collision.ts --near 3222,3218 --radius 30        # Lumbridge
//   bun scripts/cache-collision.ts --near 2511,3463 --radius 20        # the waterfall ledge
//   bun scripts/cache-collision.ts --json
//
// This is item 1 of the T2 epic (#43) and the load-bearing measurement behind `docs/DIRECTIVE.md`:
// `sdk/collision-data.json` is *this engine's* `/api/exportCollision` (T1), while the map every
// client builds is `LocIndex` (from the server's public `/ondemand.zip` + `versionlist<CRC>`, the
// same two URLs the browser client fetches) fed through the browser's own `CollisionMap` via
// `CollisionBuilder` (T2). If those agree tile-by-tile and direction-by-direction on real ground,
// the routing library has a portable backend and only the code path has to change.
//
// The comparison is behavioural, not bitwise: rsmod's flags and the client's flags are different
// assignments of the same facts, so asking "may I step north?" of both is the only test that
// cannot be fooled by a remapped constant.
//
// Two differences are expected and are excluded rather than papered over:
//   - **doors**: `sdk/pathfinding` unmasks door tiles at load (2,713 of them) because the client
//     opens doors before routing; the static index has them as placed. Excluded by coordinate.
//   - **build-area edges**: the client clips the outer ring of its 104x104 build area, so only the
//     interior is compared.

import { canStep, selectExportCollision, walkable } from './lib/route.js';

// The webclient package is type-checked by its own config (`bun run typecheck:webclient`), which is
// where `#/...` resolves; the root config has no such paths, so these are loaded *untyped* on
// purpose. That is not sloppiness, it is the seam: the client package owns its own types, and this
// script owns the comparison. It also means a client refactor cannot silently change what is being
// measured here without breaking the run — which is the behaviour I want from an oracle.
const LITE = '../server/webclient/src';
type AnyModule = Record<string, any>;
async function liteModule(path: string): Promise<AnyModule> {
    return (await import(/* @vite-ignore */ `${LITE}/${path}` as string)) as AnyModule;
}

// The lite client's own DOM shim (session.ts imports it too): the config decoders touch `document`
// at import time even when nothing draws.
await liteModule('lite/dom-shim.ts');
const { loadCache } = await liteModule('lite/cache.ts');
const { LocIndex } = await liteModule('lite/world/LocIndex.ts');
const { buildCollision } = await liteModule('lite/world/CollisionBuilder.ts');
const collisionModule = await liteModule('dash3d/CollisionMap.ts');
const CollisionMap = collisionModule.default;
const { BuildArea } = collisionModule;
const { CollisionFlag } = await liteModule('dash3d/CollisionFlag.ts');

const ORIGIN = process.env.GAME_ORIGIN ?? 'http://127.0.0.1:8888';
const CACHE_DIR = process.env.LITE_CACHE_DIR ?? `${process.env.HOME}/.cache/rs-sdk-lite`;

/** The client builds a 104x104 area; the outer ring is clipped, so compare the interior. */
const CLIP = 12;

type Diff = { x: number; z: number; level: number; dir: string; t1: boolean; t2: boolean };

function arg(name: string, fallback?: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : fallback;
}

const near = (arg('near') ?? '3222,3218').split(',').map(Number) as [number, number];
const [nearX, nearZ] = [near[0]!, near[1]!];
const radius = Number(arg('radius') ?? 30);
const json = process.argv.includes('--json');

// ---- T2: the map a client builds from the public cache -------------------------------------

const { checksums } = await loadCache({ origin: ORIGIN, cacheDir: CACHE_DIR, members: true, quiet: true });
const index = await LocIndex.load({ origin: ORIGIN, cacheDir: CACHE_DIR, versionlistCrc: checksums[5], quiet: true });

// Base the build area so the target sits in its middle: a client centres itself at ~(x-52, z-52).
const baseX = nearX - (BuildArea.SIZE >> 1);
const baseZ = nearZ - (BuildArea.SIZE >> 1);

const maps: any[] = [null, null, null, null];
buildCollision(index, baseX, baseZ, maps);

const sceneOf = (x: number, z: number) => ({ x: x - baseX, z: z - baseZ });

/** The client's own direction test (lite/movement.ts): may I step from (x,z) by (dx,dz)? */
function t2CanStep(level: number, x: number, z: number, dx: number, dz: number): boolean {
    const map = maps[level];
    if (!map) return false;
    const { x: sx, z: sz } = sceneOf(x, z);
    if (sx <= 0 || sz <= 0 || sx >= BuildArea.SIZE - 1 || sz >= BuildArea.SIZE - 1) return false;
    const flags = map.flags;
    const site = CollisionMap.index(sx, sz);
    const bit = dz === -1 ? CollisionFlag.PL_WALK_N : dz === 1 ? CollisionFlag.PL_WALK_S : dx === -1 ? CollisionFlag.PL_WALK_W : CollisionFlag.PL_WALK_E;
    return (flags[site]! & bit) === CollisionFlag._OPEN;
}

/**
 * Can the client's map walk from A to B? Same direction rule as `lite/movement.ts`: a step is legal
 * when the source tile allows the direction *and* the destination tile allows the opposite one.
 * This is the comparison that matters — a single direction bit can disagree at the edge of a piece
 * of scenery while every route the bot would actually take is identical.
 */
function t2Reachable(level: number, from: { x: number; z: number }, to: { x: number; z: number }, bound = 60): boolean {
    const map = maps[level];
    if (!map) return false;
    const start = sceneOf(from.x, from.z);
    const goal = sceneOf(to.x, to.z);
    const inside = (x: number, z: number) => x >= CLIP && z >= CLIP && x < BuildArea.SIZE - CLIP && z < BuildArea.SIZE - CLIP;
    if (!inside(start.x, start.z) || !inside(goal.x, goal.z)) return false;

    const steps: Array<[number, number, number, number]> = [
        [0, -1, CollisionFlag.PL_WALK_N, CollisionFlag.PL_WALK_S],
        [1, 0, CollisionFlag.PL_WALK_E, CollisionFlag.PL_WALK_W],
        [0, 1, CollisionFlag.PL_WALK_S, CollisionFlag.PL_WALK_N],
        [-1, 0, CollisionFlag.PL_WALK_W, CollisionFlag.PL_WALK_E],
    ];
    const flags = map.flags;
    const seen = new Uint8Array(BuildArea.SIZE * BuildArea.SIZE);
    const queue: number[] = [CollisionMap.index(start.x, start.z)];
    seen[queue[0]!] = 1;
    let head = 0;
    let visited = 0;
    while (head < queue.length && visited < bound * bound * 4) {
        const site = queue[head++]!;
        visited++;
        const x = Math.floor(site / BuildArea.SIZE);
        const z = site % BuildArea.SIZE;
        if (x === goal.x && z === goal.z) return true;
        for (const [dx, dz, srcBit, dstBit] of steps) {
            const nx = x + dx;
            const nz = z + dz;
            if (!inside(nx, nz)) continue;
            const nSite = CollisionMap.index(nx, nz);
            if (seen[nSite]) continue;
            if ((flags[site]! & srcBit) !== CollisionFlag._OPEN) continue;
            if ((flags[nSite]! & dstBit) !== CollisionFlag._OPEN) continue;
            seen[nSite] = 1;
            queue.push(nSite);
        }
    }
    return false;
}

// ---- T1: the engine export our scripts route on --------------------------------------------

await selectExportCollision();

type DoorRow = [number, number, number] | { x: number; z: number; level: number };
const exported = (await import('../sdk/collision-data.json', { with: { type: 'json' } })).default as unknown as {
    doors?: DoorRow[];
};
const doorKeys = new Set<string>();
for (const d of exported.doors ?? []) {
    if (Array.isArray(d)) doorKeys.add(`${d[0]},${d[1]},${d[2]}`);
    else doorKeys.add(`${d.x},${d.z},${d.level}`);
}

// ---- compare --------------------------------------------------------------------------------

const DIRS: Array<[string, number, number]> = [['N', 0, -1], ['E', 1, 0], ['S', 0, 1], ['W', -1, 0]];
const diffs: Diff[] = [];
let compared = 0;
let skippedDoor = 0;
let skippedEdge = 0;

for (const level of [0, 1, 2]) {
    for (let x = nearX - radius; x <= nearX + radius; x++) {
        for (let z = nearZ - radius; z <= nearZ + radius; z++) {
            const { x: sx, z: sz } = sceneOf(x, z);
            if (sx < CLIP || sz < CLIP || sx >= BuildArea.SIZE - CLIP || sz >= BuildArea.SIZE - CLIP) {
                skippedEdge++;
                continue;
            }
            if (doorKeys.has(`${x},${z},${level}`)) {
                skippedDoor++;
                continue;
            }
            for (const [name, dx, dz] of DIRS) {
                const t1 = canStep(level, x, z, dx, dz);
                const t2 = t2CanStep(level, x, z, dx, dz);
                compared++;
                if (t1 !== t2) diffs.push({ x, z, level, dir: name, t1, t2 });
            }
        }
    }
}

// Reachable-set comparison: the verdict. Sample pairs were the wrong instrument — a pair whose
// start tile one side considers blocked proves nothing about routing, and it dominated the first
// run (44/44 "disagreements" were starts the client map blocks). Same start tile, both sides, compare
// the sets.

/** The client's BFS over a box around the start, same direction rule as lite/movement.ts. */
function t2ReachableSet(level: number, from: { x: number; z: number }, box: { x0: number; z0: number; x1: number; z1: number }): Set<string> {
    const out = new Set<string>();
    const map = maps[level];
    if (!map) return out;
    const inside = (x: number, z: number) => x >= box.x0 && z >= box.z0 && x <= box.x1 && z <= box.z1;
    const sceneInside = (sx: number, sz: number) => sx >= CLIP && sz >= CLIP && sx < BuildArea.SIZE - CLIP && sz < BuildArea.SIZE - CLIP;
    const steps: Array<[number, number, number, number]> = [
        [0, -1, CollisionFlag.PL_WALK_N, CollisionFlag.PL_WALK_S],
        [1, 0, CollisionFlag.PL_WALK_E, CollisionFlag.PL_WALK_W],
        [0, 1, CollisionFlag.PL_WALK_S, CollisionFlag.PL_WALK_N],
        [-1, 0, CollisionFlag.PL_WALK_W, CollisionFlag.PL_WALK_E],
    ];
    const flags = map.flags;
    const startScene = sceneOf(from.x, from.z);
    if (!sceneInside(startScene.x, startScene.z)) return out;
    const seen = new Set<number>([CollisionMap.index(startScene.x, startScene.z)]);
    const queue: number[] = [CollisionMap.index(startScene.x, startScene.z)];
    for (let head = 0; head < queue.length; head++) {
        const site = queue[head]!;
        const x = Math.floor(site / BuildArea.SIZE);
        const z = site % BuildArea.SIZE;
        if (inside(x + baseX, z + baseZ)) out.add(`${x + baseX},${z + baseZ}`);
        for (const [dx, dz, srcBit, dstBit] of steps) {
            const nx = x + dx;
            const nz = z + dz;
            if (!sceneInside(nx, nz)) continue;
            const nSite = CollisionMap.index(nx, nz);
            if (seen.has(nSite)) continue;
            if ((flags[site]! & srcBit) !== CollisionFlag._OPEN) continue;
            if ((flags[nSite]! & dstBit) !== CollisionFlag._OPEN) continue;
            seen.add(nSite);
            queue.push(nSite);
        }
    }
    return out;
}

const box = { x0: nearX - radius, z0: nearZ - radius, x1: nearX + radius, z1: nearZ + radius };

/** T1: the same flood, over the export. `findRoute` per tile would be 40k BFS runs; walkable+reach is enough. */
function t1ReachableSet(level: number, from: { x: number; z: number }): Set<string> {
    const out = new Set<string>();
    const seen = new Set<string>([`${from.x},${from.z}`]);
    const queue: Array<[number, number]> = [[from.x, from.z]];
    for (let head = 0; head < queue.length; head++) {
        const [x, z] = queue[head]!;
        if (x >= box.x0 && x <= box.x1 && z >= box.z0 && z <= box.z1) out.add(`${x},${z}`);
        for (const [dx, dz] of [[0, -1], [1, 0], [0, 1], [-1, 0]] as const) {
            const nx = x + dx;
            const nz = z + dz;
            if (nx < box.x0 || nx > box.x1 || nz < box.z0 || nz > box.z1) continue;
            const key = `${nx},${nz}`;
            if (seen.has(key)) continue;
            if (!canStep(level, x, z, dx, dz)) continue;
            seen.add(key);
            queue.push([nx, nz]);
        }
    }
    return out;
}

// Try to start somewhere both sides agree is standable, nearest to --near first.
let reachStart: { x: number; z: number } | null = null;
for (let r = 0; r <= radius && !reachStart; r++) {
    for (let dx = -r; dx <= r && !reachStart; dx++) {
        for (let dz = -r; dz <= r && !reachStart; dz++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            const x = nearX + dx;
            const z = nearZ + dz;
            const scene = sceneOf(x, z);
            if (scene.x < CLIP || scene.z < CLIP || scene.x >= BuildArea.SIZE - CLIP || scene.z >= BuildArea.SIZE - CLIP) continue;
            const t2Open = (maps[0]!.flags[CollisionMap.index(scene.x, scene.z)]! & CollisionFlag.SQ_BLOCKED) === 0;
            if (t2Open && walkable(0, x, z)) reachStart = { x, z };
        }
    }
}

const t1Set = reachStart ? t1ReachableSet(0, reachStart) : new Set<string>();
const t2Set = reachStart ? t2ReachableSet(0, reachStart, box) : new Set<string>();
const t1Only = [...t1Set].filter(k => !t2Set.has(k));
const t2Only = [...t2Set].filter(k => !t1Set.has(k));
const both = [...t1Set].filter(k => t2Set.has(k));

const report = {
    origin: ORIGIN,
    near,
    radius,
    base: [baseX, baseZ],
    compared,
    skippedDoor,
    skippedEdge,
    mismatches: diffs.length,
    rate: compared ? +(100 * (diffs.length / compared)).toFixed(3) : 0,
    // Grouped so a systematic difference (one region, one level, one direction) is visible at a glance
    byLevel: [0, 1, 2].map(l => ({ level: l, n: diffs.filter(d => d.level === l).length })),
    byDir: DIRS.map(([name]) => ({ dir: name, n: diffs.filter(d => d.dir === name).length })),
    sample: diffs.slice(0, 20),
    reachability: {
        start: reachStart,
        t1: t1Set.size,
        t2: t2Set.size,
        both: both.length,
        t1Only: t1Only.length,
        t2Only: t2Only.length,
        t1OnlySample: t1Only.slice(0, 10),
        t2OnlySample: t2Only.slice(0, 10),
    },
};

if (json) {
    console.log(JSON.stringify(report, null, 2));
} else {
    console.log(`T1 export vs T2 client-built collision — ${ORIGIN} near (${nearX},${nearZ}) r=${radius}`);
    console.log(`  compared ${compared} direction-tests (skipped ${skippedDoor} door tiles, ${skippedEdge} build-area edge tiles)`);
    console.log(`  mismatches ${diffs.length} (${report.rate}%)  by level ${JSON.stringify(report.byLevel)}  by dir ${JSON.stringify(report.byDir)}`);
    for (const d of report.sample) {
        console.log(`    (${d.x},${d.z}) L${d.level} ${d.dir}: export=${d.t1 ? 'open' : 'blocked'} client=${d.t2 ? 'open' : 'blocked'}`);
    }
    const r = report.reachability;
    console.log(`  reachable set from (${r.start ? r.start.x + ',' + r.start.z : 'none'}): export ${r.t1}, client ${r.t2}, both ${r.both}, export-only ${r.t1Only}, client-only ${r.t2Only}`);
    if (r.t1OnlySample.length) console.log(`    export-only e.g. ${r.t1OnlySample.join(' ')}`);
    if (r.t2OnlySample.length) console.log(`    client-only e.g. ${r.t2OnlySample.join(' ')}`);
}

// Any mismatch is a finding, not a failure of the build: exit 0 so a sweep can collect regions,
// and let the caller decide (the test in scripts/test asserts on a specific region).
