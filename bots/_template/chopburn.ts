declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { jitter, phaseAlign, stayAlive } from './survival';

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

// Tier table taken from the SERVER, not the wiki (which is wrong about willows):
// server/content/scripts/skill_firemaking/configs/firemaking.obj
//   logs 1/400xp · oak 15/600 · willow 30/900 · maple 45/1350 · yew 60/2025
// Burning a willow instead of a normal log is 2.25x the xp for the same tick, and a yew is
// 5x. Woodcutting levels gate the tree, Firemaking levels gate the burn, so the best tier is
// the highest one both skills allow.
const LOG_TIERS = [
    { tree: /^yew$/i, log: /^yew logs$/i, wc: 60, fm: 60, fmXp: 2025 },
    { tree: /^maple$/i, log: /^maple logs$/i, wc: 45, fm: 45, fmXp: 1350 },
    { tree: /^willow$/i, log: /^willow logs$/i, wc: 30, fm: 30, fmXp: 900 },
    { tree: /^oak$/i, log: /^oak logs$/i, wc: 15, fm: 15, fmXp: 600 },
    { tree: /^tree$/i, log: /^logs$/i, wc: 1, fm: 1, fmXp: 400 },
];

function bestTier(sdk: any) {
    const wc = sdk.getSkill('Woodcutting')?.baseLevel ?? 1;
    const fm = sdk.getSkill('Firemaking')?.baseLevel ?? 1;
    return LOG_TIERS.find(t => wc >= t.wc && fm >= t.fm) ?? LOG_TIERS[LOG_TIERS.length - 1]!;
}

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
        await phaseAlign(sdk, process.env.BOT_USERNAME ?? 'bot');
        await jitter(sdk);
        await stayAlive(bot, sdk, msg => console.log(`[chopburn] ${msg}`));

        // Choose the best burnable tier this character can both chop and burn. Falls back
        // to plain trees, so a level-1 account behaves exactly as before.
        const tier = bestTier(sdk);
        let tree = sdk.findNearbyLoc(tier.tree, { reachable: true });
        if (!tree && tier !== LOG_TIERS[LOG_TIERS.length - 1]) {
            tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true }); // no high-tier tree here
        }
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

        // Burn the best log in the pack: any tier's log is worth more than the next chop.
        const burn = await bot.burnLogs(/logs$/i).catch((e: Error) => ({ success: false, message: e.message }));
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
        tier: bestTier(sdk).tree.source,
        hp: end?.player ? `${end.player.hp}/${end.player.maxHp}` : null,
    };
    console.log('[chopburn] ' + JSON.stringify(summary));

    const logout = await sdk.sendClickComponent(2458);
    console.log('[chopburn] logout: ' + JSON.stringify(logout));
    if (!(summary.xpTotal > 0)) throw new Error('no xp observed');
    return summary;
}, { timeout: DURATION_MS + 180_000 });
