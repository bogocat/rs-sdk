// The observation-based danger field (T2 epic #43 item 3).
//
// What must be true for this to be worth anything: an attack the fleet saw becomes a tile a router
// avoids, and the two ways of getting that wrong — counting retaliation as danger, and miscounting
// the reach — are pinned here. `hostiles.ts` prefers server config and only falls back to this store,
// so the last test installs a loc-only index (what a client cache gives you) and checks that the
// fallback produces the same kind of rows the config path does.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
    attacksFrom,
    createDangerRecorder,
    dangerFile,
    loadObservations,
    mergeObservations,
    saveObservations,
    type DangerObservation,
} from '../lib/danger-observed';
import { hostileSpawns } from '../lib/hostiles';
import { avoidTiles } from '../lib/hostiles';
import { resetWorldIndex, useWorldIndex } from '../world-index';

const tmpStore = () => join(mkdtempSync(join(tmpdir(), 'rs-danger-')), 'danger.json');

const player = (x: number, z: number, level = 0) => ({ worldX: x, worldZ: z, level });

const npc = (index: number, name: string, x: number, z: number, extra: Record<string, unknown> = {}) => ({
    index,
    id: 100 + index,
    name,
    combatLevel: 20,
    x,
    z,
    ...extra,
});

const hitBy = (index: number, damage = 3, tick = 100) => ({
    tick,
    observationId: 1,
    type: 'damage_taken',
    damage,
    sourceType: 'npc',
    sourceIndex: index,
    targetType: 'player',
    targetIndex: 0,
});

describe('attacksFrom: an attack becomes one row of evidence', () => {
    test('resolves the attacker to a name, a tile and the distance it hit from', () => {
        const state = {
            player: player(100, 100),
            nearbyNpcs: [npc(7, 'Giant spider', 102, 100)],
            combatEvents: [hitBy(7, 4)],
        };
        const scan = attacksFrom(state);
        expect(scan.observations).toHaveLength(1);
        expect(scan.observations[0]).toMatchObject({
            npc: 'Giant spider',
            x: 102,
            z: 100,
            reach: 2,
            damage: 4,
            plane: 0,
        });
        expect(scan.retaliations).toBe(0);
    });

    test('a hit from an NPC we already damaged is retaliation, not danger', () => {
        const state = {
            player: player(100, 100),
            nearbyNpcs: [npc(7, 'Guard', 101, 100)],
            combatEvents: [
                { tick: 99, type: 'damage_dealt', damage: 2, sourceType: 'player', sourceIndex: 0, targetType: 'npc', targetIndex: 7 },
                hitBy(7),
            ],
        };
        const scan = attacksFrom(state);
        expect(scan.observations).toEqual([]);
        expect(scan.retaliations).toBe(1);
    });

    test('a splat that names nobody is attributed to the one NPC nearby fighting a player', () => {
        // The lite client's player splat carries no attacker: it reports whatever the player is
        // facing, and this bot was facing nothing. One NPC in range is fighting, so it is the source.
        const state = {
            player: player(100, 100),
            nearbyNpcs: [npc(4, 'Dark wizard', 101, 100, { targetIndex: 0, inCombat: true })],
            combatEvents: [hitBy(-1, 2)],
        };
        const scan = attacksFrom(state);
        expect(scan.observations).toHaveLength(1);
        expect(scan.observations[0]).toMatchObject({ npc: 'Dark wizard', reach: 1, attribution: 'inferred' });
        expect(scan.inferred).toBe(1);
    });

    test('two possible attackers is ambiguity, so nothing is recorded', () => {
        const state = {
            player: player(100, 100),
            nearbyNpcs: [
                npc(4, 'Dark wizard', 101, 100, { targetIndex: 0, inCombat: true }),
                npc(5, 'Dark wizard', 99, 100, { targetIndex: 0, inCombat: true }),
            ],
            combatEvents: [hitBy(-1, 2)],
        };
        const scan = attacksFrom(state);
        expect(scan.observations).toEqual([]);
        expect(scan.unresolved).toBe(1);
    });

    test('a hit from an NPC that is no longer in the scene is counted, not guessed', () => {
        const scan = attacksFrom({ player: player(100, 100), nearbyNpcs: [], combatEvents: [hitBy(9)] });
        expect(scan.observations).toEqual([]);
        expect(scan.unresolved).toBe(1);
    });

    test('an event already consumed is skipped but still reported as seen', () => {
        const state = { player: player(100, 100), nearbyNpcs: [npc(7, 'Wolf', 101, 100)], combatEvents: [hitBy(7)] };
        const first = attacksFrom(state);
        expect(first.observations).toHaveLength(1);
        const second = attacksFrom(state, new Set(first.seen));
        expect(second.observations).toEqual([]);
        expect(second.seen).toHaveLength(1);
    });

    test('the exact route tile is preferred over the interpolated render position', () => {
        const state = {
            player: player(100, 100),
            // A 2x2 NPC renders at an offset; drops and attacks belong to the route tile.
            nearbyNpcs: [npc(3, 'Cow', 105, 105, { tileX: 104, tileZ: 104 })],
            combatEvents: [hitBy(3)],
        };
        expect(attacksFrom(state).observations[0]).toMatchObject({ x: 104, z: 104, reach: 4 });
    });
});

