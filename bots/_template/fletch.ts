// Fletching: knife + logs -> unstrung bows, self-sourced (M2 rate measurement).
//
//   DURATION_MS=30000 bash scripts/batch.sh <bot> fletch.ts
//
// Log sourcing is *independent* on purpose: the bot chops its own logs, so one tick stream
// feeds two skills (Woodcutting on the tree, Fletching on the bow) and no second account has
// to be online. That is only free while the same bot has both jobs; a quartermaster mule is
// the answer when an input cannot be produced in the same session (see docs/COLLABORATION.md).
//
// Server table (`skill_fletching/configs/cut_logs/cut_logs.dbrow`, server xp units):
//   normal  longbow  level 10, 100   willow  longbow  level 40, 415
//   normal  shortbow level  5,  50   willow  shortbow level 35, 333
// so a bow always beats arrow shafts per log, and the tier follows the log we can chop.
// The knife itself is a map-placed ground item; the coordinate below is a *prior* and the pickup is
// observed (`sdk.findGroundItem`), because a client cache has no ground-item spawn table — the
// world index cannot answer this one at T2 (docs/DIRECTIVE.md §4b, issue #45).
//
// T2 run (2026-12-12, w17, RS_TIER=t2, DURATION_MS=40000): PASS — 406 ticks, 18 chops, 18 bows,
// WC +11,250 / Fletching +3,750 (Fletching 22, WC 52), self-sourced. The knife was not in the pack,
// so the prior path ran and said so: `knife: prior (3224,3202); client sees Knife@(3224,3202) on the
// floor` then `pickup ok (Picked up Knife), carried=true`. Per-action pacing is unchanged from T1
// here — same lite client, same tick rate; the 600 ms GUI figure belongs to a third-party client
// and is not observed on this one.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { makeQuantity } from './skill-dialog';
import { stayAlive } from './survival';

const DURATION_MS = Number(process.env.DURATION_MS ?? 30_000);
const SPOT = { x: Number(process.env.CHOP_X ?? 3193), z: Number(process.env.CHOP_Z ?? 3226) };
/** Lumbridge kitchen floor: the map's knife spawn. Prior only — see the header. */
const KNIFE = { x: 3224, z: 3202 };
/**
 * Product by Fletching level and log tier — the dialog only offers what the level allows
 * (`cut_logs.dbrow`: normal shafts 1, shortbow 5, longbow 10; oak 20/25; willow 35/40), so a
 * level-1 fletcher given oak logs cannot make a bow at all. Arrow shafts are the level-1 rung.
 */
function productFor(sdk: any, logName: string): string | null {
    const lvl = sdk.getSkill('Fletching')?.baseLevel ?? 1;
    const tier = /willow/i.test(logName) ? 35 : /oak/i.test(logName) ? 20 : 0;
    if (tier === 0) {
        if (lvl >= 10) return 'longbow';
        if (lvl >= 5) return 'shortbow';
        return 'arrow shaft'; // shafts are the only normal-log product at level 1-4
    }
    if (lvl >= tier + 5) return 'longbow';
    if (lvl >= tier) return 'shortbow';
    // A tiered log has no shaft product, so below its bow level it is useless to us: drop it.
    return null;
}

const DROP_UNUSABLE_LOGS = process.env.DROP_UNUSABLE_LOGS !== '0';
/**
 * FLETCH_ONLY=1 fletches the pack and stops instead of sourcing more logs. That isolates the
 * *skill* rate from the supply rate: self-sourced fletching spends most of its ticks chopping
 * (one log per chop), so the two numbers answer different questions — and their ratio is exactly
 * what a supply mule would buy.
 */
const FLETCH_ONLY = process.env.FLETCH_ONLY === '1';
/**
 * FLETCH_STOCK_MS: spend this long chopping *only*, then fletch what the pack holds. One session
 * then measures both halves of the trade — supply rate and skill rate — which is the pair that
 * decides whether a supply mule is worth a second login.
 */
const STOCK_MS = Number(process.env.FLETCH_STOCK_MS ?? 0);
/**
 * Client-unit xp for one normal log: base 250 (server, `trees.dbrow`) * xpRate 25 / 10 (the wire
 * sends exp/10). Measured, not assumed: a 12-log session reported 7,500 WC xp, and 19 chopping
 * logs in chopburn reported 13,125. Deriving log counts from xp needs THIS divisor - /250
 * inflates the count 2.5x and makes the phases look inconsistent.
 */
const WC_XP_PER_LOG = 625;
/** Unstrung bows are dead weight in the pack; drop them to keep the log flow going. */
const DROP_BOWS_EVERY = Number(process.env.DROP_BOWS_EVERY ?? 5);
const BOW_OR_SHAFT = /^(unstrung )?(short ?bow|long ?bow)$|arrow shaft/i;
/** Make 10 at a time: the named button is make-1 and costs a dialog per item (231 ticks/bow). */
/** 1/5/10 click a quantity button; 28 uses Make X + the count dialog (one open per pack). */
const BATCH = Number(process.env.FLETCH_BATCH ?? 28);

