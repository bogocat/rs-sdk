declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { stayAlive, survey } from './survival';

// Combat training: the only way to raise **Hitpoints**, which is what actually caps a
// session. Every point of damage dealt gives Hitpoints xp, so max HP grows with fighting,
// and a 10-HP account that gets to 20 HP can absorb a spider that used to end its session.
//
//   DURATION_MS=120000 bash scripts/batch.sh <bot> combat.ts
//
// Targets are low-level and (mostly) not aggressive: rats, giant rats, chickens, ducks,
// men/women and goblins near Lumbridge. Combat style is rotated by env (or left alone), so
// Attack/Strength/Defence all level - on this scoreboard each skill level is worth the same
// +1, so spreading xp across four skills beats stacking one.

const DURATION_MS = Number(process.env.DURATION_MS ?? process.env.WOODCUT_MS ?? 120_000);
const HUNT = { x: Number(process.env.HUNT_X ?? 3218), z: Number(process.env.HUNT_Z ?? 3230) };
const TARGETS = /^(giant rat|rat|chicken|duck|goblin|man|woman)$/i;
const STYLE = process.env.COMBAT_STYLE !== undefined ? Number(process.env.COMBAT_STYLE) : null;

const skillXp = (sdk: any, name: string) => sdk.getSkill(name)?.experience ?? 0;
const combatXp = (sdk: any) =>
    ['Attack', 'Strength', 'Defence', 'Hitpoints'].reduce((n, s) => n + skillXp(sdk, s), 0);

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;

    // Style 0/1/2/3 = the four combat modes; rotating them levels different skills.
    if (STYLE !== null) await sdk.sendSetCombatStyle(STYLE).catch(() => {});

    const walk = await bot.walkTo(HUNT.x, HUNT.z, 6, { timeout: 45_000 });
    if (!walk.success) throw new Error(`cannot reach the hunting ground (${HUNT.x},${HUNT.z}): ${walk.message}`);

    const start = Date.now();
    const tick0 = sdk.getState()?.tick ?? 0;
    const hp0 = sdk.getSkill('Hitpoints')?.experience ?? 0;
    const xp0 = combatXp(sdk);
    let kills = 0;
    let attempts = 0;
    let lastProgressTick = tick0;

    while (Date.now() - start < DURATION_MS) {
        const st = sdk.getState();
        if (!st?.inGame) throw new Error('lost game session');
        if (st.player?.lifeId !== lifeId0) throw new Error('died during combat training');

        await stayAlive(bot, sdk, msg => console.log(`[combat] ${msg}`));

        const now = combatXp(sdk);
        if (now > xp0) lastProgressTick = st.tick ?? lastProgressTick;
        if ((st.tick ?? 0) - lastProgressTick > Number(process.env.STALL_TICKS ?? 200)) {
            throw new Error(`stalled: no combat xp in ${(st.tick ?? 0) - lastProgressTick} ticks`);
        }

        const target = (st.nearbyNpcs ?? [])
            .filter((n: any) => TARGETS.test(n.name))
            .sort((a: any, b: any) => a.distance - b.distance)[0];
        if (!target) {
            // Nothing to hit: shuffle within the hunting ground rather than standing still.
            await bot.walkTo(HUNT.x, HUNT.z, 8, { timeout: 20_000 }).catch(() => {});
            await sdk.waitForTicks(2).catch(() => {});
            continue;
        }

        attempts++;
        const res = await bot.attack(target).catch((e: Error) => ({ success: false, message: e.message }));
        if (!res.success) {
            if (attempts % 5 === 0) console.log(`[combat] attack failed: ${res.message}`);
            await sdk.waitForTicks(2).catch(() => {});
            continue;
        }
        // Wait for the target to disappear (killed) or for us to be interrupted.
        await sdk
            .waitForCondition((s: any) => !(s?.nearbyNpcs ?? []).some((n: any) => n.index === target.index), 20_000)
            .catch(() => {});
        if (!(sdk.getState()?.nearbyNpcs ?? []).some((n: any) => n.index === target.index)) kills++;
    }

    const end = sdk.getState();
    const ticks = (end?.tick ?? tick0) - tick0;
    const hpXp = (sdk.getSkill('Hitpoints')?.experience ?? 0) - hp0;
    const totalXp = combatXp(sdk) - xp0;
    const summary = {
        elapsedMs: DURATION_MS,
        ticks,
        kills,
        attacks: attempts,
        xpTotal: totalXp,
        hitpointsXp: hpXp,
        xpPerTick: ticks > 0 ? Number((totalXp / ticks).toFixed(2)) : 0,
        hp: end?.player ? `${end.player.hp}/${end.player.maxHp}` : null,
        levels: {
            Attack: sdk.getSkill('Attack')?.baseLevel,
            Strength: sdk.getSkill('Strength')?.baseLevel,
            Defence: sdk.getSkill('Defence')?.baseLevel,
            Hitpoints: sdk.getSkill('Hitpoints')?.baseLevel,
        },
    };
    console.log('[combat] ' + JSON.stringify(summary));

    const logout = await sdk.sendClickComponent(2458);
    console.log('[combat] logout: ' + JSON.stringify(logout));
    if (!(totalXp > 0)) throw new Error(`no combat xp observed (hp ${survey(sdk).hp}/${survey(sdk).maxHp})`);
    return summary;
}, { timeout: DURATION_MS + 180_000 });
