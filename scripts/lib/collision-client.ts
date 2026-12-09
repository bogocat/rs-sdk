// T2 collision: the map a *client* builds from the artifacts it downloads.
//
// Source: `/versionlist<CRC>` + `/ondemand.zip` (the two URLs the browser client fetches) -> the loc
// and terrain index (`LocIndex`) -> the browser's own `CollisionMap` via `CollisionBuilder`. Nothing
// here reads `server/content/**` or `/api/exportCollision`.
//
// Two things this provider is careful about, both measured in `docs/ROUTING.md`:
//
// 1. **The static index is not the live map.** A client's effective collision is the static index
//    *plus* the loc mutations the server sends (`loc_add` / `loc_del` / `loc_change`, applied by
//    `SceneLite` and folded in by `ensureCollision()`). A static rebuild disagrees with the live
//    client wherever the server has changed a gate or a fence — adjudicated on 2026-12-05, where a
//    fence blocked statically and the live client walked straight through it.
//    `overlay` is that hook: pass the entries a live client has accumulated and this provider answers
//    what the client would answer.
// 2. **Build areas are finite.** A client only has collision for the 104x104 it has loaded, and its
//    outer ring is clipped. Tiles outside are "unknown", and this provider says `false` (can't stand,
//    can't step) rather than guessing — the caller must move the build area, which is what a client
//    does when it crosses a mapsquare.

import { lineOfWalkViaSteps, type CollisionProvider } from './collision-provider';

const LITE = '../../server/webclient/src';

/** How the client's dash3d flags are read — the values `lite/movement.ts` uses. */
const flagNames = [
    '_OPEN',
    'PL_WALK_N',
    'PL_WALK_E',
    'PL_WALK_S',
    'PL_WALK_W',
    'SQ_BLOCKED',
    'UNLOADED',
    '_BOUNDS',
] as const;

type CollisionFlag = Record<(typeof flagNames)[number], number>;

type ClientMap = { flags: Int32Array; size: number };

export type ClientCollisionOptions = {
    /** Where the game client would fetch from: `http://host:port`. */
    origin: string;
    /** Versionlist CRC. Fetched from `/crc` when omitted (the lite session passes `checksums[5]`). */
    versionlistCrc?: number;
    cacheDir?: string;
    /** Loc mutations the server has sent: `overlayKey(layer, level, x, z) -> value`, as SceneLite holds them. */
    overlay?: ReadonlyMap<number, number>;
    /** Tile the build areas should cover (usually the player). The `level` field is ignored. */
    near: { x: number; z: number };
    /**
     * How many tiles of map to cover, centred on `near` (default: one build area, 104).
     *
     * A real client only ever holds the 104x104 area it has loaded, and rebuilds when it crosses a
     * boundary. A *program* usually needs to plan further than that, so this tiles several build
     * areas and answers from whichever covers the tile. Anything outside is still "unknown" — that is
     * the honest limit, and it is why the default is one area: a portable agent should ask for what it
     * can actually see.
     */
    span?: number;
    quiet?: boolean;
};

type Area = {
    maps: ClientMap[];
    baseX: number;
    baseZ: number;
};

type Built = {
    areas: Area[];
    size: number;
    CollisionMap: { index(x: number, z: number): number };
    CF: CollisionFlag;
};

/**
 * Build the client's collision maps for the area around `opts.near`.
 *
 * The webclient package is type-checked by its own config (where `#/...` resolves), so it is loaded
 * dynamically here on purpose: the root config has no such paths, and the seam is meant to be at a
 * package boundary rather than inside one.
 */
async function build(opts: ClientCollisionOptions): Promise<Built> {
    const mod = async (p: string) => (await import(/* @vite-ignore */ `${LITE}/${p}` as string)) as Record<string, any>;
    await mod('lite/dom-shim.ts'); // the config decoders touch `document` at import time
    const cache = await mod('lite/cache.ts');
    const locs = await mod('lite/world/LocIndex.ts');
    const builder = await mod('lite/world/CollisionBuilder.ts');
    const collisionModule = await mod('dash3d/CollisionMap.ts');
    const flagsModule = await mod('dash3d/CollisionFlag.ts');

    const cacheDir = opts.cacheDir ?? `${process.env.HOME}/.cache/rs-sdk-lite`;
    const { checksums } = opts.versionlistCrc
        ? { checksums: null as number[] | null }
        : await cache.loadCache({ origin: opts.origin, cacheDir, members: true, quiet: true });
    const crc = opts.versionlistCrc || checksums![5]!;

    const index = await locs.LocIndex.load({ origin: opts.origin, cacheDir, versionlistCrc: crc, quiet: opts.quiet ?? true });

    const size: number = collisionModule.BuildArea.SIZE;
    const span = Math.max(size, opts.span ?? size);
    const areasWide = Math.max(1, Math.ceil(span / size));
    const half = areasWide >> 1;
    const originX = opts.near.x - (size >> 1) - half * size;
    const originZ = opts.near.z - (size >> 1) - half * size;

    const areas: Area[] = [];
    for (let ax = 0; ax < areasWide; ax++) {
        for (let az = 0; az < areasWide; az++) {
            const baseX = originX + ax * size;
            const baseZ = originZ + az * size;
            const maps: ClientMap[] = [null, null, null, null] as unknown as ClientMap[];
            builder.buildCollision(index, baseX, baseZ, maps, opts.overlay);
            areas.push({ maps, baseX, baseZ });
        }
    }

    return { areas, size, CollisionMap: collisionModule.default, CF: flagsModule.CollisionFlag as CollisionFlag };
}

