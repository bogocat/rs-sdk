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
    // A dialog left over from the previous session (a level-up, or a shop) blocks movement
    // entirely: every candidate spot then answers "unreachable: walk failed", which reads like a
    // pathing bug and is not one.
    await bot.dismissBlockingUI().catch(() => {});
    let atSpot = false;
    for (const spot of SPOT_CANDIDATES) {
        const st = sdk.getState();
        if (st?.player?.lifeId !== lifeId0) throw new Error('died while travelling to a fishing spot');
        await bot.dismissBlockingUI().catch(() => {});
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

        // Ranges, in order of preference. `Cooking range [cooksquestrange#114]` at (3212,3215) is
        // the castle kitchen and is **quest-locked behind Cook's Assistant**: a fresh account gets
        // a silent no-op there (`useItemOnLoc` returns success, nothing cooks, no message), which
        // is how two accounts ended a session holding eight raw shrimps and `cooked 0`. The plain
        // `Range [range#2728]` at (3230,3196) has no such gate, so it is tried FIRST; the kitchen
        // is kept as a second option (it is closer and works post-quest), and a lit fire is last.
        const RANGE_LOC = /^(cooking )?range$/i;
        const RANGE_SPOTS = [
            { x: 3231, z: 3197, label: 'plain range (3230,3196)' },
            { x: KITCHEN.x, z: KITCHEN.z, label: "castle kitchen range" },
        ];

        const cookPass = async (range: any): Promise<number> => {
            let progressed = 0;
            for (let pass = 0; pass < RAWS_PER_PASS && raws(sdk) > 0; pass++) {
                // A level-up dialog blocks every other action without a message: a fishing level
                // mid-session left `Raw shrimps x7` uncooked with eight "successful" dispatches.
                await bot.dismissBlockingUI().catch(() => {});
                const raw = (sdk.getState()?.inventory ?? []).find((i: any) => /^raw /i.test(i.name));
                if (!raw) break;
                const beforeRaw = raws(sdk);
                const beforeCooked = cooked(sdk);
                const res = await bot.useItemOnLoc(raw.name, range).catch((e: Error) => ({ success: false, message: e.message }));
                if (!res.success) {
                    console.log(`[food] cook attempt failed: ${res.message}`);
                    break;
                }
                // Cooking takes several ticks. Reading the inventory after a fixed 3 ticks said
                // "no progress" on fish that were still on the fire, which then fell through to
                // the next range and the campfire — one cooked shrimp out of nine (w19, 2026-11-30).
                for (let t = 0; t < 15; t++) {
                    await sdk.waitForTicks(1).catch(() => {});
                    if (raws(sdk) < beforeRaw) break;
                }
                summary.cooked = cooked(sdk);
                if (summary.cooked > beforeCooked) {
                    progressed++;
                    console.log(`[food] cooked ${summary.cooked}/${FOOD_TARGET}`);
                } else if (raws(sdk) < beforeRaw) {
                    // Burned: the raw is gone, which is still a live range.
                    progressed++;
                    console.log('[food] burned one (range works, Cooking is low)');
                } else {
                    console.log('[food] range produced nothing; trying the next one');
                    break;
                }
            }
            return progressed;
        };

        let cookedSomething = false;
        for (const spot of RANGE_SPOTS) {
            if (raws(sdk) === 0) break;
            await bot.walkTo(spot.x, spot.z, 2, { timeout: 60_000 }).catch(() => {});
            const range = sdk.findNearbyLoc(RANGE_LOC, { reachable: true });
            if (!range) {
                console.log(`[food] no range in view at ${spot.label}`);
                continue;
            }
            console.log(`[food] cooking at ${spot.label}`);
            if (await cookPass(range) > 0) cookedSomething = true;
        }

        // Last resort: our own campfire. `[oplocu,_cooking_fire]` cooks fish exactly like a range
        // and needs only a log plus a tinderbox.
        if (!cookedSomething && raws(sdk) > 0) {
            let log = (sdk.getState()?.inventory ?? []).find((i: any) => /^logs$/i.test(i.name));
            if (!log) {
                const tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
                if (tree) {
                    await bot.chopTree(tree).catch(() => {});
                    log = (sdk.getState()?.inventory ?? []).find((i: any) => /^logs$/i.test(i.name));
                }
            }
            if (log) {
                const lit = await bot.burnLogs(log.name).catch((e: Error) => ({ success: false, message: e.message }));
                if (lit.success) {
                    await sdk.waitForTicks(2).catch(() => {});
                    const fire = sdk.findNearbyLoc(/^fire$/i);
                    if (fire) {
                        console.log('[food] cooking on a campfire');
                        if (await cookPass(fire) > 0) cookedSomething = true;
                    }
                }
            }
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
