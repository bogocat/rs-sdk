import type { BotActions } from '../../sdk/actions';
import type { BotSDK } from '../../sdk/index';

// Survival helpers shared by the training programs.
//
// Why this exists: Lumbridge's trees are ringed with giant spiders and goblins (scouted
// 2026-11-28: every reachable tree cluster within 20 tiles of the castle has hostiles
// within 15 tiles, and the closest has a goblin at 1 tile). A level-10-HP account does not
// survive a long training session there by luck, and a death keeps only 3 items - the axe
// goes first. So training programs must eat and fight, not just abort.
//
// The rule is deliberately cheap: check HP each loop iteration (no extra actions), eat when
// hurt, and kill what is standing next to us. Falling back to "stop the session" is the
// last resort, because stopping still leaves the bot in a monster's reach until logout.

// A working floor, not a comfort target: the account has ~10 HP and no reliable food yet
// (fishing/cooking is not built - see docs/ACCOUNT-PROGRESSION.md M3), so demanding 80% HP
// before working would stall every session at 6/10 forever. 50% is enough to survive a
// spider while the loop kills it back; below 35% we stop and let the supervisor repair.
const WORK_FRAC = Number(process.env.WORK_HP_FRAC ?? 0.5);
const HARD_FLOOR = Number(process.env.HARD_HP_FRAC ?? 0.3);

// ---------------------------------------------------------------------------
// Timing jitter.
//
// There is no anti-cheat on a bot-only research server, so jitter here is NOT about looking
// human — it is an engineering tool with two real uses:
//   1. de-synchronising a fleet. N bots that act on the same tick contend for the same tree
//      ("Tree was felled by someone else") and log in on the same tick (takeover cooldowns).
//   2. robustness: shifted timings expose races (a fishing spot that moves mid-click, a
//      level-up dialog that lands between two actions) that a perfectly periodic loop hides.
// It is not free: every jitter tick is a tick not spent chopping. JITTER_TICKS=0 by default,
// and docs/METHODS-RESEARCH.md records the measured cost of turning it on.
// ---------------------------------------------------------------------------
const JITTER_TICKS = Number(process.env.ACTION_JITTER_TICKS ?? 0);
const PHASE_OFFSET = process.env.BOT_PHASE_OFFSET !== undefined ? Number(process.env.BOT_PHASE_OFFSET) : null;

let phased = false;

/** Wait 0..JITTER_TICKS ticks (uniform). No-op unless ACTION_JITTER_TICKS is set. */
export async function jitter(sdk: BotSDK): Promise<number> {
    if (JITTER_TICKS <= 0) return 0;
    const n = Math.floor(Math.random() * (JITTER_TICKS + 1));
    if (n > 0) await sdk.waitForTicks(n).catch(() => {});
    return n;
}

/**
 * One-time offset so a fleet does not act in lockstep. Set BOT_PHASE_OFFSET to a distinct
 * value per bot (fleet.sh assigns index*3), or leave it unset to derive one from the name.
 */
export async function phaseAlign(sdk: BotSDK, name: string): Promise<void> {
    if (phased) return;
    phased = true;
    const offset =
        PHASE_OFFSET !== null
            ? PHASE_OFFSET
            : [...name].reduce((a, c) => a + c.charCodeAt(0), 0) % (Number(process.env.PHASE_SPREAD ?? 12) || 12);
    if (offset > 0) await sdk.waitForTicks(offset).catch(() => {});
}

// `goblin` covers the Hobgoblin spawns in the Tree Gnome Village dungeon; `bat` is there too
// (giant bats by the key crate) and was missing until 2026-11-30, which let them chip a bot
// down without `stayAlive` ever noticing.
const HOSTILE = /giant spider|^spider$|goblin|imp|bear|skeleton|zombie|bat|scorpion|dark wizard|thief|highwayman|customer/i;
// `raw ` is excluded on purpose: raw shrimps match a naive /shrimps/ test but cannot be
// eaten, which made the bot report "food: 3" while starving to 1/10 HP (2026-11-28).
// `anchovies` were missing until 2026-11-30: they are cooked, edible, and a bot carrying two of
// them reported `food 0` and refused to enter a dungeon it was perfectly able to survive.
const FOOD = /^(?!raw\b).*(bread|shrimps|anchovies|meat|trout|salmon|tuna|cake|banana|stew)/i;
const isFood = (name: string) => FOOD.test(name) && !/^raw /i.test(name);

