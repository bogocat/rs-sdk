// T2 world index: the same rows, built from what a client downloads.
//
// `scripts/lib/world-index-content.ts` (T1) reads `server/content/**`: the `.jm2` maps plus the
// `.loc` / `.npc` / `.obj` config files. This one reads the two artifacts every client fetches —
// `/versionlist<CRC>` + `/ondemand.zip` for placements, and the `config` archive for names and ops —
// and produces the same `Placed` rows, so `findPlaced`/`placed` in `scripts/world-index.ts` answer
// identically whichever source is installed.
//
// Coverage today, with the reason for each gap:
//
//   - **locs: complete.** `LocIndex` has every placed loc (id, shape, angle, level, x, z) and
//     `LocType` has name/op/width/length/forceapproach. This is the same data the server places from,
//     so the rows should match the T1 index exactly — `scripts/test/world-index-client.test.ts` says
//     whether they do.
//   - **npcs: absent.** The client cache has no spawn table; NPCs are spawned by the server and a
//     client learns them when they wander into view. A portable agent has to remember what it sees
//     (that is observation, not a shipped index) or query its own scene — neither is this file's job.
//   - **objs: absent.** Same reason: ground items are map spawns the server places; the client sees
//     them when they are in view.
//   - **huntmode/huntrange (the danger field): absent by construction.** Aggression is server config.
//     `scripts/lib/hostiles.ts` therefore stays T1 until there is an observation-based replacement.
//   - **debug names: absent.** `spiralstairs`-style names live in the server's `pack/*.pack`, not in
//     the client cache. Rows carry `loc_<id>` instead, so a search that matches the *debug* name (as
//     opposed to the display name) will not find it on this source. Display names, ids, ops,
//     footprints, shape and angle are all exact.

import type { Placed } from '../world-index';

const LITE = '../../server/webclient/src';

export type ClientWorldIndexOptions = {
    /** Where the client would fetch from: `http://host:port`. */
    origin: string;
    cacheDir?: string;
    /** Versionlist CRC; fetched from `/crc` when omitted. */
    versionlistCrc?: number;
    quiet?: boolean;
};

type AnyModule = Record<string, any>;

async function liteModule(path: string): Promise<AnyModule> {
    return (await import(/* @vite-ignore */ `${LITE}/${path}` as string)) as AnyModule;
}

/** Every placed loc, with the client's own config data attached. */
export async function buildClientWorldIndex(opts: ClientWorldIndexOptions): Promise<Placed[]> {
    await liteModule('lite/dom-shim.ts'); // config decoders touch `document` at import time
    const cache = await liteModule('lite/cache.ts');
    const locs = await liteModule('lite/world/LocIndex.ts');
    const locTypeModule = await liteModule('config/LocType.ts');
    const locShapeModule = await liteModule('dash3d/LocShape.ts');
    const locLayerModule = await liteModule('dash3d/LocLayer.ts');

    const cacheDir = opts.cacheDir ?? `${process.env.HOME}/.cache/rs-sdk-lite`;
    const { checksums } = await cache.loadCache({ origin: opts.origin, cacheDir, members: true, quiet: opts.quiet ?? true });
    const crc = opts.versionlistCrc ?? checksums[5];
    const index = await locs.LocIndex.load({ origin: opts.origin, cacheDir, versionlistCrc: crc, quiet: opts.quiet ?? true });

    const LocType = locTypeModule.default;
    const LocLayer = locLayerModule.LocLayer;
    const rows: Placed[] = [];
    const seen = new Set<string>();

    for (const layer of [LocLayer.WALL, LocLayer.WALL_DECOR, LocLayer.GROUND, LocLayer.GROUND_DECOR]) {
        for (const [level, x, z, locId, shape, angle] of index.entries(layer) as Generator<[number, number, number, number, number, number]>) {
            const key = `${level},${x},${z},${locId}`;
            if (seen.has(key)) continue;
            seen.add(key);

            const type = LocType.list(locId);
            const name: string | null = type?.name ?? null;
            const ops: string[] = (type?.op ?? []).filter((o: unknown) => typeof o === 'string' && o.length > 0);
            // The T1 index drops unnamed, option-less scenery (~90% of rows, zero use). Match it, so the
            // two sources are comparable and a bot's search results do not change with the source.
            if (!name && ops.length === 0) continue;

            rows.push({
                type: 'loc',
                id: locId,
                debug: type?.debugname ?? `loc_${locId}`,
                name,
                ops,
                x,
                z,
                level,
                extra: shape,
                width: type?.width ?? 1,
                length: type?.length ?? 1,
                angle,
                // Raw, like the T1 index and the engine: `rsmod.reached` takes the mask and the angle
                // together and does its own rotation. Rotating here would double-apply it.
                forceapproach: type?.forceapproach ?? 0,
            });
        }
    }
    return rows;
}

/** Build and install the cache-derived index. */
export async function useClientWorldIndex(opts: ClientWorldIndexOptions): Promise<{ id: string; tier: string; rows: Placed[] }> {
    const rows = await buildClientWorldIndex(opts);
    const worldIndex = await import('../world-index');
    worldIndex.useWorldIndex({ id: 'client-cache', tier: 't2', load: () => rows });
    return { id: 'client-cache', tier: 't2', rows };
}