const xp = (sdk: any, name: string) => sdk.getSkill(name)?.experience ?? 0;
const count = (sdk: any, re: RegExp) => (sdk.getState()?.inventory ?? []).filter((i: any) => re.test(i.name)).reduce((n: number, i: any) => n + i.count, 0);

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;

    const walk = await bot.walkTo(SPOT.x, SPOT.z, 4, { timeout: 30_000 });
    if (!walk.success) throw new Error(`cannot reach (${SPOT.x},${SPOT.z}): ${walk.message}`);

    // Knife: the map spawns one inside Lumbridge; pick it up rather than shopping for it. The
    // coordinate is a prior and the entity is observed — a client cache has no ground-item table.
    if (sdk.findInventoryItem(/knife/i)) {
        console.log('[fletch] knife: already carried');
    } else {
        await bot.walkTo(KNIFE.x, KNIFE.z, 1, { timeout: 20_000 });
        const ground = sdk.findGroundItem(/knife/i);
        console.log(`[fletch] knife: prior (${KNIFE.x},${KNIFE.z}); client sees ${ground ? `${ground.name}@(${ground.x},${ground.z})` : 'nothing'} on the floor`);
        const picked = await bot.pickupItem(/knife/i);
        console.log(`[fletch] knife: pickup ${picked.success ? 'ok' : 'refused'} (${picked.message}), carried=${!!sdk.findInventoryItem(/knife/i)}`);
        if (!picked.success) {
            const again = await bot.pickupItem(/knife/i).catch(() => null);
            if (!again?.success) {
                // Say what is actually on the floor: a prior that has gone stale (someone else took
                // the spawn) reads exactly like "the pickup is broken" without this line.
                const floor = (sdk.getState()?.groundItems ?? []).map((g: any) => `${g.name}@(${g.x},${g.z})`);
                throw new Error(`no knife: the prior puts one at (${KNIFE.x},${KNIFE.z}) and the pickup failed (it respawns); ground here: ${floor.slice(0, 8).join(', ') || 'nothing'}`);
            }
        }
        await bot.walkTo(SPOT.x, SPOT.z, 4, { timeout: 20_000 });
    }

    if (STOCK_MS > 0) {
        // A pack full of leftovers caps the stock at a handful of logs: clear products first.
        await bot.dropItem(BOW_OR_SHAFT, 'all').catch(() => null);
        await bot.dropItem(/^(copper ore|tin ore|iron ore|coal|clay)$/i, 'all').catch(() => null);
    }

    const tick0 = sdk.getState()?.tick ?? 0;
    const wc0 = xp(sdk, 'Woodcutting');
    const fletch0 = xp(sdk, 'Fletching');
    let chops = 0;
    let bows = 0;
    let stockPhase = STOCK_MS > 0;
    let wcAtSwitch = 0;
    let fletchAtSwitch = 0;
    let fails = 0;
    const start = Date.now();

    while (Date.now() - start < DURATION_MS) {
        const st = sdk.getState();
        if (!st?.inGame) throw new Error('lost game session');
        if (st.player?.lifeId !== lifeId0) throw new Error('died while fletching');
        await stayAlive(bot, sdk, msg => console.log(`[fletch] ${msg}`));

        // Phase switch: stock -> fletch. Record the xp at the boundary so each half is measured
        // on its own rather than averaged into one opaque number.
        if (stockPhase && Date.now() - start >= STOCK_MS) {
            stockPhase = false;
            wcAtSwitch = xp(sdk, 'Woodcutting') - wc0; // deltas, not absolute xp
            fletchAtSwitch = xp(sdk, 'Fletching') - fletch0;
        }

        // Prefer a log tier we can actually work at this Fletching level; drop the rest so the
        // pack keeps room (a full pack is the wedge that ended two chopburn sessions).
        const inv = sdk.getState()?.inventory ?? [];
        const logStacks = inv.filter((i: any) => /logs$/i.test(i.name));
        const usable = logStacks.find((i: any) => productFor(sdk, i.name) !== null);
        if (!usable && logStacks.length > 0 && DROP_UNUSABLE_LOGS) {
            const name = logStacks[0]!.name;
            await bot.dropItem(new RegExp(`^${name}$`, 'i'), 'all').catch(() => null);
            continue;
        }
        const logs = usable ?? null;
        if (!logs && FLETCH_ONLY) break;
        if (!logs) {
            // Make room before chopping: a full pack makes every tree a failure (the
            // chopburn wedge, measured twice). Only logs/bows are dropped, never tools.
            if ((sdk.getState()?.inventory?.length ?? 0) >= 28) {
                // Drop products, never tools: unfletched product is worth nothing to us here.
                await bot.dropItem(/^(unstrung )?(short ?bow|long ?bow)$|arrow shaft/i, 'all').catch(() => null);
                const stillFull = (sdk.getState()?.inventory?.length ?? 0) >= 28;
                if (stillFull) throw new Error('inventory full and nothing droppable - source logs elsewhere or bank');
            }
            const tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
            if (!tree) {
                await bot.walkTo(SPOT.x, SPOT.z, 4, { timeout: 15_000 }).catch(() => {});
                if (++fails > 6) throw new Error('no reachable tree to source logs from');
                continue;
            }
            const chop = await bot.chopTree(tree);
            if (chop.success) {
                chops++;
                fails = 0;
            } else if (++fails > 6) {
                throw new Error(`chop failure streak: ${chop.message}`);
            }
            continue;
        }

        // Keep the pack clear: bows pile up and would wedge the log pickup (the chopburn lesson).
        if (count(sdk, /unstrung/i) >= DROP_BOWS_EVERY) {
            const dropped = await bot.dropItem(/unstrung/i, 'all').catch(() => null);
            if (dropped?.slotsDropped) continue;
        }

        if (stockPhase) {
            // Only chopping during the stock phase.
            const tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
            if (tree) {
                const c = await bot.chopTree(tree);
                if (c.success) chops++;
            }
            continue;
        }
        if (STOCK_MS > 0 && !logs) break; // fletch phase ends with the stock: no chopping mixed in
        const product = productFor(sdk, logs!.name)!;
        // Label the dialog will show for this product, so the group can be found by name.
        const label = product === 'arrow shaft' ? 'arrow shaft' : product === 'shortbow' ? 'short bow' : 'long bow';
        const batch = await makeQuantity({
            bot,
            sdk,
            product: label,
            quantity: BATCH,
            sourceSlot: sdk.findInventoryItem(/knife/i)!.slot,
            targetSlot: logs!.slot,
            productPattern: product === 'arrow shaft' ? /arrow shaft/i : /unstrung.*bow/i,
        });
        if (batch && batch.xpGained > 0) {
            bows += product === 'arrow shaft' ? 0 : Math.max(1, batch.madeAfter - batch.madeBefore);
            fails = 0;
        } else {
            const res = await bot.fletchLogs(product).catch((e: Error) => ({ success: false, message: e.message }));
            if (res.success) {
                bows++;
                fails = 0;
            } else {
                if (/option|dialog/i.test(res.message) && ++fails > 3) throw new Error(`fletch failed: ${res.message}`);
                if (++fails > 10) throw new Error(`fletch failure streak: ${res.message}`);
            }
        }
    }

    const end = sdk.getState();
    const ticks = (end?.tick ?? tick0) - tick0;
    const wcXp = xp(sdk, 'Woodcutting') - wc0;
    const fletchXp = xp(sdk, 'Fletching') - fletch0;
    const summary = {
        elapsedMs: Date.now() - start,
        ticks,
        chops,
        bows,
        wcXp,
        fletchXp,
        xpTotal: wcXp + fletchXp,
        xpPerTick: ticks > 0 ? Number(((wcXp + fletchXp) / ticks).toFixed(2)) : 0,
        fletchXpPerTick: ticks > 0 ? Number((fletchXp / ticks).toFixed(2)) : 0,
        ticksPerBow: bows > 0 ? Number((ticks / bows).toFixed(1)) : null,
        fletchLevel: end?.skills?.find((s: any) => s.name === 'Fletching')?.baseLevel,
        wcLevel: end?.skills?.find((s: any) => s.name === 'Woodcutting')?.baseLevel,
        mode: FLETCH_ONLY ? 'fletch-only' : STOCK_MS > 0 ? 'stock-then-fletch' : 'self-sourced',
        stockPhase: STOCK_MS > 0 ? { stockMs: STOCK_MS, chops, wcXp: wcAtSwitch, logs: Math.round(wcAtSwitch / WC_XP_PER_LOG) } : null,
        fletchPhase: STOCK_MS > 0
            ? {
                  wcXp: wcXp - wcAtSwitch,
                  fletchXp: fletchXp - fletchAtSwitch,
                  // Share of the session's ticks spent fletching, from the xp-free remainder.
                  logsChopped: Math.round((wcXp - wcAtSwitch) / WC_XP_PER_LOG),
              }
            : null,
    };
    console.log('[fletch] ' + JSON.stringify(summary));
    if (wcXp + fletchXp <= 0) throw new Error(`no fletching or woodcutting xp in ${ticks} ticks`);

    const logout = await sdk.sendClickComponent(2458);
    console.log('[fletch] logout: ' + JSON.stringify(logout));
});
