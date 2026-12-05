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

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';

const ROOT = join(import.meta.dir, '..');
const CONTENT = join(ROOT, 'server', 'content');
const CACHE = join(ROOT, 'runs', 'world-index.json');
const INDEX_VERSION = 3; // v3: loc width/length/angle/forceapproach (the reach rule's inputs)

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

type Def = {
    name: string | null;
    ops: string[];
    huntmode?: string | null;
    huntrange?: number;
    width?: number;
    length?: number;
    forceapproach?: number;
};
type IndexFile = { version: number; builtAt: string; sourceMtime: number; rows: Placed[] };

function walk(dir: string, ext: string, out: string[] = []): string[] {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p, ext, out);
        else if (e.name.endsWith(ext)) out.push(p);
    }
    return out;
}

/**
 * `forceapproach=<direction>` is stored as a 4-bit "allowed sides" mask: each direction bit is
 * *set* when that side is allowed and cleared when the loc may only be approached from it
 * (`tools/pack/config/LocConfig.ts`, code 69). The engine feeds the raw mask to
 * `rsmod.reached`, so the index keeps it raw too.
 */
function parseForceapproach(value: string): number {
    const bits: Record<string, number> = { north: 0b0001, east: 0b0010, south: 0b0100, west: 0b1000 };
    const mask = bits[value.trim().toLowerCase()];
    if (mask === undefined) return 0;
    return 0b1111 & ~mask;
}

function readPack(type: PlacedType): Map<number, string> {    const m = new Map<number, string>();
    for (const line of readFileSync(join(CONTENT, 'pack', `${type}.pack`), 'utf8').split('\n')) {
        const eq = line.indexOf('=');
        if (eq > 0) m.set(Number(line.slice(0, eq)), line.slice(eq + 1).trim());
    }
    return m;
}

/**
 * Config blocks by debug name. `_unpack/` holds the bulk-unpacked originals; per-area configs
 * redefine some of them, so non-_unpack files are applied last and win.
 */
function readDefs(type: PlacedType): Map<string, Def> {
    const files = walk(join(CONTENT, 'scripts'), `.${type}`);
    files.sort((a, b) => Number(!a.includes('/_unpack/')) - Number(!b.includes('/_unpack/')));
    const defs = new Map<string, Def>();
    for (const f of files) {
        let cur: Def | null = null;
        for (const raw of readFileSync(f, 'utf8').split('\n')) {
            const line = raw.trim();
            const head = /^\[([^\]]+)\]$/.exec(line);
            if (head) {
                cur = { name: null, ops: [] };
                defs.set(head[1]!, cur);
                continue;
            }
            if (!cur) continue;
            if (line.startsWith('name=')) cur.name = line.slice(5);
            if (line.startsWith('huntmode=')) cur.huntmode = line.slice(9);
            if (line.startsWith('huntrange=')) cur.huntrange = Number(line.slice(10));
            if (line.startsWith('width=')) cur.width = Number(line.slice(6));
            if (line.startsWith('length=')) cur.length = Number(line.slice(7));
            if (line.startsWith('forceapproach=')) cur.forceapproach = parseForceapproach(line.slice(14));
            const op = /^(?:op|iop)(\d)=(.+)$/.exec(line);
            if (op && type !== 'obj') cur.ops[Number(op[1]) - 1] = op[2]!;
            // ground-item ops are what matter for map objs (Take is implicit)
            if (op && type === 'obj' && line.startsWith('op')) cur.ops[Number(op[1]) - 1] = op[2]!;
        }
    }
    return defs;
}

function sourceMtime(): number {
    let t = 0;
    for (const d of ['maps', 'pack']) t = Math.max(t, statSync(join(CONTENT, d)).mtimeMs);
    return t;
}

