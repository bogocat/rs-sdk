declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

// Food: the survival prerequisite. Without it a 10-HP account cannot work through a long
// session in Lumbridge - a giant spider takes it from 10 to 2 HP in one fight, and a death
// costs the axe (measured repeatedly on 2026-11-28).
//
//   bash scripts/batch.sh <bot> food.ts
//
// Chain: net-fish raw shrimps at a fishing spot, cook them on the Lumbridge range, verify
// edible food in the inventory. Fishing, not shopping: the tutorial kit already contains a
// small fishing net, the spots are two tiles from the Lumbridge bridge, and it costs
// playtime instead of gold the account does not have.
//
// Cooking burns food at low levels - the loop stops when it has `FOOD_TARGET` cooked items,
// not when it runs out of raws, so a bad burn rate just costs more attempts.

const FOOD_TARGET = Number(process.env.FOOD_TARGET ?? 6);
const RAWS_PER_PASS = Number(process.env.RAWS_PER_PASS ?? 6);
const RIVER = { x: 3239, z: 3242 };
const KITCHEN = { x: 3210, z: 3216 };

const cooked = (sdk: any) =>
    (sdk.getState()?.inventory ?? [])
        .filter((i: any) => /^(shrimps|bread|meat|trout|salmon|tuna|cake)$/i.test(i.name))
        .reduce((n: number, i: any) => n + i.count, 0);
const raws = (sdk: any) =>
    (sdk.getState()?.inventory ?? [])
        .filter((i: any) => /^raw /i.test(i.name))
        .reduce((n: number, i: any) => n + i.count, 0);

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;
    const summary = { cookedAtStart: cooked(sdk), fished: 0, cooked: 0, attempts: 0, note: '' };

    if (summary.cookedAtStart >= FOOD_TARGET) {
        summary.note = 'already stocked';
        console.log('[food] ' + JSON.stringify(summary));
        await sdk.sendClickComponent(2458);
        return summary;
    }

    const net = (sdk.getState()?.inventory ?? []).find((i: any) => /fishing net/i.test(i.name));
    if (!net) throw new Error('no small fishing net (buy one at the general store)');

    // Free inventory space before fishing: a full pack silently refuses every catch, which
    // looked exactly like "the net does not work" on the first run (24/28 slots, 0 fish).
    const JUNK = /^(bronze (dagger|sword|pickaxe)|wooden shield|shortbow|bronze arrow|air rune|mind rune|water rune|earth rune|body rune|bucket|pot)$/i;
    for (let pass = 0; pass < 10 && (sdk.getState()?.inventory?.length ?? 0) > 18; pass++) {
        const junk = (sdk.getState()?.inventory ?? []).find((i: any) => JUNK.test(i.name));
        if (!junk) break;
        await bot.dropItem(junk.name, 'all').catch(() => {});
        console.log(`[food] dropped ${junk.name}`);
    }

    // --- fish -------------------------------------------------------------------------
    const walk = await bot.walkTo(RIVER.x, RIVER.z, 6, { timeout: 60_000 });
    if (!walk.success) throw new Error(`cannot reach the river (${RIVER.x},${RIVER.z}): ${walk.message}`);

    for (let pass = 0; pass < 6 && raws(sdk) < RAWS_PER_PASS && cooked(sdk) < FOOD_TARGET; pass++) {
        const st = sdk.getState();
        if (st?.player?.lifeId !== lifeId0) throw new Error('died while fishing');
        const spot = (st?.nearbyNpcs ?? []).find((n: any) => /fishing spot/i.test(n.name));
        if (!spot) {
            const move = await bot.walkTo(RIVER.x, RIVER.z, 8, { timeout: 30_000 }).catch(() => null);
            if (!move?.success) throw new Error('no fishing spot within reach');
            continue;
        }
        summary.attempts++;
        const before = raws(sdk);
        // A level-up or a shop dialog blocks item-on-npc use.
        await bot.dismissBlockingUI().catch(() => {});
        const res = await bot.useItemOnNpc(net.name, spot).catch((e: Error) => ({ success: false, message: e.message }));
        if (!res.success) {
            console.log(`[food] fish attempt failed: ${res.message}`);
            await sdk.waitForTicks(3).catch(() => {});
            continue;
        }
        // A catch arrives a few ticks later; wait for the inventory, not for a message.
        await sdk.waitForCondition((s: any) => {
            const n = (s?.inventory ?? []).filter((i: any) => /^raw /i.test(i.name)).reduce((a: number, i: any) => a + i.count, 0);
            return n > before;
        }, 15_000).catch(() => {});
        summary.fished = raws(sdk);
        console.log(`[food] raws ${summary.fished}/${RAWS_PER_PASS}`);
    }

    if (raws(sdk) === 0 && cooked(sdk) < FOOD_TARGET) throw new Error('fished nothing - no cooking possible');

    // --- cook -------------------------------------------------------------------------
    if (raws(sdk) > 0) {
        const toKitchen = await bot.walkTo(KITCHEN.x, KITCHEN.z, 4, { timeout: 60_000 });
        if (!toKitchen.success) throw new Error(`cannot reach the kitchen range: ${toKitchen.message}`);

        let range = sdk.findNearbyLoc(/^range$/i, { reachable: true });
        if (!range) {
            await bot.walkTo(KITCHEN.x, KITCHEN.z, 1, { timeout: 30_000 }).catch(() => {});
            range = sdk.findNearbyLoc(/^range$/i, { reachable: true });
        }
        if (!range) throw new Error(`no reachable range near (${KITCHEN.x},${KITCHEN.z})`);

        for (let pass = 0; pass < RAWS_PER_PASS && raws(sdk) > 0; pass++) {
            const raw = (sdk.getState()?.inventory ?? []).find((i: any) => /^raw /i.test(i.name));
            if (!raw) break;
            const before = cooked(sdk);
            const res = await bot.useItemOnLoc(raw.name, range).catch((e: Error) => ({ success: false, message: e.message }));
            if (!res.success) {
                console.log(`[food] cook attempt failed: ${res.message}`);
                break;
            }
            await sdk.waitForCondition((s: any) => (s?.inventory ?? []).filter((i: any) => /^raw /i.test(i.name)).length < 1 || false, 8_000).catch(() => {});
            summary.cooked = cooked(sdk);
            if (summary.cooked > before) console.log(`[food] cooked ${summary.cooked}/${FOOD_TARGET}`);
        }
    }

    summary.cooked = cooked(sdk);
    console.log('[food] ' + JSON.stringify(summary));
    const logout = await sdk.sendClickComponent(2458);
    console.log('[food] logout: ' + JSON.stringify(logout));

    // Positive evidence: edible items in the inventory, over the count we started with.
    if (summary.cooked <= summary.cookedAtStart) throw new Error(`no edible food gained (${summary.cookedAtStart} -> ${summary.cooked})`);
    return summary;
}, { timeout: 420_000 });
