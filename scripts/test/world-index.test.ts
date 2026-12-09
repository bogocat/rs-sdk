// The world-index seam (T2 epic #43, item 2).
//
// `scripts/world-index.ts` used to be one module that read `server/content/**`. It is now a query API
// over a source, with a T1 source (content) and a T2 source (the client cache). These tests pin what
// that means: a run must install a source, and for **locs** the two sources must agree exactly —
// same id, coords, level, shape, name and ops — because they decode the same game data by different
// routes. Anything that does not agree is a finding, not a tolerance.

import { beforeEach, describe, expect, test } from 'bun:test';

import { activeWorldIndex, findPlaced, loadWorldIndex, resetWorldIndex, useContentWorldIndex, useWorldIndex } from '../world-index';
import type { Placed } from '../world-index';

const REGION = { x: 3222, z: 3218, radius: 24 }; // Lumbridge: castle, fences, shops, the river

// The source registry is global and bun runs files concurrently: start each test from the T1 source,
// then let the test install whatever it is actually testing.
beforeEach(async () => {
    await useContentWorldIndex();
});

describe('the index is installed, not assumed', () => {
    test('querying with no source installed fails with the fix in the message', () => {
        resetWorldIndex();
        expect(() => loadWorldIndex()).toThrow(/useContentWorldIndex|useClientWorldIndex/);
        expect(() => findPlaced({ type: 'loc', name: /tree/i })).toThrow(/no world index installed/);
    });

    test('installing one makes it the source every query uses', async () => {
        const src = await useContentWorldIndex();
        expect(activeWorldIndex()).toBe(src);
        expect(src.id).toBe('content');
        expect(src.tier).toBe('t1');
        expect(findPlaced({ type: 'loc', name: /^staircase$/i, near: { x: 3104, z: 3362 }, radius: 2 }).length).toBeGreaterThan(0);
    });
});

describe('T1 source: the facts the quests are written against', () => {
    test('the Draynor spiral stairs are found by display name, with their footprint', async () => {
        await useContentWorldIndex();
        const [stairs] = findPlaced({ type: 'loc', name: /^staircase$/i, near: { x: 3104, z: 3362 }, radius: 2 });
        expect(stairs).toBeDefined();
        expect([stairs!.x, stairs!.z, stairs!.level]).toEqual([3104, 3362, 1]);
        expect(stairs!.width).toBe(2);
        expect(stairs!.length).toBe(2);
        expect(stairs!.extra).toBe(10); // shape
    });
});

const ORIGIN = process.env.GAME_ORIGIN ?? 'http://127.0.0.1:8888';
const serverUp = await fetch(`${ORIGIN}/crc`).then(r => r.ok).catch(() => false);

// Building the client index is ~1s of cache work; the tests below ask the same question twice, and the
// rest of the suite is timing-sensitive (800ms disconnect deadlines), so build it once per file.
let clientRows: Promise<Placed[]> | null = null;
async function buildOnce(): Promise<Placed[]> {
    if (!clientRows) {
        const { buildClientWorldIndex } = await import('../lib/world-index-client');
        clientRows = buildClientWorldIndex({ origin: ORIGIN, quiet: true });
    }
    return clientRows;
}

describe('T2 source: the same rows, from what a client downloads', () => {
    test.skipIf(!serverUp)('locs agree exactly on id, coords, level, shape, name and ops', async () => {
        await useContentWorldIndex();
        const content = findPlaced({ type: 'loc', near: { x: REGION.x, z: REGION.z }, radius: REGION.radius });
        const contentRows = new Map<string, Placed>();
        for (const r of content) contentRows.set(`${r.id},${r.x},${r.z},${r.level}`, r);
        expect(contentRows.size).toBeGreaterThan(50); // the region is not empty

        const rows = await buildOnce();
        const { useWorldIndex } = await import('../world-index');
        const client = useWorldIndex({ id: 'client-cache', tier: 't2', load: () => rows });
        const clientRows = new Map<string, Placed>();
        for (const r of findPlaced({ type: 'loc', near: { x: REGION.x, z: REGION.z }, radius: REGION.radius })) {
            clientRows.set(`${r.id},${r.x},${r.z},${r.level}`, r);
        }

        // Every placed loc the content index knows about in this region must be in the client index…
        const missing = [...contentRows.keys()].filter(k => !clientRows.has(k));
        // …and vice versa. A one-sided gap would mean one decode loses placements.
        const extra = [...clientRows.keys()].filter(k => !contentRows.has(k));
        expect({ missing: missing.slice(0, 10), extra: extra.slice(0, 10) }).toEqual({ missing: [], extra: [] });

        // Same config data on the shared rows: name, ops, footprint, shape.
        //
        // One difference is expected and is not a defect: the engine's config uses the literal op
        // text `hidden` as the sentinel for "this slot exists but is not offered" (see
        // `OpLocHandler`: `op[..] === 'hidden'` is refused). The content index exposes raw slots, so
        // trees read `Chop down/hidden`; the client's decode drops the sentinel, so they read
        // `Chop down`. Normalise that, and assert it is the *only* op difference.
        const visible = (ops: string[]) => ops.filter(o => o !== 'hidden');
        const mismatches: string[] = [];
        for (const [key, a] of contentRows) {
            const b = clientRows.get(key)!;
            if (a.name !== b.name) mismatches.push(`${key} name ${a.name} != ${b.name}`);
            if (visible(a.ops).join('/') !== visible(b.ops).join('/')) mismatches.push(`${key} ops ${a.ops} != ${b.ops}`);
            if (a.width !== b.width || a.length !== b.length) mismatches.push(`${key} size`);
            if (a.extra !== b.extra) mismatches.push(`${key} shape ${a.extra} != ${b.extra}`);
        }
        expect(mismatches.slice(0, 10)).toEqual([]);

        // And the sentinel is the whole story: every op the client dropped was `hidden`.
        const sentinelOnly: string[] = [];
        for (const [key, a] of contentRows) {
            const b = clientRows.get(key)!;
            const dropped = a.ops.filter(o => !b.ops.includes(o));
            if (dropped.length && dropped.some(o => o !== 'hidden')) sentinelOnly.push(`${key}: ${dropped.join('/')}`);
        }
        expect(sentinelOnly.slice(0, 5)).toEqual([]);
        expect(rows.length).toBeGreaterThan(1000);
    }, 60_000);

    test.skipIf(!serverUp)('the client source has no NPC rows, and says so rather than pretending', async () => {
        const rows = await buildOnce();
        expect(rows.some(r => r.type === 'npc')).toBe(false);
        // Documented consequence: the danger field cannot be built from this source.
        expect(rows.some(r => r.type === 'loc')).toBe(true);
    }, 60_000);

    test('a source is just a function, so a test can hand in two rows', () => {
        useWorldIndex({ id: 'fixture', tier: 't2', load: () => [{ type: 'loc', id: 1, debug: 'x', name: 'Thing', ops: ['Use'], x: 5, z: 6, level: 0 }] });
        expect(findPlaced({ type: 'loc', name: /thing/i })).toHaveLength(1);
        resetWorldIndex();
    });
});