export type Survival = {
    hp: number;
    maxHp: number;
    frac: number;
    food: number;
    hostiles: Array<{ index: number; name: string; distance: number }>;
};

export function survey(sdk: BotSDK): Survival {
    const s = sdk.getState();
    const hp = s?.player?.hp ?? 0;
    const maxHp = s?.player?.maxHp || 10;
    const food = (s?.inventory ?? []).filter(i => isFood(i.name)).reduce((n, i) => n + i.count, 0);
    const hostiles = (s?.nearbyNpcs ?? [])
        .filter(n => HOSTILE.test(n.name))
        .map(n => ({ index: n.index, name: n.name, distance: n.distance }))
        .sort((a, b) => a.distance - b.distance);
    return { hp, maxHp, frac: maxHp > 0 ? hp / maxHp : 0, food, hostiles };
}

/**
 * Eat back to `minFrac` if hurt. Returns true when the bot is healthy enough to work.
 * Eating is preferred to retreating: a retreat does not stop the damage, it just moves it,
 * and the account has no regeneration worth waiting for at level 10 HP.
 */
export async function eatUp(bot: BotActions, sdk: BotSDK, minFrac = WORK_FRAC): Promise<boolean> {
    for (let bite = 0; bite < 8; bite++) {
        const st = survey(sdk);
        if (st.frac >= minFrac) return true;
        const food = (sdk.getState()?.inventory ?? []).find(i => isFood(i.name));
        if (!food) return st.frac >= HARD_FLOOR;
        const res = await bot.eatFood(food.name).catch(() => null);
        if (!res?.success) return survey(sdk).frac >= 0.5;
        await sdk.waitForTicks(1).catch(() => {});
    }
    return survey(sdk).frac >= minFrac;
}

/**
 * Kill whatever is adjacent (≤2 tiles). Called only when the bot is being attacked, so a
 * busy training loop pays one `survey` and no actions in the happy path.
 * Returns the number of NPCs attacked.
 */
export async function defendSelf(bot: BotActions, sdk: BotSDK, maxTiles = 2): Promise<number> {
    let killed = 0;
    for (let round = 0; round < 3; round++) {
        const st = survey(sdk);
        const foe = st.hostiles.find(h => h.distance <= maxTiles);
        if (!foe) break;
        // Pass the resolved NPC, not its index: `attack` takes a CombatTarget (NearbyNpc /
        // player / name / regex), not a raw index.
        const npc = (sdk.getState()?.nearbyNpcs ?? []).find((n: any) => n.index === foe.index);
        if (!npc) break;
        const res = await bot.attack(npc).catch(() => null);
        if (!res?.success) break;
        // Wait for the fight to resolve (npc vanishes from the nearby list) without
        // assuming a fixed number of ticks.
        await sdk
            .waitForCondition((s: any) => !(s?.nearbyNpcs ?? []).some((n: any) => n.index === foe.index), 15_000)
            .catch(() => {});
        killed++;
        if (survey(sdk).frac < 0.35) break;
    }
    return killed;
}

/**
 * One call per loop iteration: keep HP up, clear adjacent attackers, and only then report
 * whether the session is safe to continue.
 */
export async function stayAlive(bot: BotActions, sdk: BotSDK, log: (msg: string) => void = () => {}): Promise<void> {
    const before = survey(sdk);
    // Only what can actually hit us this tick. A wider radius turned sessions into endless
    // goblin fighting (measured: one 600-tick session produced 0 xp but killed freely).
    const threatened = before.hostiles.some(h => h.distance <= 2);
    if (before.frac >= WORK_FRAC && !threatened) return;

    const ate = await eatUp(bot, sdk, WORK_FRAC);
    // Kill what is adjacent before it chips the account down: a level-2 spider dies in one
    // hit, and walking away repeatedly burns the whole session.
    const kills = await defendSelf(bot, sdk, 2);
    if (kills > 0) log(`fought off ${kills} attacker(s)`);
    const after = survey(sdk);
    if (after.frac < HARD_FLOOR) {
        throw new Error(`hp ${after.hp}/${after.maxHp} and no way to recover (food ${after.food}, hostiles ${after.hostiles.length})`);
    }
    if (!ate) log(`hp ${after.hp}/${after.maxHp}: out of food, continuing carefully`);
}
