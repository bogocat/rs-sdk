#!/usr/bin/env bun
// Route over the server's collision map — and, when there is no route, say why and what is
// standing in the way.
//
//   bun scripts/route.ts 2407 3411 2408 3417          # route (auto-approaches a blocked target)
//   bun scripts/route.ts 3222 3218 2533 3155 --path   # every tile, not just the corners
//   bun scripts/route.ts 2407 3411 2408 3417 --frontier   # what could get me in? (locs on the seam)
//   bun scripts/route.ts ... --json                   # waypoints for a program to consume
//
// Why this exists (issue #29): a session was spent walking approach tiles at the Tree Gnome
// Village because `walkTo` reports "the rest is unroutable (locked door or separate room?)" and
// stops. That message is a guess. The collision data answers the same question in 150 ms and
// returns a fact — in that case, that the hollowed rock sits in a region with *no walkable
// adjacency to the open world at all*, so there was never a tile to probe.
//
// The distinction: a tile is blocked (a loc stands on it) vs two walkable tiles are
// disconnected (a wall flag sits on the edge between them). `isTileWalkable` only expresses the
// first; this BFS uses `rsmod.canTravel`, which is direction-aware and is the engine's own
// predicate.
//
// Reading the output:
//   "approach"  the destination tile is blocked (usually a loc); the route goes to the nearest
//               walkable tile instead — that is the tile you then interact *from*.
//   "sealed"    the region containing the start has no walkable path to the destination. Use
//               --frontier: it lists the locs with movement ops standing on the seam, which is
//               how a non-walking entrance (squeeze-through, ladder, telejump) shows up.

import { findRoute, reachableRegion, canStep, walkable, selectExportCollision, type Tile } from './lib/route';
import { avoidTiles, hostilesNear, describe } from './lib/hostiles';
import { findPlaced, type Placed } from './world-index';

const MOVEMENT_OPS = /open|squeeze|enter|climb|swim|teleport|search|pass|through|descend|ascend/i;

function usage(): never {
    console.error(
        [
            'usage: bun scripts/route.ts <srcX> <srcZ> <destX> <destZ> [options]',
            '',
            '  --level N        plane to route on (default 0; basements are z>6400 on level 0)',
            '  --radius N       BFS bound in tiles from the source (default 400)',
            '  --approach N     search radius for a walkable approach tile (default 4)',
            '  --json           machine-readable output',
            '  --path           print every tile of the path, not just the corners',
            '  --prefer N,E,S,W approach a blocked destination from this side first (forceapproach)',
            '  --avoid-hostiles [N]  route around every tile within N of a hostile spawn (default 0 =',
            '                   its own huntrange). Falls back to the direct route when no safe one exists',
            '  --hostiles N     list hostile spawns within N tiles of the source and exit',
            '  --frontier       on failure, list locs with movement ops on the sealed seam',
            '  --explain        always print the region summary',
        ].join('\n'),
    );
    process.exit(2);
}

const argv = process.argv.slice(2);
const nums: number[] = [];
const opt = (name: string, fallback: number): number => {
    const i = argv.indexOf(name);
    if (i === -1) return fallback;
    const v = Number(argv[i + 1]);
    if (!Number.isFinite(v)) usage();
    argv.splice(i, 2);
    return v;
};
const flag = (name: string): boolean => {
    const i = argv.indexOf(name);
    if (i === -1) return false;
    argv.splice(i, 1);
    return true;
};

const json = flag('--json');
const showPath = flag('--path');
const frontier = flag('--frontier');
const explain = flag('--explain');
// --avoid-hostiles takes an OPTIONAL number, so it cannot use opt() (which would eat the next arg)
let avoidPadding: number | null = null;
{
    const i = argv.indexOf('--avoid-hostiles');
    if (i !== -1) {
        argv.splice(i, 1);
        const next = argv[i];
        if (next !== undefined && /^-?\d+$/.test(next)) {
            avoidPadding = Number(next);
            argv.splice(i, 1);
        } else {
            avoidPadding = 0;
        }
    }
}
const hostilesRadius = opt('--hostiles', -1);
const level = opt('--level', 0);
const radius = opt('--radius', 400);
const approach = opt('--approach', 4);
const preferArg = (() => {
    const i = argv.indexOf('--prefer');
    if (i === -1) return null;
    const value = argv[i + 1];
    argv.splice(i, 2);
    const map: Record<string, readonly [number, number]> = {
        n: [0, -1], e: [1, 0], s: [0, 1], w: [-1, 0],
    };
    const dir = map[(value ?? '').toLowerCase()];
    if (!dir) usage();
    return dir;
})();

for (const arg of argv) {
    const n = Number(arg);
    if (!Number.isFinite(n)) usage();
    nums.push(n);
}
if (nums.length !== 4) usage();

const from: Tile = { x: nums[0]!, z: nums[1]!, level };
const to: Tile = { x: nums[2]!, z: nums[3]!, level };

