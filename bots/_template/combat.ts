declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { jitter, phaseAlign, stayAlive, survey } from './survival';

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
const TARGETS = /^(giant rat|rat|chicken|duck|goblin|man|woman|cow)$/i;

// Damage-first pumping (method from the runebench combat traces): combat xp is proportional
// to damage dealt, so Strength first (raises max hit for every style), then Attack
// (accuracy), then whatever is left to Defence. Style indices: 0 accurate, 1 aggressive,
// 2 controlled, 3 defensive.
const PUMP = (process.env.COMBAT_PUMP ?? 'strength,attack,defence').split(',').map(s => s.trim());
const STYLE_FOR: Record<string, number> = { attack: 0, strength: 1, controlled: 2, defence: 3 };
const STYLE = process.env.COMBAT_STYLE !== undefined ? Number(process.env.COMBAT_STYLE) : null;

const skillXp = (sdk: any, name: string) => sdk.getSkill(name)?.experience ?? 0;
const combatXp = (sdk: any) =>
    ['Attack', 'Strength', 'Defence', 'Hitpoints'].reduce((n, s) => n + skillXp(sdk, s), 0);

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;

    // Pick the style from the pumping order unless one was pinned: train the earliest
    // skill in PUMP that is still below its target share, else fall through the list.
    const styleForPhase = async (): Promise<string> => {
        const want = Number(process.env.STYLE_LEVELS ?? 0);
        for (const skill of PUMP) {
            const lvl = sdk.getSkill(skill)?.baseLevel ?? 1;
            const attackLvl = sdk.getSkill('attack')?.baseLevel ?? 1;
            // "Below the others" is the simple proxy for "this is still the multiplier".
            const target = want > 0 ? want : attackLvl;
            if (lvl < target) return skill;
        }
        return PUMP[PUMP.length - 1] ?? 'defence';
    };
    let activeStyle = STYLE ?? STYLE_FOR[await styleForPhase()] ?? 1;
    await sdk.sendSetCombatStyle(activeStyle).catch(() => {});
    console.log(`[combat] style ${activeStyle} (${Object.entries(STYLE_FOR).find(([, v]) => v === activeStyle)?.[0]})`);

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

        await phaseAlign(sdk, process.env.BOT_USERNAME ?? 'bot');
        await jitter(sdk);
        await stayAlive(bot, sdk, msg => console.log(`[combat] ${msg}`));

        const now = combatXp(sdk);
        if (now > xp0) lastProgressTick = st.tick ?? lastProgressTick;
        if ((st.tick ?? 0) - lastProgressTick > Number(process.env.STALL_TICKS ?? 200)) {
            throw new Error(`stalled: no combat xp in ${(st.tick ?? 0) - lastProgressTick} ticks`);
        }

        // Re-pick the style when the pumping phase has been satisfied.
        if (STYLE === null && attempts > 0 && attempts % 25 === 0) {
            const next = STYLE_FOR[(await styleForPhase()) as string] ?? 1;
            if (next !== activeStyle) {
                activeStyle = next;
                await sdk.sendSetCombatStyle(activeStyle).catch(() => {});
            }
        }

        // Reachability first: Lumbridge's ducks sit behind a fence, so a nearest-first pick spends
        // the session dispatching at a target the client refuses to path to ("stops 3 tiles short at
        // ... locked door or separate room"), which reads as broken combat and trains nothing
        // (w21/w22, 2026-12-01). `reachable` is the client's own approach check.
        const candidates = (st.nearbyNpcs ?? []).filter((n: any) => TARGETS.test(n.name));
        const target =
            candidates.filter((n: any) => n.reachable !== false).sort((a: any, b: any) => a.distance - b.distance)[0] ??
            candidates.sort((a: any, b: any) => a.distance - b.distance)[0];
        if (!target) {
            // Nothing to hit: shuffle within the hunting ground rather than standing still.
            await bot.walkTo(HUNT.x, HUNT.z, 8, { timeout: 20_000 }).catch(() => {});
            await sdk.waitForTicks(2).catch(() => {});
            continue;
        }

        attempts++;
        // Fast retarget: at ≤2 tiles, interact directly instead of going through the
        // porcelain action, which pays pathfinding overhead on every engagement
        // (runebench finding). Falls back to bot.attack when out of range.
        const attackOpt = (target.optionsWithIndex ?? []).find((o: any) => /^attack$/i.test(o.text));
        const res =
            target.distance <= 2 && attackOpt
                ? await sdk.sendInteractNpc(target.index, attackOpt.opIndex).catch((e: Error) => ({ success: false, message: e.message }))
                : await bot.attack(target).catch((e: Error) => ({ success: false, message: e.message }));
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
