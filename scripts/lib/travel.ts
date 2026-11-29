// Where a bot stands, and what moving costs — the term the rate policy was missing.
//
// The policy used to compare activities on `xp/tick` alone, which is only correct if every
// activity happens where the bot already is. It does not: position persists between sessions
// (`PlayerLoading.ts:75` restores x/z from the save), so a bot parked at the mine is a long walk
// from the Lumbridge trees — and with two good activities in different areas the argmax will
// alternate and pay that walk in both directions every session.
//
// Cost model, all in ticks (the unit every other rate in this repo is measured in):
//
//   session_cost = travel_ticks(here -> area)          once, if the bot is not already there
//                + death_cost_ticks(area)               expected cost of dying there
//                + session_ticks                        the work itself
//
//   score = levels_per_tick * session_ticks / session_cost
//
// A bot that is already in the area pays nothing, so it keeps winning ties: that is the
// hysteresis, expressed as physics rather than as an arbitrary stickiness constant.

export type Point = { x: number; z: number };

/**
 * Where death puts you: `p_teleport(map_findsquare(0_50_50_21_18, 0, 2, …))`
 * (`content/scripts/player/scripts/death.rs2:50`) = 50*64+21, 50*64+18, scattered up to 2 tiles.
 */
export const RESPAWN: Point = { x: 3221, z: 3218 };

/**
 * Walking speed in tiles per game tick. Run energy is not modelled (bots rarely run), and the
 * path is not straight, so this is an upper bound on distance per tick: 2 is the movement rate,
 * and covering a diagonal costs the same as a straight line (Chebyshev).
 */
export const TILES_PER_TICK = 2;

/** Chebyshev distance: RS2 movement is 8-directional, so diagonals cost what straights cost. */
export function distance(a: Point, b: Point): number {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z));
}

export function travelTicks(from: Point, to: Point, tilesPerTick = TILES_PER_TICK): number {
    const d = distance(from, to);
    return Math.ceil(d / Math.max(1, tilesPerTick));
}

/**
 * Ticks lost to a death in this area, i.e. the walk back from the respawn point.
 *
 * What a death actually costs here (`death.rs2`, `lootdrop.constant`): the three priciest items
 * are kept, everything else drops at the death tile for `lootdrop_duration = 200` ticks, and the
 * corpse-run has to beat that deadline to get anything back. So:
 *
 *   - walk back is always paid;
 *   - loot is lost only when the walk back exceeds the 200-tick window.
 */
export const LOOTDROP_TICKS = 200;

export function deathCostTicks(area: Point, opts: { tilesPerTick?: number; lootAtRisk?: boolean } = {}): number {
    const back = travelTicks(RESPAWN, area, opts.tilesPerTick ?? TILES_PER_TICK);
    if (!opts.lootAtRisk) return back;
    return back + (back > LOOTDROP_TICKS ? LOOTDROP_TICKS : 0);
}

export type TravelScoreInput = {
    /** The task's measured rate: levels (or xp) per tick while working. */
    ratePerTick: number;
    /** How long the session will run, in ticks. */
    sessionTicks: number;
    /** Where the bot is now (from `status.pos`), or null when unknown. */
    here: Point | null;
    /** Where the task happens. */
    area: Point;
    /** Radius (tiles) inside which the bot counts as "already there". */
    radius?: number;
    /** Chance of dying during the session, 0..1. Defaults to 0: nothing measured yet. */
    deathChance?: number;
    /** True when the bot carries items it cannot lose (the keep-3 does not cover them). */
    lootAtRisk?: boolean;
    tilesPerTick?: number;
};

/**
 * Discounted rate, i.e. the rate the task actually delivers once getting there and dying there
 * are paid for. Unknown position is treated as "not there": guessing the cheap answer is how a
 * policy quietly stops moving.
 */
export function scoreWithTravel(input: TravelScoreInput): number {
    const { ratePerTick, sessionTicks } = input;
    if (!(ratePerTick > 0) || !(sessionTicks > 0)) return 0;
    const radius = input.radius ?? 6;
    const homed = input.here !== null && distance(input.here, input.area) <= radius;
    const travel = homed ? 0 : travelTicks(input.here ?? { x: 0, z: 0 }, input.area, input.tilesPerTick);
    const death = (input.deathChance ?? 0) * deathCostTicks(input.area, { tilesPerTick: input.tilesPerTick, lootAtRisk: input.lootAtRisk });
    const cost = sessionTicks + travel + death;
    return (ratePerTick * sessionTicks) / cost;
}
