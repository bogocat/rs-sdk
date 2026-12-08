// The collision seam (docs/DIRECTIVE.md, T2 epic #43).
//
// Everything in `scripts/lib/route.ts` asks *one* question per tile — may I stand here, may I step
// this way, is this line of walk clear — and until now the answers came only from rsmod over
// `sdk/collision-data.json`, i.e. from this engine's `/api/exportCollision` (T1). This file is the
// seam that lets the same router run on a map a *client* built (T2): the interface below is what the
// router needs, and the two implementations differ only in where the flags come from and what the
// bits mean.
//
// Deliberate design points:
//
// - **No default provider.** A run says which map it is routing on (`useExportCollision()` for T1,
//   `useClientCollision()` for T2), so "which map did this result come from" is answerable from the
//   program instead of inferred from what happened to be imported. `route.ts` throws with the fix if
//   nothing is installed.
// - **Flags stay opaque.** `readFlags`/`writeFlags` exist only so `openTiles` can unmask a tile for
//   one query and restore it exactly (rsmod has no raw getter; the client's dash3d map does). The
//   router never interprets the value, so the two providers' different bit assignments cannot leak
//   into routing behaviour.
// - **Tier is declared, not guessed.** The provider carries its tier, so a T2 run that ends up on the
//   engine export is a bug the guard can see (`bots/_template/tier.ts`).

export type CollisionTier = 't1' | 't2';

export interface CollisionProvider {
    /** Stable name for logs and tests: 'export' | 'client'. */
    readonly id: string;
    readonly tier: CollisionTier;
    /** May the player stand on this tile at all (ignoring direction)? */
    walkable(level: number, x: number, z: number): boolean;
    /** May the player step from (x,z) by (dx,dz)? Direction-aware: wall flags are per edge. */
    canStep(level: number, x: number, z: number, dx: number, dz: number): boolean;
    /** Straight-line walk from A to B, both ends included — the router's path-smoothing test. */
    hasLineOfWalk(level: number, ax: number, az: number, bx: number, bz: number): boolean;
    /** Opaque per-tile flag word, for openTiles save/restore only. */
    readFlags(level: number, x: number, z: number): number;
    writeFlags(level: number, x: number, z: number, flags: number): void;
}

let current: CollisionProvider | null = null;

/** Install the map this run will route on. Replaces any previous one (tests switch freely). */
export function useCollision(provider: CollisionProvider): CollisionProvider {
    current = provider;
    return provider;
}

export function collision(): CollisionProvider {
    if (!current) {
        throw new Error(
            'no collision provider installed: call useExportCollision() (T1, this server\'s export) ' +
                'or useClientCollision() (T2, the map a client builds) before routing'
        );
    }
    return current;
}

/** The installed provider, or null — for callers that only want to report, not to route. */
export function activeCollision(): CollisionProvider | null {
    return current;
}

/** For tests that need a clean slate. */
export function resetCollision(): void {
    current = null;
}

/**
 * A straight-line walk built on `canStep`, for providers that have no native line-of-walk test.
 * Bresenham-ish: step one axis at a time, both orders tried, which is what the router accepts as
 * "no turns needed" anyway. Slightly stricter than a native implementation, never laxer.
 */
export function lineOfWalkViaSteps(
    canStep: (level: number, x: number, z: number, dx: number, dz: number) => boolean,
    level: number,
    ax: number,
    az: number,
    bx: number,
    bz: number
): boolean {
    const walk = (firstX: boolean): boolean => {
        let x = ax;
        let z = az;
        while (x !== bx || z !== bz) {
            const dx = Math.sign(bx - x);
            const dz = Math.sign(bz - z);
            const stepX = firstX ? dx !== 0 : dz === 0;
            const sx = stepX ? dx : 0;
            const sz = stepX ? 0 : dz;
            if (!canStep(level, x, z, sx, sz)) return false;
            x += sx;
            z += sz;
        }
        return true;
    };
    return walk(true) || walk(false);
}
