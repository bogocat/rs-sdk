#!/usr/bin/env bun
// Static world index: every map-placed loc, NPC spawn and ground-item spawn, with its world
// coordinate, floor, display name and options, built from server/content (the server's own
// data, not the wiki).
//
// Why this exists: two hero quests sat "blocked" for a whole session on questions this data
// answers in milliseconds. The Restless Ghost's skull is map-placed obj 553 at
// (3120,9567) level 0; Cook's Assistant's hopper is loc 2714 at (3166,3307) level 2 - inside
// the box `scout.ts` had already walked, two floors up where a ground-floor scan cannot see.
// Walking-and-scanning is for things that move (spawned NPCs, dropped items); for anything the
// map places, look it up first.
//
//   bun scripts/world-index.ts hopper                      # name/debug-name regex, any type
//   bun scripts/world-index.ts skull --type obj
//   bun scripts/world-index.ts 'flour bin|hopper' --near 3166,3306 --radius 20
//   bun scripts/world-index.ts ladder --near 3104,9576 --radius 15 --level 0
//   bun scripts/world-index.ts --rebuild                    # force a rebuild of the cache
//   bun scripts/world-index.ts cook --json                  # machine-readable
//
// Library use (bot programs):
//   import { loadWorldIndex, findPlaced } from '../../scripts/world-index';
//   const [hopper] = findPlaced({ type: 'loc', name: /^hopper$/i, near: { x: 3166, z: 3306 } });
//
// Data model, verified against the engine's own coord notation (`0_48_149_48_29` =
// level_mapX_mapZ_localX_localZ in quest_priest.rs2): a `.jm2` file `m<MX>_<MZ>` holds
// sections LOC (`level lx lz: id shape [angle]`), NPC (`level lx lz: id`) and OBJ
// (`level lx lz: id count`); world x = MX*64+lx, z = MZ*64+lz. Ids resolve through
// `pack/<type>.pack` (id=debugname) and the debugname's config block (`name=`, `opN=`).
//
// Caveats - what this index cannot tell you:
//   - NPC rows are *spawn points*; NPCs wander (wanderrange) and some are added by scripts
//     (npc_add) - those are absent here. The ghost and the skull skeleton are script-spawned.
//   - OBJ rows are map spawns only (eggs, pots, the skull). Drops and script-given items are not.
//   - A loc's displayed form can change at runtime (loc_change: the coffin becomes
//     `restless_ghost_altar` when opened). The index shows the placed form.
//   - Reachability is not modelled: a loc can be behind a door, a wall or a quest gate.

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

export type PlacedType = 'loc' | 'npc' | 'obj';

export type Placed = {
    type: PlacedType;
    id: number;
    debug: string;
    name: string | null;
    ops: string[];
    x: number;
    z: number;
    level: number;
    /** obj: stack count; loc: shape. */
    extra?: number;
    /** locs only: `LocType.width` / `LocType.length` in tiles, from the config (default 1x1). */
    width?: number;
    length?: number;
    /** locs only: map-placed rotation 0-3 (the `.jm2` LOC line's optional third field). */
    angle?: number;
    /**
     * locs only: `forceapproach` bits from the config, rotated for `angle` the way the client and
     * engine do it. 0 means the loc is approachable from any side its footprint allows.
     */
    forceapproach?: number;
    /**
     * NPCs only: how the NPC decides to hunt players (`huntmode`) and how far it looks
     * (`huntrange`, in tiles). `huntmode=null` means the config sets none and the NPC never
     * initiates; any huntmode whose `find_newmode` is `opplayer*` does. This is the difference
     * between "there is a wolf there" and "that wolf will attack me from 2 tiles", and routing
     * needs the second.
     */
    huntmode?: string | null;
    huntrange?: number;
};

;

/** Where the rows come from. Installed by the harness (T1) or by the T2 bootstrap (client cache). */
export type WorldIndexSource = {
    id: string;
    tier: 't1' | 't2';
    load(): Placed[];
};

let source: WorldIndexSource | null = null;
let cachedRows: Placed[] | null = null;

/** Install the index this run will place things from. */
export function useWorldIndex(src: WorldIndexSource): WorldIndexSource {
    source = src;
    cachedRows = null;
    return src;
}

export function activeWorldIndex(): WorldIndexSource | null {
    return source;
}

export function resetWorldIndex(): void {
    source = null;
    cachedRows = null;
}

