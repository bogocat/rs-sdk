// T1 collision: this engine's own export (`sdk/collision-data.json`) via rsmod.
//
// This is the map every bot has routed on since #29. It is T1 by definition — the data comes from
// `/api/exportCollision`, which only exists because we run the server — and it stays the default for
// lab work because it is exact and fast.
//
// Nothing else in `scripts/lib/` may import this module: the router talks to
// `collision-provider.ts`, and a program that wants T1 says so with `useExportCollision()`.

import * as rsmod from '../../server/vendor/rsmod-pathfinder';
import { initPathfinding, isTileWalkable } from '../../sdk/pathfinding';
import type { CollisionProvider } from './collision-provider';

let ready = false;

/** Every collision bit, for reconstructing a tile's flags on a runtime that offers no raw getter. */
const COLLISION_BITS: number[] = Object.values(rsmod.CollisionFlag).filter(
    (v): v is number => typeof v === 'number' && v !== 0
);

export const exportCollision: CollisionProvider = {
    id: 'export',
    tier: 't1',

    walkable(level, x, z) {
        ensure();
        return isTileWalkable(level, x, z);
    },

    canStep(level, x, z, dx, dz) {
        ensure();
        return rsmod.canTravel(level, x, z, dx, dz, 1, 0, rsmod.CollisionType.NORMAL);
    },

    hasLineOfWalk(level, ax, az, bx, bz) {
        ensure();
        return rsmod.hasLineOfWalk(level, ax, az, bx, bz, 1, 1, 1, 1, 0);
    },

    readFlags(level, x, z) {
        ensure();
        let flags = 0;
        for (const bit of COLLISION_BITS) {
            if (rsmod.isFlagged(x, z, level, bit)) flags |= bit;
        }
        return flags;
    },

    writeFlags(level, x, z, flags) {
        ensure();
        rsmod.__set(x, z, level, flags);
    },
};

/**
 * Initialise the collision snapshot. `initPathfinding` logs its load stats to stdout, which would
 * corrupt `--json` output, so the line is captured and re-emitted on stderr.
 */
function ensure(): void {
    if (ready) return;
    const original = console.log;
    console.log = (...args: unknown[]) => console.error(...args);
    try {
        initPathfinding();
    } finally {
        console.log = original;
    }
    ready = true;
}
