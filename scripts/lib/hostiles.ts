// Which tiles are dangerous, from the server's own hunt configs rather than from folklore.
//
// The lesson that produced this file: the bots kept dying in "the caves", and the answer was not
// that the caves are hard — it was that every one of those mobs has `huntrange` of **1 or 2 tiles**.
// Deaths were self-inflicted by walking adjacent to spawns. A router that only knows about walls
// will keep doing that forever; a router that knows where the wolves stand will not.
//
// What counts as dangerous is a fact about the NPC configs, not a name list:
//   - `huntmode` (in the npc config) selects a hunt behaviour, and every hunt behaviour in
//     `_unpack/225/all.hunt` except two (`type=obj`, `type=scenery`) has `type=player`, i.e. the NPC
//     initiates combat with players;
//   - `huntrange` is how far it looks, in tiles (1 for a hobgoblin, 2 for a fire giant, 5 for the
//     genuinely nasty ones);
//   - `huntmode` absent means the NPC never initiates, whatever its level.
//
// So "dangerous" = `huntmode != null`, and the danger radius = `huntrange`. The engine also skips a
// player who has been in combat within 8 ticks, skips players above `vislevel * 2` outside the
// wilderness, and skips players standing in an AFK zone — all of which make avoidance better than
// it looks.
//
// **Deliberately over-inclusive.** Narrowing the predicate (`opplayer2` hunts only, or "op2 must be
// Attack") drops the count from 3,315 to 68 — and it drops the White Wolves, whose only op is
// `Attack` on op1 while their hunt config is the same `cowardly` as the fire giants. It also cannot
// explain a measured null: a bot standing next to Lumbridge giant spiders for 90 ticks took no
// damage (most likely `checkAfk` — Lumbridge is an AFK zone — but that is a guess, not a
// measurement). Treating a harmless mob's radius as dangerous costs a detour; treating a wolf as
// harmless costs an account, so the default stays broad and `strict` is available for anyone who
// wants the narrow set.

import { loadWorldIndex, type Placed } from '../../scripts/world-index';
import { loadObservations } from './danger-observed';

export type Point = { x: number; z: number };

/** An NPC that will start a fight with a player, and how far away it will notice one. */
export type HostileSpawn = {
    name: string | null;
    debug: string;
    x: number;
    z: number;
    level: number;
    huntmode: string;
    /** How far it looks, in tiles. */
    huntrange: number;
};

/**
 * Every NPC spawn whose config says it initiates combat with players: a hunt behaviour that targets
 * players via an attack op, and `op2=Attack` to carry it out.
 */
let warnedNoHuntmode = false;
let announcedObserved = false;

export function hostileSpawns(opts: { strict?: boolean } = {}): HostileSpawn[] {
    const rows = loadWorldIndex();
    const out: HostileSpawn[] = [];
    // The danger field is server config: `huntmode`/`huntrange` are not in the client cache, so the
    // cache-derived index (T2) has no NPC rows that can be hostile. Until 2026-12-12 that meant an
    // empty field, i.e. "walk straight at it". Now it means "use what the fleet has observed":
    // `danger-observed.ts` records every unprovoked attack with the attacker's tile and the distance
    // it hit from, which is the same predicate (this NPC starts fights) with a measured radius
    // instead of a configured one. Prefer the config when it exists — it is complete — and fall back
    // to observation, never to silence.
    if (rows.length > 0 && rows.every(r => r.type !== 'npc')) {
        const observed = loadObservations();
        if (observed.length > 0) {
            if (!announcedObserved) {
                announcedObserved = true;
                console.warn(`[hostiles] no NPC rows in the installed index (client cache has no spawn table) — danger field from ${observed.length} observed attack(s), RS_DANGER_LOG=1 to collect more`);
            }
            return observed.map(o => ({
                name: o.npc,
                debug: `observed:${o.npc}`,
                x: o.x,
                z: o.z,
                // `level` is the floor in both shapes: mixing a combat level in here would put a
                // dungeon mob on the surface.
                level: o.plane,
                huntmode: 'observed',
                // Observed reach is a floor on the real `huntrange`, so it is never rounded down.
                huntrange: Math.max(1, o.reach),
            }));
        }
        if (!warnedNoHuntmode) {
            warnedNoHuntmode = true;
            console.warn('[hostiles] the installed world index has no NPC rows (client cache has no spawn table) and no attacks have been observed yet — the danger field is empty; T2 routing will not avoid hostiles (RS_DANGER_LOG=1 collects)');
        }
    }
    for (const r of rows) {
        if (r.type !== 'npc') continue;
        if (!r.huntmode) continue;
        // `strict` is unvalidated: see the header. Off by default on purpose.
        if (opts.strict && !/^attack$/i.test(r.ops[1] ?? '')) continue;
        out.push({
            name: r.name,
            debug: r.debug,
            x: r.x,
            z: r.z,
            level: r.level,
            huntmode: r.huntmode,
            huntrange: r.huntrange ?? 1,
        });
    }
    return out;
}