describe('mergeObservations: one row per NPC tile, widened by the worst sighting', () => {
    const base: DangerObservation = {
        npc: 'Wolf',
        npcId: 99,
        combatLevel: 25,
        x: 200,
        z: 200,
        plane: 0,
        reach: 1,
        damage: 2,
        tick: 10,
        attribution: 'facing',
        seen: '2026-12-12T00:00:00.000Z',
    };

    test('a second sighting keeps the earliest date and the largest reach and hit', () => {
        const merged = mergeObservations([base], [
            { ...base, reach: 3, damage: 5, tick: 40, seen: '2026-12-12T01:00:00.000Z' },
        ]);
        expect(merged).toHaveLength(1);
        expect(merged[0]).toMatchObject({ reach: 3, damage: 5, tick: 40, seen: '2026-12-12T00:00:00.000Z' });
    });

    test('the same NPC on another floor is a separate row', () => {
        const merged = mergeObservations([base], [{ ...base, plane: 2 }]);
        expect(merged).toHaveLength(2);
    });
});

describe('the recorder writes what it saw, once', () => {
    test('two polls over the rolling event list produce one observation', () => {
        const file = tmpStore();
        const state = { player: player(50, 50), nearbyNpcs: [npc(2, 'Hobgoblin', 53, 50)], combatEvents: [hitBy(2, 3)] };
        const recorder = createDangerRecorder({ getState: () => state }, { file, intervalMs: 10_000, quiet: true });
        expect(recorder.poll()).toBe(1);
        expect(recorder.poll()).toBe(0); // the same event is still in the list
        recorder.stop();

        const rows = loadObservations(file);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ npc: 'Hobgoblin', reach: 3 });
    });

    test('a second session merges into the store instead of replacing it', () => {
        const file = tmpStore();
        const wolf = (over: Partial<DangerObservation> = {}): DangerObservation => ({
            npc: 'Wolf', npcId: 1, combatLevel: 20, x: 10, z: 10, plane: 0, reach: 1, damage: 1, tick: 1,
            attribution: 'facing', seen: '2026-12-12T00:00:00.000Z', ...over,
        });
        saveObservations([wolf()], file);
        saveObservations([wolf({ reach: 4, damage: 3, tick: 9, seen: '2026-12-12T02:00:00.000Z' })], file);
        const rows = loadObservations(file);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ reach: 4, damage: 3 });
        // The file on disk is the API a human reads, so it must be the merged document.
        expect(JSON.parse(readFileSync(file, 'utf8')).observations).toHaveLength(1);
    });
});

describe('hostiles.ts falls back to observation when the index has no NPC rows', () => {
    test('a loc-only index (what a client cache gives) turns observations into danger tiles', () => {
        const file = tmpStore();
        const previous = process.env.RS_DANGER_FILE;
        process.env.RS_DANGER_FILE = file;
        try {
            resetWorldIndex();
            useWorldIndex({ id: 'test-loc-only', tier: 't2', load: () => [
                { type: 'loc', id: 1, debug: 'tree', name: 'Tree', ops: ['Chop'], x: 0, z: 0, level: 0 },
            ] });
            saveObservations([
                { npc: 'Giant spider', npcId: 3, combatLevel: 2, x: 40, z: 40, plane: 0, reach: 2, damage: 1, tick: 1, attribution: 'facing', seen: '2026-12-12T00:00:00.000Z' },
            ], file);

            const spawns = hostileSpawns();
            expect(spawns).toHaveLength(1);
            expect(spawns[0]).toMatchObject({ name: 'Giant spider', x: 40, z: 40, level: 0, huntmode: 'observed', huntrange: 2 });

            // And the router's own predicate sees them: the tile the spider hit from is avoided.
            const danger = avoidTiles({ x: 40, z: 40 }, 20);
            expect(danger.has('40,40')).toBe(true);
            expect(danger.has('40,42')).toBe(true);
            expect(danger.has('40,43')).toBe(false);
        } finally {
            if (previous === undefined) delete process.env.RS_DANGER_FILE;
            else process.env.RS_DANGER_FILE = previous;
            resetWorldIndex();
        }
    });

    test('with no observations the field is empty, which the warning says out loud', () => {
        const file = tmpStore();
        const previous = process.env.RS_DANGER_FILE;
        process.env.RS_DANGER_FILE = file;
        const warn = console.warn;
        const lines: string[] = [];
        console.warn = (msg: string) => void lines.push(String(msg));
        try {
            resetWorldIndex();
            useWorldIndex({ id: 'test-loc-only', tier: 't2', load: () => [
                { type: 'loc', id: 1, debug: 'tree', name: 'Tree', ops: ['Chop'], x: 0, z: 0, level: 0 },
            ] });
            expect(hostileSpawns()).toEqual([]);
            expect(lines.join('\n')).toMatch(/no attacks have been observed yet/);
        } finally {
            console.warn = warn;
            if (previous === undefined) delete process.env.RS_DANGER_FILE;
            else process.env.RS_DANGER_FILE = previous;
            resetWorldIndex();
        }
    });

    test('the default store is the fleet-wide file, overridable for tests and second fleets', () => {
        expect(dangerFile()).toContain('data/danger-observed.json');
    });
});
