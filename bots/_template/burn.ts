// Firemaking alone: burn a stock of logs, no chopping (M2 rate for the skill on its own).
//
//   DURATION_MS=30000 bash scripts/batch.sh <bot> burn.ts
//
// `chopburn.ts` measures chop+burn together, which hides what the burn is worth: the same chop
// reads 12.5 xp/tick alone and 46-88 with burning, because Firemaking pays per log for the same
// ticks. This program isolates the burn so the table has both halves — the same split that
// `FLETCH_STOCK_MS` gives fletching.
//
// Server table (`skill_firemaking/configs/firemaking.obj`): logs 400, oak 600, willow 900,
// maple 1350, yew 2025 — server units, so 1,000 / 1,500 / 2,250 / 3,375 / 5,062 client xp at
// xpRate 25.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { stayAlive } from './survival';

const DURATION_MS = Number(process.env.DURATION_MS ?? 30_000);
const SPOT = { x: Number(process.env.FIRE_X ?? 3193), z: Number(process.env.FIRE_Z ?? 3226) };

const fmXp = (sdk: any) => sdk.getSkill('Firemaking')?.experience ?? 0;
const logCount = (sdk: any) =>
    (sdk.getState()?.inventory ?? []).filter((i: any) => /logs$/i.test(i.name)).reduce((n: number, i: any) => n + i.count, 0);

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;
    if (!sdk.findInventoryItem(/tinderbox/i)) throw new Error('no tinderbox in inventory');
    if (logCount(sdk) === 0) throw new Error('no logs in the pack: stock logs first (woodcut/fletch stock phase)');

    const walk = await bot.walkTo(SPOT.x, SPOT.z, 3, { timeout: 30_000 });
    if (!walk.success) throw new Error(`cannot reach (${SPOT.x},${SPOT.z}): ${walk.message}`);

    const tick0 = sdk.getState()?.tick ?? 0;
    const xp0 = fmXp(sdk);
    const logs0 = logCount(sdk);
    const lvl0 = sdk.getSkill('Firemaking')?.baseLevel ?? 1;
    let burns = 0;
    let fails = 0;
    const start = Date.now();

    while (Date.now() - start < DURATION_MS) {
        const st = sdk.getState();
        if (!st?.inGame) throw new Error('lost game session');
        if (st.player?.lifeId !== lifeId0) throw new Error('died while burning');
        await stayAlive(bot, sdk, msg => console.log(`[burn] ${msg}`));

        if (logCount(sdk) === 0) break; // the stock is the session: no chopping mixed in

        const before = fmXp(sdk);
        const res = await bot.burnLogs().catch((e: Error) => ({ success: false, message: e.message }));
        if (fmXp(sdk) > before) {
            burns++;
            fails = 0;
            // You cannot light a fire where one is already burning: step off the tile we just
            // set alight, or every following click is "You can't light a fire here."
            const p = sdk.getState()?.player;
            if (p) await bot.walkTo(p.worldX + (burns % 2 === 0 ? 2 : -2), p.worldZ + 2, 0, { timeout: 8000 }).catch(() => null);
            continue;
        }
        // No xp: either a bad tile (move on) or the fire is still burning under us.
        if (++fails > 6) throw new Error(`burn failure streak: ${res.message}`);
        const p2 = sdk.getState()?.player;
        if (p2) await bot.walkTo(p2.worldX + (fails % 2 === 0 ? 3 : -3), p2.worldZ - 2, 0, { timeout: 8000 }).catch(() => null);
    }

    const end = sdk.getState();
    const ticks = (end?.tick ?? tick0) - tick0;
    const xp = fmXp(sdk) - xp0;
    const summary = {
        elapsedMs: Date.now() - start,
        ticks,
        logsBurned: logs0 - logCount(sdk),
        burns,
        xp,
        xpPerTick: ticks > 0 ? Number((xp / ticks).toFixed(2)) : 0,
        ticksPerBurn: burns > 0 ? Number((ticks / burns).toFixed(1)) : null,
        level: `${lvl0} -> ${sdk.getSkill('Firemaking')?.baseLevel ?? '?'}`,
    };
    console.log('[burn] ' + JSON.stringify(summary));
    if (xp <= 0) throw new Error(`no firemaking xp in ${ticks} ticks`);

    const logout = await sdk.sendClickComponent(2458);
    console.log('[burn] logout: ' + JSON.stringify(logout));
});
