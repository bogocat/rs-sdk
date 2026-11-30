// Regen: wait for hitpoints to come back, and measure the rate while doing it.
//
//   TARGET_HP_FRAC=1 MAX_WAIT_S=600 bash scripts/batch.sh <bot> regen.ts
//
// Why this is a program and not "just log out and come back": hitpoints regenerate on a server
// timer (`content/scripts/player/scripts/stat.rs2` `[timer,health_regen]` → `stat_heal(hitpoints,1,0)`,
// armed at `settimer(health_regen, 100)` on login), so it only runs while the account is **logged
// in**. Logging out preserves the wound and the position — the two things a wounded bot needs to
// change.
//
// The local world ticks at 100 ms (`NODE_TICKRATE`, 6x the 600 ms original), so 100 ticks is
// ~10 s and 1 HP per 10 s: a 49-HP account at 12 HP is ~6 minutes from full. Standing still is
// genuinely the cheapest way to fix a bad fight — the fleet has no food supply yet, and the two
// alternatives (walk through hostile country at 4 HP, or keep fighting) both lose accounts.
//
// Pick the spot deliberately: this does not move the bot. `TARGET_HP_FRAC` defaults to 1.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

const TARGET = Number(process.env.TARGET_HP_FRAC ?? 1);
const MAX_WAIT_S = Number(process.env.MAX_WAIT_S ?? 900);
const POLL_TICKS = Number(process.env.REGEN_POLL_TICKS ?? 100);

await runScript(async ({ sdk }) => {
    const s = sdk.getState();
    if (!s?.inGame) throw new Error('not in game');
    const hp = () => sdk.getState()?.player?.hp ?? 0;
    const maxHp = () => sdk.getState()?.player?.maxHp || 10;

    const startHp = hp();
    const startMax = maxHp();
    const startedAt = Date.now();
    console.log(`[regen] start ${startHp}/${startMax} target ${(TARGET * 100).toFixed(0)}% pos ${JSON.stringify({ x: s.player?.worldX, z: s.player?.worldZ })}`);

    const hostiles = (sdk.getState()?.nearbyNpcs ?? []).filter((n: any) => /spider|goblin|zombie|skeleton|giant|hobgoblin|scorpion|wizard|thief/i.test(n.name));
    if (hostiles.length) {
        console.log('[regen] WARNING hostiles nearby: ' + JSON.stringify(hostiles.slice(0, 5).map((n: any) => `${n.name}@${n.x},${n.z}`)));
    }

    let last = startHp;
    let lastAt = Date.now();
    while (Date.now() - startedAt < MAX_WAIT_S * 1000) {
        if (hp() >= Math.floor(maxHp() * TARGET)) break;
        await sdk.waitForTicks(POLL_TICKS).catch(() => null);
        const now = hp();
        if (now !== last) {
            const perHp = (Date.now() - lastAt) / Math.max(1, now - last);
            console.log(`[regen] ${now}/${maxHp()} (${(perHp / 1000).toFixed(1)} s per HP, ${((Date.now() - startedAt) / 1000).toFixed(0)} s elapsed)`);
            last = now;
            lastAt = Date.now();
        }
    }

    const endHp = hp();
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0);
    console.log(`[regen] RESULT ${startHp} -> ${endHp}/${maxHp()} in ${elapsed}s (${endHp >= Math.floor(maxHp() * TARGET) ? 'at target' : 'TIMED OUT'})`);
    if (endHp < Math.floor(maxHp() * TARGET)) throw new Error(`regenerated only to ${endHp}/${maxHp()} in ${elapsed}s`);
});
