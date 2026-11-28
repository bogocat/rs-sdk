// Thieving: pickpocket Lumbridge's men/women. Measured activity for the rate table (M2).
//
//   DURATION_MS=30000 bash scripts/batch.sh <bot> thieve.ts
//
// Why this skill first among the untouched ones: it needs no items, no food and no travel
// (targets stand at (3216-3235, 3205-3219), a few steps from the Lumbridge spawn), and it is
// one of the 11 skills the fleet has never trained — so its first levels are the cheapest on
// the board. The server's own table is `skill_thieving`; bodies of men/women are the level-1
// rung, farmers (level 10) the next.
//
// The effect is xp, never the dispatch: `bot.pickpocketNpc` waits for thieving xp, a stun, or
// an op rejection and says which, so a stun streak is visible instead of looking like progress.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { stayAlive } from './survival';

const DURATION_MS = Number(process.env.DURATION_MS ?? 30_000);
const SPOT = { x: Number(process.env.THIEF_X ?? 3221), z: Number(process.env.THIEF_Z ?? 3219) };
const TARGET = new RegExp(process.env.THIEF_TARGET ?? '^(man|woman)$', 'i');
/**
 * Consecutive stuns are survivable (server table: `pickpocket.dbrow` — 8 stun ticks and 1
 * damage each, and the success chance is `stat_random(thieving, 180)` at the level-1 rung), so
 * this is a safety valve, not the primary check. The primary check is the xp stall below: a
 * bot can lose eight pickpockets in a row at level 3 and still be doing the right thing, but it
 * cannot spend 200 ticks without xp and be doing anything at all.
 */
const MAX_STUN_STREAK = Number(process.env.MAX_STUN_STREAK ?? 20);
/** No xp for this many ticks = the target or the spot is wrong, whatever the dispatches say. */
const STALL_TICKS = Number(process.env.STALL_TICKS ?? 200);

const thievingXp = (sdk: any) => sdk.getSkill('Thieving')?.experience ?? 0;

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;

    const walk = await bot.walkTo(SPOT.x, SPOT.z, 6, { timeout: 30_000 });
    if (!walk.success) throw new Error(`cannot reach (${SPOT.x},${SPOT.z}): ${walk.message}`);

    const tick0 = sdk.getState()?.tick ?? 0;
    const xp0 = thievingXp(sdk);
    const lvl0 = sdk.getSkill('Thieving')?.baseLevel ?? 1;

    let steals = 0;
    let stuns = 0;
    let failures = 0; // failed attempts that were not stuns (level too low, target moved)
    let stunStreak = 0;
    let misses = 0;
    let lastXpTick = sdk.getState()?.tick ?? 0;
    let hpFloor = sdk.getState()?.player?.hp ?? 0;
    const start = Date.now();

    while (Date.now() - start < DURATION_MS) {
        const st = sdk.getState();
        if (!st?.inGame) throw new Error('lost game session');
        if (st.player?.lifeId !== lifeId0) throw new Error('died during thieving');

        // Nothing here hits back, but an imp wanders past; eat/fight rather than stop.
        await stayAlive(bot, sdk, msg => console.log(`[thieve] ${msg}`));
        const hp = sdk.getState()?.player?.hp ?? 0;
        hpFloor = Math.min(hpFloor, hp);

        // Prefer a reachable target near the spot; walk back if none are in view.
        const target = sdk.findNearbyNpc(TARGET, { reachable: true });
        if (!target) {
            await bot.walkTo(SPOT.x, SPOT.z, 6, { timeout: 10_000 }).catch(() => {});
            if (++misses > 8) throw new Error(`no pickpocketable target near (${SPOT.x},${SPOT.z})`);
            continue;
        }
        const hasSteal = (target.optionsWithIndex ?? []).some((o: any) => /pickpocket|steal/i.test(o.text));
        if (!hasSteal) {
            if (++misses > 8) throw new Error(`${target.name} has no pickpocket option near (${SPOT.x},${SPOT.z})`);
            continue;
        }

        const before = thievingXp(sdk);
        const res = await bot.pickpocketNpc(target);
        const gained = thievingXp(sdk) - before;
        const tickNow = sdk.getState()?.tick ?? 0;
        if (gained > 0) {
            steals++;
            stunStreak = 0;
            misses = 0;
            lastXpTick = tickNow;
        } else if (res.reason === 'stunned') {
            // A stun costs ticks and gives nothing; a streak means the level is too low for
            // this NPC (a plain failure is just a miss, which is expected at level 1).
            stuns++;
            stunStreak++;
            if (stunStreak >= MAX_STUN_STREAK) {
                throw new Error(`stunned ${stunStreak}x in a row on ${target.name} at thieving level ${sdk.getSkill('Thieving')?.baseLevel ?? '?'}`);
            }
        } else {
            failures++;
            if (res.reason === 'cant_reach' || res.reason === 'npc_not_found') misses++;
        }

        // Stall guard on the only thing that counts: xp.
        if (tickNow - lastXpTick > STALL_TICKS) {
            throw new Error(`no thieving xp in ${tickNow - lastXpTick} ticks (${failures} misses, ${stuns} stuns, ${steals} steals)`);
        }
    }

    const end = sdk.getState();
    const ticks = (end?.tick ?? tick0) - tick0;
    const xp = thievingXp(sdk) - xp0;
    const summary = {
        elapsedMs: Date.now() - start,
        ticks,
        attempts: steals + stuns,
        steals,
        stuns,
        failures,
        xp,
        xpPerTick: ticks > 0 ? Number((xp / ticks).toFixed(2)) : 0,
        ticksPerSteal: steals > 0 ? Number((ticks / steals).toFixed(1)) : null,
        level: `${lvl0} -> ${sdk.getSkill('Thieving')?.baseLevel ?? '?'}`,
        hpFloor,
        coins: sdk.findInventoryItem(/^coins$/i)?.count ?? 0,
    };
    console.log('[thieve] ' + JSON.stringify(summary));
    if (xp <= 0) throw new Error(`no thieving xp in ${ticks} ticks (${stuns} stuns, ${steals} steals)`);

    const logout = await sdk.sendClickComponent(2458);
    console.log('[thieve] logout: ' + JSON.stringify(logout));
});
