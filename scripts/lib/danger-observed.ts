// The danger field, observed rather than configured (T2 epic #43 item 3).
//
// `scripts/lib/hostiles.ts` answers "which tiles are dangerous" from `huntmode`/`huntrange`, which
// are server config — a client's cache does not have them, so at T2 the danger field is empty and
// `walkRoute` walks straight at the wolves. This is the replacement: the fleet writes down every
// time an NPC attacked it *unprovoked*, and that store is the danger field.
//
// Why the packet stream is enough: `combatEvents` carries `damage_taken` with `sourceType: 'npc'`
// and the attacker's `sourceIndex`, and `nearbyNpcs` resolves that index to a name, a tile and a
// combat level. Both are client state — a RuneLite-shaped plugin can feed the same shape.
//
// Two properties make an observation stronger than it looks:
//
//   - **Retaliation is not danger.** If we dealt damage to that NPC first, the hit says only that it
//     fights back, which is no reason to route around the whole species. So an observation requires
//     that no `damage_dealt` event targets the same NPC index in the same state snapshot.
//   - **The distance is a lower bound on its sight radius.** We record the Chebyshev distance
//     between attacker and player at the moment the hit landed. `huntrange` would be the true reach;
//     `max(observed)` is what we are allowed to claim, and it is a floor, not a guess.
//
// Honest limits, stated here rather than discovered later:
//   - an NPC that attacks only from a distance greater than we have ever stood is under-modelled;
//   - the store is local (`/data/` is gitignored), so a fresh machine starts with no danger field;
//   - it is a *prior*, not the spec. `hostiles.ts` prefers server config when the installed index has
//     NPC rows (T1) and falls back to this store only when it does not (T2).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

const ROOT = join(import.meta.dir, '..', '..');

/** Where the fleet's observations accumulate. Gitignored: derived state, not source. */
export const DEFAULT_DANGER_FILE = join(ROOT, 'data', 'danger-observed.json');

/** The store in use; `RS_DANGER_FILE` lets a test or a second fleet point somewhere else. */
export const dangerFile = (): string => process.env.RS_DANGER_FILE ?? DEFAULT_DANGER_FILE;

/**
 * One unprovoked attack, reduced to the facts a router needs.
 *
 * `plane` (not `level`) is the floor, because `HostileSpawn.level` means the same thing and gets
 * compared against `avoidTiles(..., { level })` — mixing the two would put a dungeon mob on the
 * surface.
 */
export type DangerObservation = {
    /** Display name, as the client published it ("Giant spider", "Dark wizard"). */
    npc: string;
    /** NPC config id, when the client exposed it — stable across sessions, unlike the index. */
    npcId: number | null;
    /** Combat level at the time of the hit. */
    combatLevel: number;
    x: number;
    z: number;
    /** Floor/plane the attack happened on. */
    plane: number;
    /** Chebyshev distance attacker→player when the hit landed: a floor on its sight radius. */
    reach: number;
    /** Largest single hit this NPC has landed on us. */
    damage: number;
    /** Game tick of the most recent observation. */
    tick: number;
    /**
     * How the attacker was identified. A client's damage splat carries no attacker id, so:
     * `facing` = the player was facing that NPC when the hit landed (the collector's own rule),
     * `inferred` = the splat named nobody and exactly one NPC nearby was fighting a player.
     * Inferred rows are weaker evidence but still evidence, and the distinction is kept so a
     * later reader can discount them rather than having to trust them.
     */
    attribution: 'facing' | 'inferred';
    /** Wall clock of the first observation (ISO 8601). */
    seen: string;
};

/** The shape this module reads: only the fields it uses, so tests can build one by hand. */
type StateLike = {
    player?: { worldX?: number; worldZ?: number; level?: number } | null;
    nearbyNpcs?: Array<{
        index?: number;
        id?: number;
        name?: string;
        combatLevel?: number;
        x?: number;
        z?: number;
        tileX?: number;
        tileZ?: number;
        targetIndex?: number;
        inCombat?: boolean;
    }> | null;
    combatEvents?: Array<{
        tick?: number;
        observationId?: number;
        type?: string;
        damage?: number;
        sourceType?: string;
        sourceIndex?: number;
        targetType?: string;
        targetIndex?: number;
    }> | null;
};

const cheb = (ax: number, az: number, bx: number, bz: number) => Math.max(Math.abs(ax - bx), Math.abs(az - bz));

export const observationKey = (o: Pick<DangerObservation, 'npc' | 'x' | 'z' | 'plane'>) => `${o.npc}@${o.x},${o.z},L${o.plane}`;

/** Event identity, so a poller can consume the rolling `combatEvents` list without double counting. */
export const eventKey = (e: { tick?: number; sourceIndex?: number; damage?: number }) =>
    `${e.tick ?? -1}:${e.sourceIndex ?? -1}:${e.damage ?? 0}`;

