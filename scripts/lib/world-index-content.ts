// T1 world index: every map-placed loc, NPC spawn and ground item, read from `server/content/**`.
//
// This is the source the fleet has used since #29 and it is the best one available on this server —
// the `.jm2` maps and `.loc`/`.npc`/`.obj` configs are the authoring truth, and the engine places
// from the same files. It is T1 because those files exist only because we run the server: a bot on
// someone else's client cannot read them (see `docs/DIRECTIVE.md`).
//
// The query API lives in `scripts/world-index.ts` and does not know about this module — that is the
// point of the split (#43 item 2). The T2 equivalent, built from what a client downloads, is
// `world-index-client.ts`.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import type { Placed, PlacedType } from '../world-index';

const ROOT = join(import.meta.dir, '..', '..');
const CONTENT = join(ROOT, 'server', 'content');
const CACHE = join(ROOT, 'runs', 'world-index.json');
const INDEX_VERSION = 3; // v3: loc width/length/angle/forceapproach (the reach rule's inputs)

type Def = {
    name: string | null;
    ops: string[];
    huntmode?: string | null;
    huntrange?: number;
    width?: number;
    length?: number;
    forceapproach?: number;
}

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
export function contentWorldIndex(opts: { rebuild?: boolean } = {}): Placed[] {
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

