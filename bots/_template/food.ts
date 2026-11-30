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
// Net-fishable spots are `_saltfish` (shrimp/sardine); Lumbridge's river spot is
// `0_50_50_freshfish` (lure/bait for trout), which silently refuses a net. The config
// names encode the region as 0_<x/64>_<z/64>, so net spots near Lumbridge live at
// 0_48_50 ~ (3072,3200). Candidates are tried in order and the game's own message says
// whether the spot is wrong ("nothing suitable for catching with a net here") or the
// equipment/level is ("You need at least 20 Fishing to lure these fish").
// (3085,3230) is the *net* spot the HANDOFF records (Lumbridge's river spot is `_freshfish`,
// lure/bait, which silently refuses a net). It was missing from this list, so the chain fished
// at lure spots and reported "Server discarded the interaction" for every attempt.
const SPOT_CANDIDATES = (process.env.FISH_SPOTS ?? '3085,3230;3072,3200;3080,3190;3072,3210;3239,3242')
    .split(';')
    .map(pair => {
        const [x, z] = pair.split(',').map(Number);
        return { x: x!, z: z! };
    });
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

    // Keep one log for the campfire BEFORE travelling: the fishing spot at the river has
    // no reachable trees, and a fire is the fallback cooking surface when the kitchen range
    // is not reachable.
    const hasLog = () => (sdk.getState()?.inventory ?? []).some((i: any) => /^logs$/i.test(i.name));
    for (let tries = 0; tries < 3 && !hasLog(); tries++) {
        const tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
        if (!tree) break;
        await bot.chopTree(tree).catch(() => {});
    }
    if (hasLog()) console.log('[food] carrying a log for the campfire');

    // --- fish -------------------------------------------------------------------------
    let atSpot = false;
    for (const spot of SPOT_CANDIDATES) {
        const st = sdk.getState();
        if (st?.player?.lifeId !== lifeId0) throw new Error('died while travelling to a fishing spot');
        const move = await bot.walkTo(spot.x, spot.z, 6, { timeout: 60_000 }).catch(() => ({ success: false, message: 'walk failed' }));
        if (!move.success) {
            console.log(`[food] spot (${spot.x},${spot.z}) unreachable: ${move.message}`);
            continue;
        }
        if ((sdk.getState()?.nearbyNpcs ?? []).some((n: any) => /fishing spot/i.test(n.name))) {
            console.log(`[food] at fishing spot area (${spot.x},${spot.z})`);
            atSpot = true;
            break;
        }
        console.log(`[food] no fishing spot visible at (${spot.x},${spot.z})`);
    }
    if (!atSpot) throw new Error('no fishing spot reachable at any candidate location');

    for (let pass = 0; pass < Number(process.env.FISH_ATTEMPTS ?? 20) && raws(sdk) < RAWS_PER_PASS && cooked(sdk) < FOOD_TARGET; pass++) {
        const st = sdk.getState();
        if (st?.player?.lifeId !== lifeId0) throw new Error('died while fishing');
        const spot = (st?.nearbyNpcs ?? []).find((n: any) => /fishing spot/i.test(n.name));
        if (!spot) {
            const here = SPOT_CANDIDATES.find(c => c) ?? { x: 3072, z: 3200 };
            const move = await bot.walkTo(here.x, here.z, 8, { timeout: 30_000 }).catch(() => null);
            if (!move?.success) throw new Error('no fishing spot within reach');
            continue;
        }
        summary.attempts++;
        const before = raws(sdk);
        // A level-up or a shop dialog blocks the interaction.
        await bot.dismissBlockingUI().catch(() => {});
        // Plain NPC option "Fish" (opnpc1): the content scripts register the catch on
        // `[opnpc1,_saltfish]` / `[opnpc1,_freshfish]`. Item-on-npc (opnpcu) only works on
        // the *right* spot type and answers with a message box otherwise - which is why the
        // first version dispatched happily and caught nothing.
        const opIndex = (spot.optionsWithIndex ?? []).find((o: any) => /^fish$/i.test(o.text))?.opIndex ?? 1;
        const res = await bot.interactNpc(spot, opIndex).catch((e: Error) => ({ success: false, message: e.message }));
        if (!res.success) {
            // A fishing action lasts several ticks: firing another interact into it is discarded
            // by the server, which then looks exactly like a broken spot. Back off properly.
            console.log(`[food] fish attempt failed: ${res.message} (spot: ${spot.name}@${spot.x},${spot.z} options=${(spot.optionsWithIndex ?? []).map((o: any) => o.text).join('/')})`);
            await sdk.waitForTicks(10).catch(() => {});
            continue;
        }
        // A catch arrives a few ticks later; wait for the inventory, not for a message.
        await sdk.waitForCondition((s: any) => {
            const n = (s?.inventory ?? []).filter((i: any) => /^raw /i.test(i.name)).reduce((a: number, i: any) => a + i.count, 0);
            return n > before;
        }, 20_000).catch(() => {});
        summary.fished = raws(sdk);
        if (summary.fished === before) {
            // Say what the server said instead of failing silently: wrong spot type, missing
            // equipment and insufficient level all answer with a game message.
            const msgs = (sdk.getState()?.gameMessages ?? []).slice(-3).map((m: any) => m.text).join(' | ');
            console.log(`[food] no catch (attempt ${summary.attempts}): ${msgs}`);
        } else {
            console.log(`[food] raws ${summary.fished}/${RAWS_PER_PASS}`);
        }
    }

    if (raws(sdk) === 0 && cooked(sdk) < FOOD_TARGET) throw new Error('fished nothing - no cooking possible');

    // --- cook -------------------------------------------------------------------------
    if (raws(sdk) > 0) {
        const toKitchen = await bot.walkTo(KITCHEN.x, KITCHEN.z, 4, { timeout: 60_000 });
        if (!toKitchen.success) throw new Error(`cannot reach the kitchen range: ${toKitchen.message}`);

        // `Cooking range [cooksquestrange#114]` at (3212,3215) is a range too — matching only
        // /^range$/ missed it and sent every pass down the campfire path, which needs a
        // tinderbox. A second plain range stands at (3230,3196), 8 tiles east of the castle.
        const RANGE_LOC = /^(cooking )?range$/i;
        let range = sdk.findNearbyLoc(RANGE_LOC, { reachable: true });
        if (!range) {
            await bot.walkTo(KITCHEN.x, KITCHEN.z, 1, { timeout: 30_000 }).catch(() => {});
            range = sdk.findNearbyLoc(RANGE_LOC, { reachable: true });
        }
        if (!range) {
            await bot.walkTo(3231, 3197, 2, { timeout: 60_000 }).catch(() => {});
            range = sdk.findNearbyLoc(RANGE_LOC, { reachable: true });
        }
        // Fall back to our own campfire: the `[oplocu,_cooking_fire]` handler cooks fish on
        // a fire exactly like a range, and a fire needs only a log plus the tinderbox every
        // account already carries. The Lumbridge kitchen range turned out to be unreachable
        // from the courtyard, which stranded every caught shrimp.
        if (!range) {
            let log = (sdk.getState()?.inventory ?? []).find((i: any) => /^logs$/i.test(i.name));
            if (!log) {
                // Chop one for the fire: the account carries an axe, and a single log is
                // enough to cook a full inventory of shrimp.
                const tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
                if (tree) {
                    await bot.chopTree(tree).catch(() => {});
                    log = (sdk.getState()?.inventory ?? []).find((i: any) => /^logs$/i.test(i.name));
                }
            }
            if (!log) throw new Error('no reachable range and no logs to light a fire');
            const lit = await bot.burnLogs(log.name).catch((e: Error) => ({ success: false, message: e.message }));
            if (!lit.success) throw new Error(`could not light a fire: ${lit.message}`);
            await sdk.waitForTicks(2).catch(() => {});
            range = sdk.findNearbyLoc(/^fire$/i);
            if (!range) throw new Error('lit a fire but cannot see it');
            console.log('[food] cooking on a campfire');
        }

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