export type AttackScan = {
    observations: DangerObservation[];
    /** Damage events consumed, including ones that were dropped — the poller needs both. */
    seen: string[];
    /** `damage_taken` events from an NPC, before any attribution. */
    hits: number;
    /** `damage_taken` from an NPC that is no longer in the scene: unattributable, so dropped. */
    unresolved: number;
    /** Hits from an NPC we had already damaged ourselves: retaliation, not danger. */
    retaliations: number;
    /** Attributed without a facing NPC, from the one NPC nearby that was fighting a player. */
    inferred: number;
};

/**
 * The unprovoked NPC attacks in one state snapshot.
 *
 * `skip` carries event keys a previous poll already consumed (the event list is rolling, so the same
 * hit shows up in every snapshot for a while).
 */
export function attacksFrom(state: StateLike | null | undefined, skip: Set<string> = new Set(), now = new Date()): AttackScan {
    const out: AttackScan = { observations: [], seen: [], hits: 0, unresolved: 0, retaliations: 0, inferred: 0 };
    const events = state?.combatEvents ?? [];
    if (events.length === 0) return out;

    const us = { x: state?.player?.worldX ?? 0, z: state?.player?.worldZ ?? 0 };
    const plane = state?.player?.level ?? 0;
    const npcs = state?.nearbyNpcs ?? [];
    const byIndex = new Map<number, (typeof npcs)[number]>();
    for (const n of npcs) if (n.index !== undefined) byIndex.set(n.index, n);
    // Anything we hit in this snapshot is being fought, not walked past.
    const weHit = new Set<number>(
        events
            .filter(e => e.type === 'damage_dealt' && e.targetType === 'npc' && e.targetIndex !== undefined)
            .map(e => e.targetIndex!)
    );

    for (const e of events) {
        if (e.type !== 'damage_taken' || e.sourceType !== 'npc') continue;
        const key = eventKey(e);
        out.seen.push(key);
        if (skip.has(key)) continue;
        out.hits++;

        let idx = e.sourceIndex ?? -1;
        let attribution: DangerObservation['attribution'] = 'facing';
        if (idx < 0 || !byIndex.has(idx)) {
            // The splat named nobody (the player was not facing its attacker). Infer only when the
            // scene makes it unambiguous: exactly one nearby NPC that is (a) fighting a player and
            // (b) not one we have hit. Guessing among several would poison the store.
            const candidates = npcs.filter(n => {
                if (n.index === undefined || weHit.has(n.index)) return false;
                const targeting = (n.targetIndex ?? -1) >= 0 && n.inCombat !== false;
                if (!targeting) return false;
                const nx = n.tileX ?? n.x ?? 0;
                const nz = n.tileZ ?? n.z ?? 0;
                return cheb(nx, nz, us.x, us.z) <= 3;
            });
            if (candidates.length !== 1) {
                out.unresolved++;
                continue;
            }
            idx = candidates[0]!.index!;
            attribution = 'inferred';
            out.inferred++;
        }

        const npc = byIndex.get(idx);
        if (weHit.has(idx)) {
            out.retaliations++;
            continue;
        }
        if (!npc) {
            out.unresolved++;
            continue;
        }
        const x = npc.tileX ?? npc.x ?? 0;
        const z = npc.tileZ ?? npc.z ?? 0;
        out.observations.push({
            npc: npc.name ?? `npc_${npc.id ?? idx}`,
            npcId: typeof npc.id === 'number' ? npc.id : null,
            combatLevel: npc.combatLevel ?? 0,
            x,
            z,
            plane,
            reach: Math.max(1, cheb(x, z, us.x, us.z)),
            damage: e.damage ?? 0,
            tick: e.tick ?? 0,
            attribution,
            seen: now.toISOString(),
        });
    }
    return out;
}

/** Merge `fresh` into `existing`: one row per NPC tile, widened by the worst thing we saw. */
export function mergeObservations(existing: DangerObservation[], fresh: DangerObservation[]): DangerObservation[] {
    const map = new Map<string, DangerObservation>();
    for (const row of existing) map.set(observationKey(row), { ...row });
    for (const row of fresh) {
        const key = observationKey(row);
        const prev = map.get(key);
        if (!prev) {
            map.set(key, { ...row });
            continue;
        }
        map.set(key, {
            ...prev,
            // Keep the earliest sighting (when did we first learn this) and the latest severity.
            seen: prev.seen <= row.seen ? prev.seen : row.seen,
            reach: Math.max(prev.reach, row.reach),
            damage: Math.max(prev.damage, row.damage),
            combatLevel: prev.combatLevel || row.combatLevel,
            npcId: prev.npcId ?? row.npcId,
            tick: Math.max(prev.tick, row.tick),
        });
    }
    // Stable order so the file diffs cleanly when it is inspected by hand.
    return [...map.values()].sort((a, b) => a.npc.localeCompare(b.npc) || a.z - b.z || a.x - b.x);
}

export function loadObservations(file = dangerFile()): DangerObservation[] {
    if (!existsSync(file)) return [];
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        const rows = Array.isArray(parsed) ? parsed : parsed?.observations;
        return Array.isArray(rows) ? (rows as DangerObservation[]).filter(r => r && typeof r.npc === 'string') : [];
    } catch {
        // A corrupt store must not take a session down; the danger field is an optimisation.
        return [];
    }
}

