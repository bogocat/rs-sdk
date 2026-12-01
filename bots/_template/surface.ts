// Get back to the surface from a basement.
//
//   bash scripts/batch.sh <bot> surface.ts
//
// A basement is not a different plane: it is the same level 0 with `z > 6400` (the Tree Gnome
// Village dungeon is (2533,9555), its ladder on the surface is (2533,3155)). The client will not
// route across that boundary and reports "the target may be underground or on a different plane
// that requires a ladder/stairs", so every program that ends underground leaves the bot unable to
// reach anything — including the bank, which is how a bot holding Glarial's pebble spent a session
// going nowhere (2026-11-30).
//
// The ladder is usually visible from where the bot stands; when it is not (a room whose door
// closed behind you), the world index gives the nearest `Climb-up` and `walkRoute` gets there.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { here, walkRoute } from './quest-lib';
import { findPlaced } from '../../scripts/world-index';

/** "Underground" in this world: the basement offset added to z (`ladders.rs2` `+6400`). */
const BASEMENT_Z = 6400;
const CLIMB_UP = /climb-up|climb up/i;

await runScript(async ({ bot, sdk }) => {
    if (!sdk.getState()?.inGame) throw new Error('not in game');
    const start = here(sdk);
    if (start.z <= BASEMENT_Z) {
        console.log(`[surface] already on the surface: (${start.x},${start.z}) L${start.level}`);
        return;
    }

    for (let attempt = 1; attempt <= 6; attempt++) {
        const at = here(sdk);
        if (at.z <= BASEMENT_Z) break;

        // 1. A door between us and the ladder first: several rooms close behind you.
        const door = sdk.findNearbyLoc(/door|gate/i, { reachable: true });
        if (door) {
            const opt = (door.optionsWithIndex ?? []).find((o: any) => /open/i.test(o.text))?.opIndex;
            if (opt !== undefined) {
                await sdk.sendInteractLoc(door.x, door.z, (door as any).id, opt).catch(() => null);
                await sdk.waitForTicks(3).catch(() => null);
                console.log(`[surface] opened ${door.name} at (${door.x},${door.z})`);
            }
        }

        // 2. The ladder, if the client can see it.
        let ladder = sdk.findNearbyLoc(/ladder|staircase|stairs/i, { reachable: true });
        if (ladder && !(ladder.optionsWithIndex ?? []).some((o: any) => CLIMB_UP.test(o.text))) ladder = null;

        // 3. Otherwise ask the index where the nearest way up is and walk to it. "Nearest" is not
        // enough: an underground area holds several sealed basements (the waterfall rooms at
        // z~9861-9918 and a separate cave at z~9951), and the nearest ladder can be in a region that
        // cannot be walked to at all. Try candidates in distance order until one routes.
        if (!ladder) {
            const candidates = findPlaced({
                type: 'loc',
                name: /ladder|staircase|stairs/i,
                near: { x: at.x, z: at.z },
                radius: 120,
                limit: 12,
            })
                .filter(r => r.ops.some(op => CLIMB_UP.test(op)))
                .slice(0, 6);
            for (const row of candidates) {
                const walked = await walkRoute(bot, sdk, { x: row.x, z: row.z }).catch(() => null);
                console.log(`[surface] candidate ${row.name}@(${row.x},${row.z}): ` + JSON.stringify(walked));
                if (!walked?.ok) continue;
                ladder = sdk.findNearbyLoc(/ladder|staircase|stairs/i, { reachable: true });
                if (ladder && !(ladder.optionsWithIndex ?? []).some((o: any) => CLIMB_UP.test(o.text))) ladder = null;
                if (ladder) break;
            }
        }

        if (!ladder) {
            // Nothing to climb: still boxed in. Move toward the last known surface-aligned spot.
            console.log('[surface] no Climb-up in reach; walking toward the room exit');
            await walkRoute(bot, sdk, { x: at.x, z: at.z - 40 }).catch(() => null);
            continue;
        }

        const opt = (ladder.optionsWithIndex ?? []).find((o: any) => CLIMB_UP.test(o.text))!.opIndex;
        const res = await sdk.sendInteractLoc(ladder.x, ladder.z, (ladder as any).id, opt).catch(() => null);
        await sdk.waitForTicks(8).catch(() => null);
        const now = here(sdk);
        console.log(`[surface] ${ladder.name}@(${ladder.x},${ladder.z}) climb-up: ` +
            JSON.stringify({ ok: (res as any)?.success, from: at, to: now }));
    }

    const end = here(sdk);
    console.log(`[surface] RESULT z=${end.z} ${end.z <= BASEMENT_Z ? 'surface' : 'STILL UNDERGROUND'} at (${end.x},${end.z})`);
    if (end.z > BASEMENT_Z) throw new Error(`could not reach the surface; stuck at (${end.x},${end.z})`);
});
