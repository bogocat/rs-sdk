// Instrument, not a bot: stand inside an aggressive NPC's sight radius and let it hit us.
//
//   RS_DANGER_LOG=1 NPC='/dark wizard/i' TICKS=20 bash scripts/batch.sh <bot> danger_probe.ts
//   RS_DANGER_LOG=1 STAND_X=3109 STAND_Z=3240 TICKS=25 bash scripts/batch.sh <bot> danger_probe.ts
//
// Why this exists (docs/DIRECTIVE.md: "instrument before you program"): the danger field at T2 is
// built from *observed* unprovoked attacks (`scripts/lib/danger-observed.ts`), and the packet path it
// reads — `combatEvents` + `nearbyNpcs` — cannot be verified from a unit test alone. A synthetic
// state proves the logic; this proves the client publishes what the logic expects.
//
// Lessons already paid for here (2026-12-12), both of them "the null result proved nothing":
//
//   - **Target from the live state, not the spawn index.** The first version used a hardcoded tile
//     from `hostilesNear()`, stood 3 tiles from a Dark wizard spawn for 12 ticks and took no damage.
//     `NPC=` follows whatever the client can actually see, which is also the only form a portable
//     program can use.
//   - **A level-5 Highwayman will not attack a level-19 player.** The engine skips players above
//     `vislevel * 2` outside the wilderness, so "it is aggressive" is not enough — the NPC has to be
//     able to see us as a target. The probe now prints nearby NPCs before it waits, so the reason for
//     a quiet run is visible in the log instead of inferred.
//
// The bot does not attack: hitting first makes the hit a retaliation, which the recorder
// deliberately ignores. It also does not end in a state it cannot leave — it walks back to where it
// started and bails once HP drops below `HP_FLOOR` percent.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

const NPC = process.env.NPC ? new RegExp(process.env.NPC, 'i') : null;
const X = Number(process.env.STAND_X ?? 0);
const Z = Number(process.env.STAND_Z ?? 0);
const TICKS = Number(process.env.TICKS ?? 20);
const HP_FLOOR = Number(process.env.HP_FLOOR ?? 65);
/** How close we want to be to the live NPC (Chebyshev tiles). Aggressive mobs need 1-3. */
const RANGE = Number(process.env.RANGE ?? 2);

type Npc = { name: string; index: number; x: number; z: number; distance: number; combatLevel: number; hp: number | null };

await runScript(async ({ bot, sdk }) => {
    if (!sdk.getState()?.inGame) throw new Error('not in game');
    if (!NPC && (!X || !Z)) throw new Error('set NPC=/pattern/i, or STAND_X and STAND_Z');

    const at = () => {
        const p = sdk.getState()?.player;
        return { x: p?.worldX ?? 0, z: p?.worldZ ?? 0, hp: p?.hp ?? 0, maxHp: p?.maxHp ?? 10, life: p?.lifeId };
    };
    const npcs = (): Npc[] => ((sdk.getState()?.nearbyNpcs ?? []) as any[]).filter(n => !NPC || NPC.test(n.name));
    const show = (where: string) => {
        const list = (sdk.getState()?.nearbyNpcs ?? []) as any[];
        console.log(`[dprobe] ${where}: ${list.length} NPC(s) in view — ` +
            list.slice(0, 10).map(n => `${n.name} lvl${n.combatLevel}@${n.distance}t${n.targetIndex >= 0 ? ' [target]' : ''}`).join(', '));
    };

    const home = at();
    console.log(`[dprobe] start (${home.x},${home.z}) hp ${home.hp}/${home.maxHp} life ${home.life}; ` +
        `target=${NPC ? NPC.toString() : `(${X},${Z})`} within ${RANGE} tile(s), ${TICKS} ticks`);

    if (NPC) {
        let target = npcs().sort((a, b) => a.distance - b.distance)[0];
        if (!target) {
            // No NPC of that name in view: walk to the anchor (or stay) and look again, once.
            if (X && Z) await bot.walkTo(X, Z, 2, { timeout: 120_000 }).catch(() => null);
            await sdk.waitForTicks(2).catch(() => {});
            show('after looking around');
            target = npcs().sort((a, b) => a.distance - b.distance)[0];
        }
        if (!target) throw new Error(`no NPC matching ${NPC} in view — pick a pattern the client can actually see (the index says where a spawn is, not where it is now)`);
        console.log(`[dprobe] nearest ${target.name} lvl${target.combatLevel} at (${target.x},${target.z}), ${target.distance}t`);
        const walk = await bot.walkTo(target.x, target.z, RANGE, { timeout: 180_000 });
        if (!walk.success) throw new Error(`cannot reach ${target.name} at (${target.x},${target.z}): ${walk.message}`);
    } else {
        const walk = await bot.walkTo(X, Z, 1, { timeout: 180_000 });
        if (!walk.success) throw new Error(`cannot reach (${X},${Z}): ${walk.message}`);
    }

    show('standing');
    const hpBefore = at().hp;
    const why: string[] = [];
    for (let i = 0; i < TICKS; i++) {
        await sdk.waitForTicks(1);
        const now = at();
        if (now.life !== home.life) {
            why.push(`died at tick ${i} — the spawn is stronger than the account`);
            console.log('[dprobe] ' + why.at(-1));
            break;
        }
        if (now.hp < (now.maxHp * HP_FLOOR) / 100) {
            why.push(`hp ${now.hp}/${now.maxHp} below ${HP_FLOOR}% at tick ${i}`);
            console.log('[dprobe] ' + why.at(-1) + '; leaving');
            break;
        }
        // Follow the target if it wandered: the whole point is to be inside its radius.
        if (NPC && i % 4 === 3) {
            const t = npcs().sort((a, b) => a.distance - b.distance)[0];
            if (t && t.distance > RANGE + 1) await bot.walkTo(t.x, t.z, RANGE, { timeout: 20_000 }).catch(() => null);
        }
        if (i % 5 === 4) console.log(`[dprobe] t+${i + 1} hp ${now.hp}/${now.maxHp}`);
    }

    const lost = hpBefore - at().hp;
    console.log(`[dprobe] hp ${hpBefore} -> ${at().hp} (lost ${lost}) in <=${TICKS} ticks standing still` +
        (why.length ? `; exit: ${why.join('; ')}` : '; no exit condition tripped'));

    // Leave the way we came: an instrument that ends a session in a spawn is a trap, not a tool.
    const back = await bot.walkTo(home.x, home.z, 3, { timeout: 180_000 }).catch(() => null);
    console.log(`[dprobe] returned home: ${!!back?.success} (${at().x},${at().z})`);
    const logout = await sdk.sendClickComponent(2458);
    console.log('[dprobe] logout: ' + JSON.stringify(logout));
    return { hpLost: lost, ticks: TICKS };
}, { timeout: 600_000 });