export function saveObservations(rows: DangerObservation[], file = dangerFile()): number {
    const merged = mergeObservations(loadObservations(file), rows);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ updated: new Date().toISOString(), observations: merged }, null, 2) + '\n');
    return merged.length;
}

export type DangerRecorder = {
    /** Sample the state now. Idempotent: events already consumed are skipped. */
    poll: () => number;
    /** Stop sampling and write the store. Returns the number of new observations persisted. */
    stop: () => number;
    /** Observations found so far, in memory. */
    found: () => DangerObservation[];
    /** Why the store is (not) filling: hits seen vs resolved / retaliation / unattributable. */
    tally: () => { hits: number; resolved: number; inferred: number; retaliation: number; unattributable: number };
};

/**
 * Watch a session for unprovoked attacks and append them to the store.
 *
 * Sampling rather than hooking: the attack can land while the script is standing still (a prayer
 * A/B test) or between two actions, and `combatEvents` is a rolling list that survives both.
 */
export function createDangerRecorder(
    sdk: { getState: () => unknown },
    opts: { file?: string; intervalMs?: number; quiet?: boolean } = {}
): DangerRecorder {
    const file = opts.file ?? dangerFile();
    const intervalMs = opts.intervalMs ?? 400;
    const seen = new Set<string>();
    const found: DangerObservation[] = [];
    let wrote = 0;

    // Running totals, so a session that takes hits but records nothing says why. A recorder that
    // stays silent on an unattributable hit is the exact shape this repo keeps re-learning: a check
    // whose emptiness cannot be explained reads as "nothing happened".
    const tally = { hits: 0, resolved: 0, inferred: 0, retaliation: 0, unattributable: 0 };

    const poll = (): number => {
        let scan: AttackScan;
        try {
            scan = attacksFrom(sdk.getState() as StateLike, seen);
        } catch {
            return 0; // a state shape we do not understand must not kill the session
        }
        for (const k of scan.seen) seen.add(k);
        tally.hits += scan.hits;
        tally.inferred += scan.inferred;
        tally.retaliation += scan.retaliations;
        tally.unattributable += scan.unresolved;
        tally.resolved += scan.observations.length;
        if (scan.observations.length === 0) return 0;
        // In-memory dedupe first: the same NPC/tile hit twice in a fight is one row.
        const merged = mergeObservations(found, scan.observations);
        found.length = 0;
        found.push(...merged);
        wrote += scan.observations.length;
        if (!opts.quiet) {
            for (const o of scan.observations) {
                console.log(`[danger] ${o.npc} (${o.x},${o.z}) L${o.plane} hit us for ${o.damage} from ${o.reach} tile(s) — unprovoked (${o.attribution})`);
            }
        }
        return scan.observations.length;
    };

    const timer = setInterval(() => void poll(), intervalMs);
    (timer as { unref?: () => void }).unref?.();

    return {
        poll,
        found: () => [...found],
        tally: () => ({ ...tally }),
        stop: () => {
            clearInterval(timer);
            poll();
            if (!opts.quiet && tally.hits > 0) {
                console.log(
                    `[danger] ${tally.hits} unprovoked ${tally.hits === 1 ? 'hit' : 'hits'} seen: ` +
                        `${tally.resolved} recorded, ${tally.inferred} inferred from the scene, ` +
                        `${tally.retaliation} retaliation, ${tally.unattributable} unattributable`
                );
            }
            if (found.length === 0) return 0;
            saveObservations(found, file);
            return wrote;
        },
    };
}

if (import.meta.main) {
    // `bun scripts/lib/danger-observed.ts` — what the fleet has learned, without a login.
    const rows = loadObservations();
    const byNpc = new Map<string, { rows: number; maxReach: number; maxDamage: number; levels: Set<number> }>();
    for (const r of rows) {
        const cur = byNpc.get(r.npc) ?? { rows: 0, maxReach: 0, maxDamage: 0, levels: new Set<number>() };
        cur.rows++;
        cur.maxReach = Math.max(cur.maxReach, r.reach);
        cur.maxDamage = Math.max(cur.maxDamage, r.damage);
        cur.levels.add(r.combatLevel);
        byNpc.set(r.npc, cur);
    }
    if (rows.length === 0) {
        console.log(`no danger observations yet (${dangerFile()} does not exist or is empty)`);
        console.log('collect some: RS_DANGER_LOG=1 bash scripts/batch.sh <bot> <script.ts>');
    } else {
        for (const [npc, v] of [...byNpc].sort((a, b) => b[1].rows - a[1].rows)) {
            console.log(`${npc.padEnd(20)} tiles=${String(v.rows).padEnd(3)} reach<=${v.maxReach} maxHit=${v.maxDamage} level=${[...v.levels].join('/')}`);
        }
        console.log(`\n${rows.length} observed hostile tile(s) from ${byNpc.size} NPC name(s)`);
    }
}
