// Does Protect from Melee actually stop melee damage? An A/B test on a live spawn.
//
//   bash scripts/batch.sh <bot> prayertest.ts       # bot needs Prayer 43+ (The Restless Ghost gives 47)
//
// `npc_combat_melee.rs2:44-46` reads `if ($check_protect_prayer = true & ~check_protect_prayer(^melee_style) = true) { $damage = 0; }`
// — but reading a branch is not the same as measuring it, and this repo has been burned by
// assertions from checks that could not falsify them. So: stand in a hostile NPC's sight radius,
// take hits for a fixed window with the prayer **off**, then the same window with it **on**, and
// compare the hitpoints lost. A null result here would mean the prayer is decorative; a clean one
// means the dungeon rooms are crossable for free.
//
// The bot does not attack: it just stands there and lets the NPC do the work, which is also the
// only way to separate "we died fighting" from "we died walking".

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { hostilesNear } from '../../scripts/lib/hostiles';
import { chargePrayer, walkRoute } from './quest-lib';

const WINDOW_TICKS = Number(process.env.WINDOW_TICKS ?? 60);
const PRAYER = (process.env.PRAYER ?? 'protect_from_melee') as any;

await runScript(async ({ bot, sdk }) => {
    if (!sdk.getState()?.inGame) throw new Error('not in game');
    const hp = () => sdk.getState()?.player?.hp ?? 0;
    const maxHp = () => sdk.getState()?.player?.maxHp ?? 10;
    const pos = () => {
        const p = sdk.getState()?.player;
        return { x: p?.worldX ?? 0, z: p?.worldZ ?? 0 };
    };
    const prayerActive = () => (sdk.getPrayerState()?.activePrayers ?? []).some(Boolean);

    const skill = sdk.getSkill('Prayer');
    console.log('[ptest] prayer level ' + JSON.stringify(skill) + ' points ' + (sdk.getPrayerState()?.prayerPoints ?? 0));
    if ((skill?.baseLevel ?? 0) < 43) throw new Error(`need Prayer 43 for Protect from Melee, have ${skill?.baseLevel}`);

    // Target from the LIVE state, not the spawn index: a spawn row says where a mob *belongs*, and
    // the first version of this test stood on an empty spawn tile and measured nothing (a null
    // result that proves nothing is exactly the failure mode this repo keeps re-learning).
    const hostiles = () =>
        ((sdk.getState()?.nearbyNpcs ?? []) as any[]).filter(
            n => Array.isArray(n.optionsWithIndex) && n.optionsWithIndex.some((o: any) => /^attack$/i.test(o.text)),
        );

    const window = async (label: string): Promise<{ label: string; lost: number; hits: number }> => {
        const startHp = hp();
        let hits = 0;
        let last = startHp;
        for (let t = 0; t < WINDOW_TICKS; t++) {
            await sdk.waitForTicks(1).catch(() => null);
            const now = hp();
            if (now < last) hits++;
            last = now;
            if (now <= 1) break;
        }
        const lost = startHp - hp();
        console.log(`[ptest] ${label}: ${startHp} -> ${hp()} (lost ${lost}, ${hits} damaging ticks) prayer=${prayerActive()}`);
        return { label, lost, hits };
    };

    // A: prayer off
    if (prayerActive()) {
        await bot.activatePrayer(PRAYER).catch(() => null);
        await sdk.waitForTicks(2).catch(() => null);
    }
    let off = { label: 'A prayer OFF', lost: 0, hits: 0 };
    let target: any = null;
    for (let attempt = 1; attempt <= 4 && off.lost === 0; attempt++) {
        const live = hostiles().sort((a: any, b: any) => (a.distance ?? 99) - (b.distance ?? 99));
        if (!live.length) {
            const here = pos();
            await walkRoute(bot, sdk, { x: here.x + 6, z: here.z + 6 }, { radius: 80 }).catch(() => null);
            await sdk.waitForTicks(10).catch(() => null);
            continue;
        }
        const mob = live[0]!;
        target = mob;
        await bot.walkTo(mob.x, mob.z, 1, { timeout: 30_000 }).catch(() => null);
        console.log(`[ptest] attempt ${attempt}: standing next to ${mob.name}@${mob.x},${mob.z} (${mob.distance}t) at ${JSON.stringify(pos())}`);
        off = await window(`A prayer OFF vs ${mob.name}`);
    }
    if (off.lost === 0) {
        console.log('[ptest] RESULT inconclusive: no NPC landed a hit in the window');
        return;
    }

    // B: prayer on. Points run out while a prayer is left on (drain is 1 point per ~0.83 s), so a
    // previous run that logged out mid-prayer leaves nothing to test with — refill first.
    if ((sdk.getPrayerState()?.prayerPoints ?? 0) < 10) await chargePrayer(bot, sdk);
    const on = await bot.activatePrayer(PRAYER).catch((e: Error) => ({ success: false, message: e.message }));
    console.log('[ptest] activate: ' + JSON.stringify(on));
    if (!(on as any).success) throw new Error(`could not activate ${PRAYER}: ${(on as any).message}`);
    const withPrayer = await window('B prayer ON');

    console.log('[ptest] RESULT ' + JSON.stringify({
        mob: target?.name ?? '?',
        offDamage: off.lost,
        onDamage: withPrayer.lost,
        mitigated: off.lost > 0 && withPrayer.lost === 0,
        verdict: withPrayer.lost === 0 && off.lost > 0
            ? 'Protect from Melee nullified the damage'
            : withPrayer.lost === 0 ? 'no damage either way (no hits landed — inconclusive)' : 'PRAYER DID NOT STOP THE DAMAGE',
    }));
    await bot.activatePrayer(PRAYER).catch(() => null);
    void maxHp;
});
