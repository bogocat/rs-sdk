declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

// Phase 1: bounded woodcutting batch. Chops, drops logs when full, logs out at the end.
// The batch is time-bounded on purpose: playtime is the hiscore tiebreak, so every
// logged-in tick has to buy something.
//
//   WOODCUT_MS=240000 bash scripts/batch.sh <bot> woodcut.ts
//
// Fleet knobs (env):
//   CHOP_X / CHOP_Z      tile to walk to before chopping (spread bots across tree
//                        clusters; sharing one cluster makes them fell each other's trees
//                        - "Tree was felled by someone else" - and all of them stall)
//   MIN_HP_FRAC          abort instead of dying when HP drops below this fraction
//
// Fails (non-zero) on: death, no tree found, or a chop failure streak. Success is only
// claimed when the woodcutting XP actually moved.

const DURATION_MS = Number(process.env.WOODCUT_MS ?? 240_000);
const LOGS_DROP_AT = 24; // occupied slots before banking-by-dropping
const MAX_FAIL_STREAK = 6;
const TREE_AREA = {
    x: Number(process.env.CHOP_X ?? 3200),
    z: Number(process.env.CHOP_Z ?? 3225),
};
// A giant spider next to the Lumbridge trees killed a 10-minute batch on 2026-11-27:
// it dropped the axe, and every later chop failed with "You do not have an axe".
// Dying is worse than stopping, because death costs the gear.
const MIN_HP_FRAC = Number(process.env.MIN_HP_FRAC ?? 0.7);
// Retreat target: the quiet trees west of the Lumbridge spawn, NOT the spawn itself -
// the spawn tile is where the rats are (observed: a retreat to (3222,3222) kept losing hp).
const RETREAT = { x: Number(process.env.RETREAT_X ?? 3193), z: Number(process.env.RETREAT_Z ?? 3226) };

const wc = (sdk: any) => sdk.getState()?.skills?.find((k: any) => /^woodcutting$/i.test(k.name));

await runScript(async ({ bot, sdk }) => {
    const start = Date.now();
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;
    const xp0 = wc(sdk)?.experience ?? 0;
    const lvl0 = wc(sdk)?.baseLevel ?? 1;

    let chops = 0;
    let drops = 0;
    let fails = 0;
    let totalChopMs = 0;
    const treesSeen = new Set<string>();

    while (Date.now() - start < DURATION_MS) {
        const st = sdk.getState();
        if (st?.player?.lifeId !== lifeId0) throw new Error(`died (lifeId ${lifeId0} -> ${st?.player?.lifeId})`);
        if (!st?.inGame) throw new Error('lost game session');
        const hp = st?.player?.hp ?? 0;
        const maxHp = st?.player?.maxHp || 10;
        if (maxHp > 0 && hp / maxHp < MIN_HP_FRAC) {
            // Stopping is not enough: something is hitting us. Eat if we have food, then
            // walk out of range, and only give up if that fails. A death drops the axe and
            // every later chop fails with "You do not have an axe", which is worse than a
            // short retreat.
            // Eat everything edible, then step away from whatever is hitting us.
            for (let bites = 0; bites < 6; bites++) {
                const s2 = sdk.getState();
                if ((s2?.player?.hp ?? 0) / maxHp >= MIN_HP_FRAC) break;
                const food = (s2?.inventory ?? []).find((i: any) => /bread|shrimps|meat|fish/i.test(i.name));
                if (!food) break;
                await bot.eatFood(food.name).catch(() => {});
            }
            const retreat = await bot
                .walkTo(RETREAT.x, RETREAT.z, 6, { timeout: 20_000 })
                .catch(() => ({ success: false, message: 'walk failed' }));
            const hp2 = sdk.getState()?.player?.hp ?? 0;
            if (!retreat.success || hp2 / maxHp < MIN_HP_FRAC) {
                throw new Error(`hp ${hp2}/${maxHp} below ${MIN_HP_FRAC * 100}% after retreating to (${RETREAT.x},${RETREAT.z}): ${retreat.message}`);
            }
            console.log(`[woodcut] retreated to (${RETREAT.x},${RETREAT.z}) at ${hp2}/${maxHp} hp`);
            continue;
        }

        if ((st.inventory?.length ?? 0) >= LOGS_DROP_AT) {
            const d = await bot.dropItem(/^logs$/i, 'all');
            if (d.slotsDropped > 0) drops += d.slotsDropped;
            continue;
        }

        // `reachable: true` is not optional here: without it the SDK happily returns a
        // tree behind a fence, the client's routefinder rejects the click without sending
        // anything, and the action wastes a full timeout per attempt. Observed 2026-11-28:
        // four bots repeatedly targeting loc 1278 "no route" until their batch budget ran out.
        let tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
        if (!tree) {
            const walk = await bot.walkTo(TREE_AREA.x, TREE_AREA.z, 8, { timeout: 20_000 });
            if (!walk.success) {
                if (++fails > MAX_FAIL_STREAK) {
                    const st2 = sdk.getState();
                    throw new Error(
                        `cannot reach the chop area (${TREE_AREA.x},${TREE_AREA.z}) from ` +
                            `(${st2?.player?.worldX},${st2?.player?.worldZ}): ${walk.message}`
                    );
                }
                continue;
            }
            tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
            if (!tree) {
                if (++fails > MAX_FAIL_STREAK) throw new Error('no reachable tree after walking');
                continue;
            }
        }

        treesSeen.add(`${tree.x},${tree.z}`);
        const t0 = Date.now();
        const res = await bot.chopTree(tree);
        totalChopMs += Date.now() - t0;
        if (res.success) {
            chops++;
            fails = 0;
        } else if (++fails > MAX_FAIL_STREAK) {
            throw new Error(`chop failure streak: ${res.message}`);
        }
    }

    const xp1 = wc(sdk)?.experience ?? 0;
    const lvl1 = wc(sdk)?.baseLevel ?? 1;
    const elapsed = Date.now() - start;
    const summary = {
        elapsedMs: elapsed,
        chops,
        xp0,
        xp1,
        xpGained: xp1 - xp0,
        level0: lvl0,
        level1: lvl1,
        xpPerHour: Math.round(((xp1 - xp0) / elapsed) * 3_600_000),
        chopsPerHour: Number(((chops / elapsed) * 3_600_000).toFixed(1)),
        msPerChop: chops ? Math.round(totalChopMs / chops) : null,
        logsDropped: drops,
        treesUsed: treesSeen.size,
        gateway: process.env.GATEWAY_URL ?? 'remote',
    };
    console.log('[woodcut] ' + JSON.stringify(summary));
    if (!(xp1 > xp0)) throw new Error(`no woodcutting xp observed (${xp0} -> ${xp1})`);

    const logout = await sdk.sendClickComponent(2458);
    console.log('[woodcut] logout: ' + JSON.stringify(logout));
    return summary;
}, { timeout: DURATION_MS + 120_000 });
