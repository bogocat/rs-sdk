// Prayer probe: does the prayer actually toggle, how many points are there, and how fast do they
// drain on this world?
//
//   PRAYER=protect_from_melee bash scripts/batch.sh <bot> prayerprobe.ts
//
// Why it exists: `npc_combat_melee.rs2:44-46` sets incoming melee damage to **0** when
// `%prayer14` (Protect from Melee) is active, so the whole fire-giant corridor is free to cross for
// an account with 43 Prayer — and `w06` has 47, because The Restless Ghost's reward is 28,125
// Prayer xp. Whether that is usable is a question about points and drain, not about mechanics:
// the drain is `prayer_drain_effect * 5` per 5 ticks against a resistance of 60 (+2 per prayer
// bonus), i.e. 1 point per 5 ticks with no prayer gear.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

const PRAYER = (process.env.PRAYER ?? 'protect_from_melee') as any;
const SAMPLE_TICKS = Number(process.env.SAMPLE_TICKS ?? 400);

await runScript(async ({ bot, sdk }) => {
    if (!sdk.getState()?.inGame) throw new Error('not in game');
    const before = sdk.getPrayerState();
    const skill = sdk.getSkill('Prayer');
    console.log('[prayer] skill ' + JSON.stringify(skill) + ' state ' + JSON.stringify({
        points: before?.prayerPoints, active: (before?.activePrayers ?? []).map((v, i) => v ? i : null).filter(v => v !== null),
    }));

    const on = await bot.activatePrayer(PRAYER);
    console.log('[prayer] activate ' + JSON.stringify(on));
    await sdk.waitForTicks(3).catch(() => null);
    const after = sdk.getPrayerState();
    console.log('[prayer] after activate ' + JSON.stringify({
        points: after?.prayerPoints,
        active: (after?.activePrayers ?? []).map((v, i) => v ? i : null).filter(v => v !== null),
    }));

    const startPoints = after?.prayerPoints ?? 0;
    const startedAt = Date.now();
    const samples: string[] = [];
    let last = startPoints;
    for (let t = 0; t < SAMPLE_TICKS; t += 50) {
        await sdk.waitForTicks(50).catch(() => null);
        const now = sdk.getPrayerState()?.prayerPoints ?? 0;
        if (now !== last) {
            samples.push(`${now}pt@${Math.round((Date.now() - startedAt) / 100) / 10}s`);
            last = now;
        }
        if (now <= 0) break;
    }
    const elapsedS = (Date.now() - startedAt) / 1000;
    const drained = startPoints - (sdk.getPrayerState()?.prayerPoints ?? 0);
    console.log('[prayer] drain ' + JSON.stringify({
        startPoints, drained, elapsedS: Math.round(elapsedS * 10) / 10,
        secPerPoint: drained > 0 ? Math.round((elapsedS / drained) * 100) / 100 : null,
        samples: samples.slice(0, 6),
    }));

    const off = await bot.activatePrayer(PRAYER).catch(() => null);
    console.log('[prayer] deactivate ' + JSON.stringify(off));
});