export function buildWorldIndex(): IndexFile {
    const types: PlacedType[] = ['loc', 'npc', 'obj'];
    const packs = Object.fromEntries(types.map(t => [t, readPack(t)])) as Record<PlacedType, Map<number, string>>;
    const defs = Object.fromEntries(types.map(t => [t, readDefs(t)])) as Record<PlacedType, Map<string, Def>>;
    const rows: Placed[] = [];
    const mapsDir = join(CONTENT, 'maps');
    for (const f of readdirSync(mapsDir)) {
        const mm = /^m(\d+)_(\d+)\.jm2$/.exec(f);
        if (!mm) continue;
        const bx = Number(mm[1]) * 64;
        const bz = Number(mm[2]) * 64;
        let section: string | null = null;
        for (const line of readFileSync(join(mapsDir, f), 'utf8').split('\n')) {
            if (line.startsWith('====')) {
                section = line.replace(/=/g, '').trim().toLowerCase();
                continue;
            }
            if (section !== 'loc' && section !== 'npc' && section !== 'obj') continue;
            const m = /^(\d+) (\d+) (\d+): (\d+)(?: (\d+))?(?: (\d+))?/.exec(line);
            if (!m) continue;
            const type = section as PlacedType;
            const id = Number(m[4]);
            const debug = packs[type].get(id) ?? `${type}_${id}`;
            const def = defs[type].get(debug);
            const name = def?.name ?? null;
            const ops = (def?.ops ?? []).filter(Boolean);
            // Unnamed, option-less locs are walls/floors/scenery: ~90% of rows, zero use.
            if (type === 'loc' && !name && ops.length === 0) continue;
            rows.push({
                type,
                id,
                debug,
                name,
                ops,
                level: Number(m[1]),
                x: bx + Number(m[2]),
                z: bz + Number(m[3]),
                ...(m[5] !== undefined ? { extra: Number(m[5]) } : {}),
                ...(type === 'loc'
                    ? {
                          width: def?.width ?? 1,
                          length: def?.length ?? 1,
                          angle: m[6] !== undefined ? Number(m[6]) : 0,
                          forceapproach: def?.forceapproach ?? 0
                      }
                    : {}),
                ...(type === 'npc'
                    ? { huntmode: def?.huntmode ?? null, huntrange: def?.huntrange ?? 1 }
                    : {}),
            });
        }
    }
    return { version: INDEX_VERSION, builtAt: new Date().toISOString(), sourceMtime: sourceMtime(), rows };
}

let cached: IndexFile | null = null;

/** Load the cached index, rebuilding when the content is newer or the format changed. */
export function loadWorldIndex(opts: { rebuild?: boolean } = {}): Placed[] {
    if (cached && !opts.rebuild) return cached.rows;
    if (!opts.rebuild && existsSync(CACHE)) {
        try {
            const f = JSON.parse(readFileSync(CACHE, 'utf8')) as IndexFile;
            if (f.version === INDEX_VERSION && f.sourceMtime >= sourceMtime()) {
                cached = f;
                return f.rows;
            }
        } catch {
            /* rebuild below */
        }
    }
    const built = buildWorldIndex();
    mkdirSync(dirname(CACHE), { recursive: true });
    writeFileSync(CACHE, JSON.stringify(built));
    cached = built;
    return built.rows;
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
    for (const f of ['--rebuild', '--json']) if (args.includes(f)) args.splice(args.indexOf(f), 1);
    const type = flag('--type') as PlacedType | undefined;
    const nearS = flag('--near');
    const radiusS = flag('--radius');
    const levelS = flag('--level');
    const limitS = flag('--limit');
    const pattern = args[0];

    const t0 = performance.now();
    const rows = loadWorldIndex({ rebuild });
    if (!pattern) {
        const by = rows.reduce<Record<string, number>>((a, r) => ((a[r.type] = (a[r.type] ?? 0) + 1), a), {});
        console.log(`world index: ${rows.length} rows ${JSON.stringify(by)} (${(performance.now() - t0).toFixed(0)} ms) -> ${CACHE}`);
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