export class ClientCollisionProvider implements CollisionProvider {
    readonly id = 'client';
    readonly tier = 't2' as const;
    private constructor(private readonly built: Built) {}

    /** Build (and memoise on disk via LocIndex) the client map around `near`. */
    static async create(opts: ClientCollisionOptions): Promise<ClientCollisionProvider> {
        return new ClientCollisionProvider(await build(opts));
    }

    /** The build area containing a tile, with the tile's coordinates inside it. */
    private locate(x: number, z: number): { area: Area; sx: number; sz: number } | null {
        const size = this.built.size;
        for (const area of this.built.areas) {
            const sx = x - area.baseX;
            const sz = z - area.baseZ;
            // The outer ring of a client's build area is _BOUNDS: skip it, so a tile on an area seam
            // is answered by the neighbouring area instead of reading as blocked.
            if (sx > 0 && sz > 0 && sx < size - 1 && sz < size - 1) return { area, sx, sz };
        }
        return null;
    }

    /** The rectangle this provider can answer about. */
    get bounds(): { x0: number; z0: number; x1: number; z1: number } {
        const size = this.built.size;
        const xs = this.built.areas.map(a => a.baseX);
        const zs = this.built.areas.map(a => a.baseZ);
        return {
            x0: Math.min(...xs) + 1,
            z0: Math.min(...zs) + 1,
            x1: Math.max(...xs) + size - 2,
            z1: Math.max(...zs) + size - 2,
        };
    }

    /** True when this provider can answer about the tile at all. */
    covers(level: number, x: number, z: number): boolean {
        if (!this.locate(x, z)) return false;
        return !!this.built.areas.some(a => a.maps[level] && this.locateIn(a, x, z));
    }

    private locateIn(area: Area, x: number, z: number): boolean {
        const size = this.built.size;
        const sx = x - area.baseX;
        const sz = z - area.baseZ;
        return sx > 0 && sz > 0 && sx < size - 1 && sz < size - 1;
    }

    private flags(level: number, x: number, z: number): number | null {
        const found = this.locate(x, z);
        if (!found) return null;
        const map = found.area.maps[level];
        if (!map) return null;
        return map.flags[this.built.CollisionMap.index(found.sx, found.sz)]!;
    }

    walkable(level: number, x: number, z: number): boolean {
        const f = this.flags(level, x, z);
        if (f === null) return false;
        return (f & this.built.CF.SQ_BLOCKED) === 0;
    }

    canStep(level: number, x: number, z: number, dx: number, dz: number): boolean {
        const here = this.flags(level, x, z);
        const there = this.flags(level, x + dx, z + dz);
        if (here === null || there === null) return false;
        const CF = this.built.CF;
        // Both sides of the edge, exactly as lite/movement.ts requires: the source tile must allow the
        // direction and the destination must allow the opposite one. A one-sided test over-reports.
        const [srcBit, dstBit] =
            dz === -1 ? [CF.PL_WALK_N, CF.PL_WALK_S]
            : dz === 1 ? [CF.PL_WALK_S, CF.PL_WALK_N]
            : dx === 1 ? [CF.PL_WALK_E, CF.PL_WALK_W]
            : [CF.PL_WALK_W, CF.PL_WALK_E];
        return (here & srcBit) === CF._OPEN && (there & dstBit) === CF._OPEN;
    }

    hasLineOfWalk(level: number, ax: number, az: number, bx: number, bz: number): boolean {
        return lineOfWalkViaSteps((l, x, z, dx, dz) => this.canStep(l, x, z, dx, dz), level, ax, az, bx, bz);
    }

    readFlags(level: number, x: number, z: number): number {
        return this.flags(level, x, z) ?? 0;
    }

    writeFlags(level: number, x: number, z: number, flags: number): void {
        const found = this.locate(x, z);
        if (!found) return;
        const map = found.area.maps[level];
        if (!map) return;
        map.flags[this.built.CollisionMap.index(found.sx, found.sz)] = flags;
    }
}

/** Build and install the client map in one call. */
export async function useClientCollision(opts: ClientCollisionOptions): Promise<ClientCollisionProvider> {
    const provider = await ClientCollisionProvider.create(opts);
    const { useCollision } = await import('./collision-provider');
    useCollision(provider);
    return provider;
}