/**
 * The rows this run is using.
 *
 * No default: `docs/DIRECTIVE.md` makes the *source* a property of the program, and a silent fallback
 * to `server/content/**` is exactly the leak the T2 epic exists to remove. The harness installs the
 * content source for lab runs; a portable run installs the client one.
 */
export function loadWorldIndex(opts: { rebuild?: boolean } = {}): Placed[] {
    if (!source) {
        throw new Error(
            'no world index installed: call `useContentWorldIndex()` (T1, server/content) or ' +
                '`await useClientWorldIndex({...})` (T2, the client cache) before placing anything'
        );
    }
    if (cachedRows && !opts.rebuild) return cachedRows;
    cachedRows = source.load();
    return cachedRows;
}

export type FindOpts = {
    type?: PlacedType;
    /** Matched against the display name and the debug name. */
    name?: RegExp;
    near?: { x: number; z: number };
    radius?: number;
    level?: number;
    limit?: number;
};

export const dist = (a: { x: number; z: number }, b: { x: number; z: number }) =>
    Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z));

/** Placed entities matching the filter, nearest first when `near` is given. */
export function findPlaced(opts: FindOpts): Placed[] {
    const { type, name, near, radius, level, limit } = opts;
    let rows = loadWorldIndex().filter(
        r =>
            (!type || r.type === type) &&
            (level === undefined || r.level === level) &&
            (!name || name.test(r.name ?? '') || name.test(r.debug)) &&
            (!near || radius === undefined || dist(r, near) <= radius)
    );
    if (near) rows = rows.sort((a, b) => dist(a, near) - dist(b, near));
    return limit ? rows.slice(0, limit) : rows;
}

// ---------------------------------------------------------------------------------------

/** Install the T1 source: `server/content/**` (`.jm2` maps + `.loc`/`.npc`/`.obj` configs). */
export async function useContentWorldIndex(): Promise<WorldIndexSource> {
    const { contentWorldIndex } = await import('./lib/world-index-content');
    return useWorldIndex({
        id: 'content',
        tier: 't1',
        load: () => contentWorldIndex(),
    });
}

if (import.meta.main) {
    const args = process.argv.slice(2);
    const flag = (k: string) => {
        const i = args.indexOf(k);
        if (i < 0) return undefined;
        const v = args[i + 1];
        args.splice(i, 2);
        return v;
    };
    const rebuild = args.includes('--rebuild');
    const json = args.includes('--json');
    const client = args.includes('--client');
    for (const f of ['--rebuild', '--json', '--client']) if (args.includes(f)) args.splice(args.indexOf(f), 1);
    const type = flag('--type') as PlacedType | undefined;
    const nearS = flag('--near');
    const radiusS = flag('--radius');
    const levelS = flag('--level');
    const limitS = flag('--limit');
    const pattern = args[0];

    const t0 = performance.now();
    if (client) {
        const { useClientWorldIndex } = await import('./lib/world-index-client');
        const src = await useClientWorldIndex({
            origin: process.env.GAME_ORIGIN ?? 'http://127.0.0.1:8888',
        });
        console.log(`[world-index] source=${src.id} (${src.tier})`);
    } else {
        await useContentWorldIndex();
    }
    const rows = loadWorldIndex({ rebuild });
    if (!pattern) {
        const by = rows.reduce<Record<string, number>>((a, r) => ((a[r.type] = (a[r.type] ?? 0) + 1), a), {});
        console.log(`world index: ${rows.length} rows ${JSON.stringify(by)} (${(performance.now() - t0).toFixed(0)} ms) from ${activeWorldIndex()?.id}`);
        process.exit(0);
    }
    const near = nearS ? (([x, z]) => ({ x: Number(x), z: Number(z) }))(nearS.split(',')) : undefined;
    const hits = findPlaced({
        type,
        name: new RegExp(pattern, 'i'),
        near,
        radius: radiusS ? Number(radiusS) : undefined,
        level: levelS !== undefined ? Number(levelS) : undefined,
        limit: limitS ? Number(limitS) : json ? undefined : 40,
    });
    if (json) {
        console.log(JSON.stringify(hits));
    } else {
        for (const h of hits) {
            const d = near ? ` d=${dist(h, near)}` : '';
            console.log(
                `${h.type.padEnd(3)} (${h.x},${h.z}) L${h.level}${d}  ${h.name ?? '-'} [${h.debug}#${h.id}]${h.ops.length ? ' ops=' + h.ops.join('/') : ''}${h.type === 'obj' && h.extra ? ' x' + h.extra : ''}`
            );
        }
        console.log(`${hits.length} shown`);
    }
}
