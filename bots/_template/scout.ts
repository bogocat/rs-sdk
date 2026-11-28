declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

// Spot scout: walk to candidate training tiles and report what is there.
//
//   bash scripts/batch.sh <bot> scout.ts
//
// Training spots are not interchangeable: the trees at (3191-3205, 3222-3240) sit next to
// two giant spiders, which is why a healthy bot arrives at 3/10 HP and the HP guard aborts
// the session. This program records, per candidate, the reachable tree count and the NPCs
// nearby (name + distance), so `plan.json` can point at a spot with trees and no monsters
// instead of a spot that happened to work once.
//
// Candidates come from `SPOTS` below; add to it as new areas are tried. Output is one JSON
// line per spot, plus a verdict line naming the best candidate.

const SPOTS = (process.env.SCOUT_SPOTS ?? '3195,3222;3195,3245;3180,3235;3220,3230;3235,3250;3160,3245')
    .split(';')
    .map(pair => {
        const [x, z] = pair.split(',').map(Number);
        return { x: x!, z: z! };
    });

type SpotReport = {
    spot: [number, number];
    reached: boolean;
    trees: number;
    aggressive: string[];
    npcs: string[];
    ground?: string[];
    locs?: string[];
    hp: string | null;
    message?: string;
};

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;
    const reports: SpotReport[] = [];

    for (const spot of SPOTS) {
        const st0 = sdk.getState();
        if (st0?.player?.lifeId !== lifeId0) throw new Error('died while scouting');

        const walk = await bot.walkTo(spot.x, spot.z, 4, { timeout: 45_000 }).catch((e: Error) => ({ success: false, message: e.message }));
        if (!walk.success) {
            reports.push({ spot: [spot.x, spot.z], reached: false, trees: 0, aggressive: [], npcs: [], hp: null, message: walk.message });
            console.log('[scout] ' + JSON.stringify(reports.at(-1)));
            continue;
        }

        // Let the client publish a fresh scan for this tile before reading it.
        await sdk.waitForTicks(3).catch(() => {});
        const st = sdk.getState();
        // Include the npc id: fishing spots are config-keyed (e.g. `_saltfish` vs
        // `_freshfish`) and only some accept a net, so the id is the fact that settles
        // "which spot is this".
        const npcs = (st?.nearbyNpcs ?? []).map((n: any) => `${n.name}#${n.id}@${n.distance}`);
        const aggressive = (st?.nearbyNpcs ?? [])
            .filter((n: any) => /spider|goblin|wizard|imp|scorpion|skeleton|zombie|thief|dark/i.test(n.name))
            .map((n: any) => `${n.name}@${n.distance}`);
        const trees = (st?.nearbyLocs ?? []).filter((l: any) => /^tree$/i.test(l.name)).length;

        const ground = (st?.groundItems ?? []).map((g: any) => `${g.name}x${g.count}@${g.distance}`);
        const locs = (st?.nearbyLocs ?? []).map((l: any) => `${l.name}@${l.distance}`);
        const report: SpotReport = {
            spot: [spot.x, spot.z],
            reached: true,
            trees,
            aggressive,
            npcs: npcs.slice(0, 10),
            ground: ground.slice(0, 6),
            locs: locs.slice(0, 12),
            hp: st?.player ? `${st.player.hp}/${st.player.maxHp}` : null,
        };
        reports.push(report);
        console.log('[scout] ' + JSON.stringify(report));
    }

    // Best = reachable, has trees, no aggressive NPC within 8 tiles.
    const scored = reports
        .filter(r => r.reached && r.trees > 0)
        .map(r => ({ r, hostile: r.aggressive.filter(a => Number(a.split('@')[1]) <= 8).length }))
        .sort((a, b) => a.hostile - b.hostile || b.r.trees - a.r.trees);
    const best = scored[0];
    console.log('[scout] best ' + JSON.stringify(best ? { spot: best.r.spot, trees: best.r.trees, hostileNear: best.hostile } : null));

    await sdk.sendClickComponent(2458);
    if (!best) throw new Error('no reachable spot with trees');
    return { reports, best };
}, { timeout: 600_000 });
