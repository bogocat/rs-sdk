// Travel and death cost in the rate policy (issue #4's folded-in item).
//
// Pure arithmetic on measured constants: position persists (PlayerLoading.ts:75), respawn is
// (3221,3218) from death.rs2, and loot lies on the ground for 200 ticks.

import { describe, expect, test } from 'bun:test';

import { deathCostTicks, distance, LOOTDROP_TICKS, RESPAWN, scoreWithTravel, travelTicks } from '../lib/travel';

const LUMBRIDGE = { x: 3222, z: 3218 };
const VARROCK_SE_MINE = { x: 3283, z: 3366 };
const DRAYNOR = { x: 3091, z: 3242 };
const QUIET_SPOT = { x: 3013, z: 3260 };

describe('distance and travel', () => {
    test('Chebyshev: a diagonal costs what a straight line costs', () => {
        expect(distance({ x: 0, z: 0 }, { x: 10, z: 10 })).toBe(10);
        expect(distance({ x: 0, z: 0 }, { x: 10, z: 0 })).toBe(10);
    });

    test('travel ticks are distance / tiles-per-tick, rounded up', () => {
        expect(travelTicks({ x: 0, z: 0 }, { x: 10, z: 0 }, 2)).toBe(5);
        expect(travelTicks({ x: 0, z: 0 }, { x: 11, z: 0 }, 2)).toBe(6);
    });

    test('the mine is a real walk from Lumbridge, and the trees are not', () => {
        expect(travelTicks(LUMBRIDGE, VARROCK_SE_MINE)).toBeGreaterThan(60);
        expect(travelTicks(LUMBRIDGE, { x: 3193, z: 3226 })).toBeLessThan(20);
    });
});

describe('death cost', () => {
    test('Lumbridge respawn is already on top of the thieving targets: ~0 ticks', () => {
        expect(deathCostTicks({ x: 3216, z: 3219 })).toBeLessThan(5);
        expect(distance(RESPAWN, { x: 3216, z: 3219 })).toBeLessThan(10);
    });

    test('Draynor is inside the loot window, so only the walk back is paid', () => {
        const back = travelTicks(RESPAWN, DRAYNOR);
        expect(back).toBeLessThan(LOOTDROP_TICKS);
        expect(deathCostTicks(DRAYNOR, { lootAtRisk: true })).toBe(back);
    });

    test('Varrock SE mine is still inside the corpse-run window: only the walk back', () => {
        const back = travelTicks(RESPAWN, VARROCK_SE_MINE);
        expect(back).toBeLessThan(LOOTDROP_TICKS);
        expect(deathCostTicks(VARROCK_SE_MINE, { lootAtRisk: true })).toBe(back);
    });

    test('a genuinely distant area loses the loot: the corpse run cannot beat 200 ticks', () => {
        const far = { x: 2500, z: 3400 }; // ~721 tiles: 361 ticks back at 2 tiles/tick
        const back = travelTicks(RESPAWN, far);
        expect(back).toBeGreaterThan(LOOTDROP_TICKS);
        expect(deathCostTicks(far, { lootAtRisk: true })).toBe(back + LOOTDROP_TICKS);
    });
});

describe('scoreWithTravel', () => {
    const rate = 10;
    const sessionTicks = 450; // a 45 s session on the local world

    test('being there is free: the homed score is the raw rate', () => {
        expect(scoreWithTravel({ ratePerTick: rate, sessionTicks, here: LUMBRIDGE, area: LUMBRIDGE })).toBe(rate);
    });

    test('a walk is charged once and dilutes the rate', () => {
        const score = scoreWithTravel({ ratePerTick: rate, sessionTicks, here: LUMBRIDGE, area: VARROCK_SE_MINE });
        // 450 work ticks + ~74 travel ticks → the rate is multiplied by 450/524.
        expect(score).toBeCloseTo((rate * sessionTicks) / (sessionTicks + travelTicks(LUMBRIDGE, VARROCK_SE_MINE)), 6);
        expect(score).toBeLessThan(rate);
    });

    test('an unknown position is treated as "not there", never as the cheap answer', () => {
        const unknown = scoreWithTravel({ ratePerTick: rate, sessionTicks, here: null, area: LUMBRIDGE });
        expect(unknown).toBeLessThan(rate);
    });

    test('hysteresis falls out of the arithmetic: the bot that is already there wins the tie', () => {
        const homed = scoreWithTravel({ ratePerTick: rate, sessionTicks, here: QUIET_SPOT, area: QUIET_SPOT });
        const away = scoreWithTravel({ ratePerTick: rate, sessionTicks, here: QUIET_SPOT, area: VARROCK_SE_MINE });
        expect(homed).toBeGreaterThan(away);
    });

    test('a better rate 2x away still wins when the session is long enough', () => {
        const near = scoreWithTravel({ ratePerTick: 10, sessionTicks: 450, here: QUIET_SPOT, area: QUIET_SPOT });
        const far = scoreWithTravel({ ratePerTick: 30, sessionTicks: 450, here: QUIET_SPOT, area: VARROCK_SE_MINE });
        expect(far).toBeGreaterThan(near);
    });

    test('a short session makes an equal-rate trip not worth it', () => {
        const near = scoreWithTravel({ ratePerTick: 10, sessionTicks: 100, here: QUIET_SPOT, area: QUIET_SPOT });
        const far = scoreWithTravel({ ratePerTick: 10, sessionTicks: 100, here: QUIET_SPOT, area: VARROCK_SE_MINE });
        expect(far).toBeLessThan(near * 0.6);
    });

    test('death chance is charged in ticks, so it compounds with distance', () => {
        const noRisk = scoreWithTravel({ ratePerTick: rate, sessionTicks, here: LUMBRIDGE, area: VARROCK_SE_MINE });
        const risky = scoreWithTravel({ ratePerTick: rate, sessionTicks, here: LUMBRIDGE, area: VARROCK_SE_MINE, deathChance: 0.5 });
        expect(risky).toBeLessThan(noRisk);
    });

    test('a zero or missing rate scores zero rather than dividing by nothing', () => {
        expect(scoreWithTravel({ ratePerTick: 0, sessionTicks, here: LUMBRIDGE, area: LUMBRIDGE })).toBe(0);
        expect(scoreWithTravel({ ratePerTick: rate, sessionTicks: 0, here: LUMBRIDGE, area: LUMBRIDGE })).toBe(0);
    });
});
