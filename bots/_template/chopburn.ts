declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { stayAlive } from './survival';

// Measure the cheapest early progression loop: chop a log, burn it, repeat.
//
//   DURATION_MS=60000 bash scripts/batch.sh <bot> chopburn.ts
//
// The scoreboard counts total level (sum over skills) and breaks ties by playtime, so
// xp/tick is the only thing that matters. Chopping alone yields 25 xp/log in one skill;
// burning the same log adds 40 xp in a second skill (which is *cheap* to level early).
// Whether that beats pure chopping depends entirely on how many ticks a burn costs, which
// this program measures instead of assuming.

const DURATION_MS = Number(process.env.DURATION_MS ?? process.env.WOODCUT_MS ?? 60_000);
const SPOT = { x: Number(process.env.CHOP_X ?? 3193), z: Number(process.env.CHOP_Z ?? 3226) };

const xp = (sdk: any, name: string) => sdk.getSkill(name)?.experience ?? 0;

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;

    const walk = await bot.walkTo(SPOT.x, SPOT.z, 4, { timeout: 30_000 });
    if (!walk.success) throw new Error(`cannot reach (${SPOT.x},${SPOT.z}): ${walk.message}`);

    const tick0 = sdk.getState()?.tick ?? 0;
    const wc0 = xp(sdk, 'Woodcutting');
    const fm0 = xp(sdk, 'Firemaking');

    let chops = 0;
    let burns = 0;
    let failed = 0;
    const start = Date.now();

    while (Date.now() - start < DURATION_MS) {
        const st = sdk.getState();
        if (!st?.inGame) throw new Error('lost game session');
        if (st.player?.lifeId !== lifeId0) throw new Error('died during chopburn');
        await stayAlive(bot, sdk, msg => console.log(`[chopburn] ${msg}`));

        // Plain name + reachable match, same as woodcut.ts. (An earlier comment here
        // blamed `withOption` for a 0-chop run; that run was an axeless bot - the filter
        // was never actually tested against a healthy character.)
        const tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
        if (!tree) {
            if (++failed > 6) {
                const st2 = sdk.getState();
                throw new Error(
                    `no reachable tree from (${st2?.player?.worldX},${st2?.player?.worldZ}) near (${SPOT.x},${SPOT.z})`
                );
            }
            await bot.walkTo(SPOT.x, SPOT.z, 4, { timeout: 20_000 }).catch(() => {});
            continue;
        }

        const chop = await bot.chopTree(tree);
        if (!chop.success) {
            if (++failed > 6) throw new Error(`chop failure streak: ${chop.message}`);
            continue;
        }
        chops++;
        failed = 0;

        const burn = await bot.burnLogs(/^logs$/i).catch((e: Error) => ({ success: false, message: e.message }));
        if (burn.success) burns++;
        else if (++failed > 6) throw new Error(`burn failure streak: ${burn.message}`);
    }

    const end = sdk.getState();
    const ticks = (end?.tick ?? tick0) - tick0;
    const wc = xp(sdk, 'Woodcutting') - wc0;
    const fm = xp(sdk, 'Firemaking') - fm0;
    const summary = {
        elapsedMs: Date.now() - start,
        ticks,
        chops,
        burns,
        wcXp: wc,
        fmXp: fm,
        xpTotal: wc + fm,
        xpPerTick: ticks > 0 ? Number(((wc + fm) / ticks).toFixed(2)) : 0,
        ticksPerChop: chops > 0 ? Number((ticks / chops).toFixed(1)) : null,
        wcLevel: end?.skills?.find((s: any) => s.name === 'Woodcutting')?.baseLevel,
        fmLevel: end?.skills?.find((s: any) => s.name === 'Firemaking')?.baseLevel,
        hp: end?.player ? `${end.player.hp}/${end.player.maxHp}` : null,
    };
    console.log('[chopburn] ' + JSON.stringify(summary));

    const logout = await sdk.sendClickComponent(2458);
    console.log('[chopburn] logout: ' + JSON.stringify(logout));
    if (!(summary.xpTotal > 0)) throw new Error('no xp observed');
    return summary;
}, { timeout: DURATION_MS + 180_000 });