const key = (x: number, z: number) => `${x},${z}`;

/**
 * Tiles within `padding` of a hostile spawn's own sight radius — i.e. the tiles a path should
 * avoid. `padding` 0 keeps only the tiles the NPC can actually see from its spawn tile; +1 gives
 * one tile of slack for wander (`wanderrange` is 3 for a fire giant, 15 for a hobgoblin, so no
 * padding is honest for a wanderer — the spawn is the *centre* of where it may be, not a fence).
 *
 * Only spawns within `near`/`radius` are considered, so the set stays small.
 */
export function avoidTiles(
    near: Point,
    radius: number,
    opts: { padding?: number; level?: number; strict?: boolean; keepOpen?: Array<Point & { r?: number }> } = {},
): Set<string> {
    const padding = opts.padding ?? 0;
    const level = opts.level ?? 0;
    const out = new Set<string>();
    for (const spawn of hostileSpawns({ strict: opts.strict })) {
        if (spawn.level !== level) continue;
        if (Math.max(Math.abs(spawn.x - near.x), Math.abs(spawn.z - near.z)) > radius) continue;
        const r = spawn.huntrange + padding;
        for (let dx = -r; dx <= r; dx++) {
            for (let dz = -r; dz <= r; dz++) {
                if (Math.max(Math.abs(dx), Math.abs(dz)) > r) continue;
                out.add(key(spawn.x + dx, spawn.z + dz));
            }
        }
    }
    // A source or destination inside a danger tile must stay reachable, or every route out of a
    // dungeon landing fails.
    for (const open of opts.keepOpen ?? []) {
        const r = open.r ?? 1;
        for (let dx = -r; dx <= r; dx++) {
            for (let dz = -r; dz <= r; dz++) out.delete(key(open.x + dx, open.z + dz));
        }
    }
    return out;
}

/** Hostile spawns within `radius` of a point, nearest first — "what is actually down here". */
export function hostilesNear(near: Point, radius: number, level = 0, opts: { strict?: boolean } = {}): HostileSpawn[] {
    return hostileSpawns(opts)
        .filter(s => s.level === level && Math.max(Math.abs(s.x - near.x), Math.abs(s.z - near.z)) <= radius)
        .sort((a, b) =>
            Math.max(Math.abs(a.x - near.x), Math.abs(a.z - near.z)) -
            Math.max(Math.abs(b.x - near.x), Math.abs(b.z - near.z)));
}

/** For a CLI listing: the row that matters, without the noise. */
export function describe(spawn: HostileSpawn): string {
    return `${spawn.name ?? spawn.debug} [${spawn.debug}] (${spawn.x},${spawn.z}) huntrange=${spawn.huntrange} huntmode=${spawn.huntmode}`;
}

export type { Placed };