if (hostilesRadius > 0) {
    const list = hostilesNear({ x: from.x, z: from.z }, hostilesRadius, level);
    console.log(`hostile spawns within ${hostilesRadius} of (${from.x},${from.z}) level ${level}: ${list.length}`);
    for (const spawn of list.slice(0, 40)) console.log('  ' + describe(spawn));
    if (list.length > 40) console.log(`  … ${list.length - 40} more`);
    process.exit(0);
}

await selectExportCollision();
const avoid = avoidPadding === null ? undefined : avoidTiles(from, radius, {
    padding: avoidPadding,
    level,
    keepOpen: [{ ...from, r: 1 }, { ...to, r: 2 }],
});
const result = findRoute(from, to, {
    radius,
    approachRadius: approach,
    explain,
    preferDir: preferArg ?? undefined,
    avoid,
});

/** Locs with movement ops that stand on the boundary of the source's reachable region. */
function frontierLocs(): { seams: number; locs: Placed[] } {
    const region = reachableRegion(level, from.x, from.z, radius);
    const border = new Set<string>();
    const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, 1], [-1, -1]] as const;
    for (const k of region.tiles) {
        const [x, z] = k.split(',').map(Number) as [number, number];
        for (const [dx, dz] of DIRS) {
            if (canStep(level, x, z, dx, dz)) continue;
            border.add(`${x + dx},${z + dz}`);
        }
    }
    const seen = new Set<string>();
    const locs: Placed[] = [];
    for (const k of border) {
        const [x, z] = k.split(',').map(Number) as [number, number];
        for (const row of findPlaced({ near: { x, z }, radius: 1 })) {
            if (!row.ops.some(op => MOVEMENT_OPS.test(op))) continue;
            const id = `${row.type}:${row.x},${row.z}:${row.debug}`;
            if (seen.has(id)) continue;
            seen.add(id);
            locs.push(row);
        }
    }
    locs.sort((a, b) =>
        Math.max(Math.abs(a.x - from.x), Math.abs(a.z - from.z)) -
        Math.max(Math.abs(b.x - from.x), Math.abs(b.z - from.z)));
    return { seams: border.size, locs };
}

if (json) {
    const payload: Record<string, unknown> = {
        ok: result.ok,
        from: result.from,
        to: result.to,
        target: result.target,
        adjusted: result.adjusted,
        detoured: result.detoured,
        detourCost: result.detourCost,
        avoidFailed: result.avoidFailed,
        dangerTiles: result.dangerTiles,
        tiles: result.tiles,
        waypoints: result.waypoints,
        region: result.region,
        reason: result.reason,
    };
    if (showPath) payload.path = result.path;
    if (frontier && !result.ok) payload.frontier = frontierLocs();
    console.log(JSON.stringify(payload, null, 2));
    process.exit(result.ok ? 0 : 1);
}

const destState = walkable(level, to.x, to.z) ? 'walkable' : 'blocked (a loc or wall stands on the tile)';
console.log(`route (${from.x},${from.z}) -> (${to.x},${to.z}) level ${level}`);

if (result.ok && result.target) {
    if (result.adjusted) {
        console.log(`  destination is ${destState}`);
        console.log(`  approach -> (${result.target.x},${result.target.z})  [interact from here, not from the loc tile]`);
    }
    const avoidNote = !avoid
        ? ''
        : result.avoidFailed
            ? `  [NO CLEAN ROUTE: every path crosses ${result.dangerTiles} danger tiles — the danger field saturates this corridor; mitigate, do not detour]`
            : result.detoured
                ? `  [detoured around hostiles: +${result.detourCost} tiles, ${result.dangerTiles} danger tiles]`
                : `  [clean route: 0 danger tiles]`;
    console.log(`  ${result.tiles} tiles, ${result.waypoints.length} waypoints` + avoidNote);
    for (const wp of result.waypoints) console.log(`    (${wp.x},${wp.z})`);
    if (showPath) {
        console.log(`  path: ${result.path.map(p => `${p.x},${p.z}`).join(' ')}`);
    }
    process.exit(0);
}

console.log(`  destination is ${destState}`);
console.log(`  NO ROUTE: ${result.reason}`);
if (result.region) {
    const region = result.region;
    console.log(
        `  the region containing (${from.x},${from.z}) has ${region.size} tiles` +
        `${region.bounded ? ' (search bound reached — treat the size as a floor)' : ''}, ` +
        `x ${region.bbox.minX}..${region.bbox.maxX} ` +
        `z ${region.bbox.minZ}..${region.bbox.maxZ}`,
    );
}
if (frontier || explain) {
    const { seams, locs } = frontierLocs();
    console.log(`  seam: ${seams} tiles on the boundary of the reachable region`);
    if (!locs.length) {
        console.log('  no loc with a movement op on the seam — the entrance is not a walking route');
        console.log('  from here (look for a telejump/teleport handler in server/content/scripts)');
    } else {
        console.log(`  locs with movement ops on the seam (${locs.length}):`);
        for (const loc of locs.slice(0, 25)) {
            console.log(`    ${loc.name} [${loc.debug}#${loc.id}] (${loc.x},${loc.z}) L${loc.level} ops=${loc.ops.join('/')}`);
        }
        if (locs.length > 25) console.log(`    … ${locs.length - 25} more`);
    }
}
process.exit(1);
