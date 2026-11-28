// Mining: copper/tin at the south-east Varrock mine — the nearest ore to Lumbridge with no
// aggressive NPCs within 12 tiles (`world-index.ts --type npc --near 3283,3366`: 0 shown).
//
//   DURATION_MS=30000 bash scripts/batch.sh <bot> mine.ts
//
// Why this spot: Lumbridge itself has no copper or tin within 40 tiles (indexed), so the
// choice is a walk to Varrock SE or nothing — and this is one of the 11 skills the fleet has
// never trained. Position persists between sessions (`PlayerLoading.ts:75`), so the walk is
// paid once, not per session.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { stayAlive } from './survival';

const DURATION_MS = Number(process.env.DURATION_MS ?? 30_000);
const SPOT = { x: Number(process.env.MINE_X ?? 3283), z: Number(process.env.MINE_Z ?? 3366) };
// The index lists these as "Rocks copper ore" / "Rocks tin ore", not "Rocks" — a bare ^Rocks$
// matches nothing and the session ends on "no reachable rock" with the rocks in view.
const ROCKS = new RegExp(process.env.MINE_ROCKS ?? 'rocks? .*(copper|tin|iron|coal)', 'i');
const ORE = /^(copper ore|tin ore|iron ore|coal|clay)$/i;
const STALL_TICKS = Number(process.env.STALL_TICKS ?? 150);
/** Anything in the pack that is a product, so the pack can be cleared without touching tools. */
const JUNK = new RegExp(`${ORE.source}|^(unstrung )?(short ?bow|long ?bow)$|arrow shaft|logs$`, 'i');

const miningXp = (sdk: any) => sdk.getSkill('Mining')?.experience ?? 0;
const oreCount = (sdk: any) =>
    (sdk.getState()?.inventory ?? []).filter((i: any) => ORE.test(i.name)).reduce((n: number, i: any) => n + i.count, 0);

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;

    if (!sdk.findInventoryItem(/pickaxe/i)) throw new Error('no pickaxe in inventory');

    const walk = await bot.walkTo(SPOT.x, SPOT.z, 6, { timeout: 60_000 });
    if (!walk.success) throw new Error(`cannot reach the mine (${SPOT.x},${SPOT.z}): ${walk.message}`);

    const tick0 = sdk.getState()?.tick ?? 0;
    const xp0 = miningXp(sdk);
    let xpSeen = xp0;
    const lvl0 = sdk.getSkill('Mining')?.baseLevel ?? 1;
    let mined = 0;
    let misses = 0;
    let drops = 0;
    // The only trustworthy gate is xp: ore lands a tick or more after the click (published
    // state lags), so a per-attempt "no ore yet" test aborts a healthy session after 8 fast
    // clicks. Same lesson as thieve.ts.
    let lastXpTick = sdk.getState()?.tick ?? 0;
    const start = Date.now();

    while (Date.now() - start < DURATION_MS) {
        const st = sdk.getState();
        if (!st?.inGame) throw new Error('lost game session');
        if (st.player?.lifeId !== lifeId0) throw new Error('died at the mine');
        await stayAlive(bot, sdk, msg => console.log(`[mine] ${msg}`));

        // Ore is the product; ore is also what fills the pack. Clear products *and* any leftover
        // logs (worthless to a miner) whenever the pack gets tight, and say so plainly if there
        // is genuinely nothing to drop — otherwise a full pack reads as eight dead rocks.
        if ((st.inventory?.length ?? 0) >= 20) {
            const d = await bot.dropItem(JUNK, 'all').catch(() => null);
            if (d?.slotsDropped) {
                drops += d.slotsDropped;
                continue;
            }
            if ((sdk.getState()?.inventory?.length ?? 0) >= 28) {
                throw new Error('inventory full of non-junk (tools/quest items) - free space or bank before mining');
            }
        }

        // `reachable: true` matters: a rock behind the fence is refused by the client without a
        // packet, which reads as a silent no-op (the loc-1278 lesson).
        const rock = sdk.findNearbyLoc(ROCKS, { reachable: true });
        if (!rock) {
            await bot.walkTo(SPOT.x, SPOT.z, 6, { timeout: 15_000 }).catch(() => {});
            if (++misses > 8) throw new Error(`no reachable rock near (${SPOT.x},${SPOT.z})`);
            continue;
        }

        const before = oreCount(sdk);
        const res = await bot.interactLoc(rock, /mine/i).catch((e: Error) => ({ success: false, message: e.message }));
        // Judge by the ore, not by the dispatch: "Nothing happened" has been wrong before.
        // Count ore, not dispatches: `interactLoc` returns success for a click that mined
        // nothing (a depleted rock, a discarded op), which inflated this counter 20x on the
        // first run (1,026 "mined" in 450 ticks). xp is the rate; ore is the description.
        const gained = oreCount(sdk) - before;
        if (gained > 0) mined += gained;
        const tickNow = sdk.getState()?.tick ?? 0;
        if (miningXp(sdk) > xpSeen) {
            xpSeen = miningXp(sdk);
            lastXpTick = tickNow;
        } else if (tickNow - lastXpTick > STALL_TICKS) {
            throw new Error(`no mining xp in ${tickNow - lastXpTick} ticks (last rock: ${res.message})`);
        }
    }

    const end = sdk.getState();
    const ticks = (end?.tick ?? tick0) - tick0;
    const xp = miningXp(sdk) - xp0;
    const summary = {
        elapsedMs: Date.now() - start,
        ticks,
        mined,
        xp,
        xpPerTick: ticks > 0 ? Number((xp / ticks).toFixed(2)) : 0,
        ticksPerOre: mined > 0 ? Number((ticks / mined).toFixed(1)) : null,
        level: `${lvl0} -> ${sdk.getSkill('Mining')?.baseLevel ?? '?'}`,
        dropped: drops,
        hp: `${end?.player?.hp}/${end?.player?.maxHp}`,
    };
    console.log('[mine] ' + JSON.stringify(summary));
    if (xp <= 0) throw new Error(`no mining xp in ${ticks} ticks`);

    const logout = await sdk.sendClickComponent(2458);
    console.log('[mine] logout: ' + JSON.stringify(logout));
});
