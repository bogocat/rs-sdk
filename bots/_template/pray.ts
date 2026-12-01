// Prayer: charge at an altar, then keep Protect from Melee up where it matters.
//
//   MODE=charge bash scripts/batch.sh <bot> pray.ts     # walk to the nearest altar, fill points
//   MODE=on     bash scripts/batch.sh <bot> pray.ts     # activate Protect from Melee
//   MODE=both   bash scripts/batch.sh <bot> pray.ts     # fill, then activate (default)
//
// Why this exists, measured 2026-12-01: `npc_combat_melee.rs2:44-46` sets **incoming melee damage to
// zero** when `%prayer14` (Protect from Melee) is active, so a whole room of fire giants is free to
// cross. It needs Prayer 43, and The Restless Ghost — a quest the fleet already runs — awards
// 28,125 Prayer xp, which is level 47. Nothing about it is expensive except knowing it exists.
//
// The economics, measured on `w06` with `prayerprobe.ts`: one point drains every ~0.83 s of
// wall-clock with no prayer bonus, so 47 points is ~39 s of immunity — comfortably longer than any
// crossing here. Points only drain while a prayer is *active*, so the order that matters is
// "charge at the altar, walk to the dungeon with nothing on, switch on at the door".
//
// Altars are `Altar` locs with a `Pray-at` op (`altar.rs2`: `@pray_at_altar(stat_base(prayer))`).

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { chargePrayer } from './quest-lib';

const MODE = (process.env.MODE ?? 'both').toLowerCase();
const PRAYER = (process.env.PRAYER ?? 'protect_from_melee') as any;

await runScript(async ({ bot, sdk }) => {
    if (!sdk.getState()?.inGame) throw new Error('not in game');
    const level = () => sdk.getSkill('Prayer')?.baseLevel ?? 1;
    const points = () => sdk.getPrayerState()?.prayerPoints ?? 0;
    const active = () => (sdk.getPrayerState()?.activePrayers ?? []).findIndex(Boolean);
    const pos = () => {
        const p = sdk.getState()?.player;
        return { x: p?.worldX ?? 0, z: p?.worldZ ?? 0, level: p?.level ?? 0 };
    };

    console.log('[pray] start ' + JSON.stringify({ mode: MODE, base: level(), points: points(), pos: pos() }));

    if (MODE === 'charge' || MODE === 'both') {
        if (points() >= level()) {
            console.log('[pray] already full (' + points() + '/' + level() + ')');
        } else {
            const res = await chargePrayer(bot, sdk);
            console.log('[pray] charged: ' + JSON.stringify(res));
        }
    }

    if (MODE === 'on' || MODE === 'both') {
        if (active() === 14) {
            console.log('[pray] protect-from-melee already active (' + points() + ' points)');
        } else {
            const res = await bot.activatePrayer(PRAYER);
            await sdk.waitForTicks(2).catch(() => null);
            console.log('[pray] activate ' + JSON.stringify(res));
            if (!res.success) throw new Error(`could not activate ${PRAYER}: ${res.message}`);
        }
        const left = points();
        const seconds = Math.round(left * 0.83);
        console.log(`[pray] RESULT active=${active() === 14} points=${left}/${level()} ~${seconds}s of protection (0.83 s/point measured)`);
        if (active() !== 14) throw new Error('prayer did not stay active');
        return;
    }

    console.log(`[pray] RESULT points=${points()}/${level()} active=${active() === 14}`);
});
