// The collision seam (docs/DIRECTIVE.md, T2 epic #43).
//
// The router used to get its map from one place: rsmod over `sdk/collision-data.json`, i.e. this
// engine's export. It now asks a provider, and these tests pin the two properties that makes the
// seam worth having — a run must declare its map, and the same question must be answerable from a
// client-built map with the same answer where the maps genuinely agree.

import { describe, expect, test } from 'bun:test';

import { activeCollision, resetCollision, useCollision } from '../lib/collision-provider';
import { canStep, neighbours, selectExportCollision, walkable } from '../lib/route';
import { exportCollision } from '../lib/collision-export';

const WATERFALL_POCKET = { x: 2511, z: 3463, level: 0 };
const LUMBRIDGE = { x: 3222, z: 3218, level: 0 };

describe('a run declares its map', () => {
    test('routing with no provider installed fails with the fix in the message', () => {
        resetCollision();
        expect(() => walkable(0, 3222, 3218)).toThrow(/useClientCollision|selectExportCollision/);
    });

    test('installing one makes it the map that answers everything', async () => {
        const installed = await selectExportCollision();
        expect(activeCollision()).toBe(installed);
        expect(installed.id).toBe('export');
        expect(installed.tier).toBe('t1');
        expect(walkable(0, LUMBRIDGE.x, LUMBRIDGE.z)).toBe(true);
    });
});

describe('T1 facts, installed rather than assumed', () => {
    test('Lumbridge town centre is open ground in every direction', () => {
        useCollision(exportCollision);
        for (const [dx, dz] of [[0, -1], [1, 0], [0, 1], [-1, 0]] as const) {
            expect(canStep(0, LUMBRIDGE.x, LUMBRIDGE.z, dx, dz)).toBe(true);
        }
    });

    // The fact the whole #36 escape rests on, asserted through the seam this time.
    test('the Waterfall ledge landing is a pocket: one tile, no steppable neighbour', () => {
        useCollision(exportCollision);
        expect(walkable(0, WATERFALL_POCKET.x, WATERFALL_POCKET.z)).toBe(true);
        expect(neighbours(0, WATERFALL_POCKET.x, WATERFALL_POCKET.z)).toEqual([]);
    });
});

// The T2 tests need the local world up: they fetch `/crc` and `/ondemand.zip` like a client would.
// A machine without the server running skips them rather than failing (the T1 tests above still run).
const ORIGIN = process.env.GAME_ORIGIN ?? 'http://127.0.0.1:8888';
const serverUp = await fetch(`${ORIGIN}/crc`).then(r => r.ok).catch(() => false);

describe('T2 map, built from what a client downloads', () => {
    const origin = ORIGIN;

    test.skipIf(!serverUp)('the client map agrees with the export on the Waterfall pocket', async () => {
        // Built directly, *not* installed: the provider registry is a process-level choice (one map
        // per run), and bun runs test files concurrently in one process — installing here would swap
        // the map under another file's five-second region BFS. The registry itself is covered by the
        // fast test at the top of this file.
        const { ClientCollisionProvider } = await import('../lib/collision-client');
        const provider = await ClientCollisionProvider.create({ origin, near: WATERFALL_POCKET, quiet: true });
        expect(provider.tier).toBe('t2');
        // Same facts as the T1 test above, answered from /ondemand.zip + the browser's CollisionMap.
        expect(provider.walkable(0, WATERFALL_POCKET.x, WATERFALL_POCKET.z)).toBe(true);
        for (const [dx, dz] of [[0, -1], [1, 0], [0, 1], [-1, 0]] as const) {
            expect(provider.canStep(0, WATERFALL_POCKET.x, WATERFALL_POCKET.z, dx, dz)).toBe(false);
        }
        // And the router's own predicates work unchanged on it, when it *is* the installed map.
        useCollision(provider);
        expect(neighbours(0, WATERFALL_POCKET.x, WATERFALL_POCKET.z)).toEqual([]);
        useCollision(exportCollision); // leave the shared registry as the rest of the suite expects
    }, 60_000);

    test.skipIf(!serverUp)('outside its loaded area the client map says "unknown", never "yes"', async () => {
        const { ClientCollisionProvider } = await import('../lib/collision-client');
        const provider = await ClientCollisionProvider.create({ origin, near: WATERFALL_POCKET, quiet: true });
        // 400 tiles away is well outside a 104x104 build area.
        expect(provider.covers(0, WATERFALL_POCKET.x + 400, WATERFALL_POCKET.z)).toBe(false);
        expect(provider.walkable(0, WATERFALL_POCKET.x + 400, WATERFALL_POCKET.z)).toBe(false);
        expect(provider.canStep(0, WATERFALL_POCKET.x + 400, WATERFALL_POCKET.z, 1, 0)).toBe(false);
        useCollision(exportCollision);
    }, 60_000);
});
