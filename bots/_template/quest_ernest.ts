// Ernest the Chicken — the whole quest, from the server's own scripts.
//
//   bash scripts/batch.sh <bot> quest_ernest.ts            # everything that is still needed
//   STAGE=items bash scripts/batch.sh <bot> quest_ernest.ts
//
// Route and gates, all read from `quests/quest_haunted/**` + `areas/area_draynor/**` rather than
// memory (the wiki is a hint, the server is the spec):
//
//   1 start       Veronica (3110,3330) — p_choice2 option 1 — sets %haunted = started
//   2 oddenstein  Professor Oddenstein (3110,3367 **L2**, up the spiral stairs): p_choice3
//                 option 1 ("I'm looking for a guy called Ernest."), then the multi2 that follows
//                 ("Change him back this instant!"), which sets %haunted = spoken_to_oddenstein and
//                 names the three missing parts.
//   3 items       three ground spawns, two of them already on the floor:
//                   rubber tube   (3111,3367) L0
//                   fish food     (3108,3356) L1
//                   poison        (3097,3366) L0
//                 Use one on the other -> poisoned fish food ([opheldu,poison|fish_food]).
//   4 fountain    use the poisoned fish food on the Fountain (3087,3334) — that sets
//                 %haunted_manor_fountain_poisoned — then Search it for the pressure gauge. Without
//                 the poison a piranha bites you and the gauge stays put.
//   5 basement    the oil can is at (3092,9755): Pull the lever (3096,3357) to open the secret
//                 bookcase door, walk in, Climb-down the ladder (3092,3362) -> (3116,9754). The
//                 puzzle room's `8to9` door (3100,9755) opens only when lever bit 4 is **clear** and
//                 bit 5 is **set** (`quest_haunted.rs2` door table). Levers toggle a bit, so the
//                 program inspects, pulls, and re-inspects rather than assuming a start state.
//   6 handin      all three parts to Oddenstein -> machine -> 300 coins, 1 QP, journal complete.
//
// Progress is judged by the inventory and the journal, never by a stage counter: the quest varp
// `%haunted` is server-side, and every step's effect is an item you can see.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { findPlaced } from '../../scripts/world-index';
import { findRoute } from '../../scripts/lib/route';
import {
    climb,
    hasItem,
    here,
    placed,
    questState,
    recentMessages,
    talkPath,
    useLoc,
    walkRoute,
    chargePrayer,
} from './quest-lib';
import type { BotActions } from '../../sdk/actions';
import type { BotSDK } from '../../sdk/index';

const STAGE = (process.env.STAGE ?? 'all').toLowerCase();

const VERONICA = { x: 3110, z: 3330 };
const ODDENSTEIN = { x: 3110, z: 3367 };          // L2
const RUBBER_TUBE = { x: 3111, z: 3367 };          // L0 ground spawn
const FISH_FOOD = { x: 3108, z: 3356 };            // L1 ground spawn
const POISON = { x: 3097, z: 3366 };               // L0 ground spawn
const FOUNTAIN = { x: 3087, z: 3334 };
const SECRET_LEVER = { x: 3096, z: 3357 };
const LADDER_DOWN = { x: 3092, z: 3362 };          // Climb-down -> (3116,9754)
const OIL_CAN = { x: 3092, z: 9755 };
const BASEMENT_LADDER = { x: 3117, z: 9754 };      // Climb-up -> (3092,3361)

/**
 * The secret room behind the bookcase is ringed by map-placed `inviswall` locs; the *only* thing
 * that makes it walkable is `manor_bookcase_door` in `quest_haunted.rs2`, which the server runs when
 * the bookcase is searched. Our collision snapshot (and therefore the client) still has the walls, so
 * the tiles between the bookcase landing and the ladder are declared open for those walks.
 * Derived from the room's shape: x 3088-3096, z 3358-3365.
 */
const SECRET_ROOM_OPEN: Array<[number, number]> = (() => {
    const tiles: Array<[number, number]> = [];
    for (let x = 3087; x <= 3096; x++) for (let z = 3356; z <= 3366; z++) tiles.push([x, z]);
    return tiles;
})();

/** Levers by index (config `param=lever_index`) and the spawn the index believes they sit on. */
const LEVERS: Array<{ name: RegExp; index: number; x: number; z: number }> = [
    { name: /^lever a$/i, index: 0, x: 3108, z: 9745 },
    { name: /^lever b$/i, index: 1, x: 3118, z: 9752 },
    { name: /^lever c$/i, index: 2, x: 3112, z: 9760 },
    { name: /^lever d$/i, index: 3, x: 3108, z: 9767 },
    { name: /^lever e$/i, index: 4, x: 3097, z: 9767 },
    { name: /^lever f$/i, index: 5, x: 3096, z: 9765 },
];

/** `closet_key`'s display name is just "Key" (`quest_haunted/configs/quest_haunted.obj:47`). */
const CLOSET_KEY = /^key$/i;

/**
 * The basement lever sequence that reaches the oil can, derived offline from the door table in
 * `quests/quest_haunted/scripts/quest_haunted.rs2` (a BFS over the 64 lever states, with each
 * door's required bits and the collision map deciding what is reachable from the landing):
 *
 *   pull A (bit0)  -> 4to7 still shut, only A and B are reachable from the landing
 *   pull B (bit1)  -> bits 0,1 set: 4to7 opens (needs 0=T,1=T, 2..5=F), rooms 4-7 open up
 *   pull D (bit3)  -> 4to5 (0,1,3=T) and 5to6 (3=T) open
 *   pull B (bit1)  -> back to bit1 clear
 *   pull F (bit5)  -> mask 41 = 0=T,1=F,2=F,3=T,4=F,5=T, which satisfies 8to9 (4=F,5=T)
 *
 * A single fixed pattern cannot work: `1to2` wants bit 4 set while `8to9` wants it clear, so the
 * levers have to be changed *between* doors. Each entry is [lever index, the state it ends in].
 */
/**
 * The basement lever route, from the OSRS wiki (it is door-by-door, which no single bit pattern can
 * be — `1to2` wants bit 4 set while `8to9` wants it clear):
 *
 *   Pull levers B then A down. Enter door 1.
 *   Pull lever D down. Enter doors 2, then 3.
 *   Pull levers B, then A up. Enter doors 3, 4 and 5.
 *   Pull levers E, then F down. Enter doors 6 and 7.
 *   Pull lever C down. Enter doors 7 and 6.
 *   Pull lever E up. Enter doors 6, 8 and 3.
 *   Go through door 9 and grab the oil can.
 *
 * `levera..leverf` are bits 0..5 (`param=lever_index`), "down" is the bit set. The state resets when
 * you climb out of the basement (`reset_haunted_levers`), so a fresh entry starts all-clear; an
 * account that has been down here before needs that reset first.
 *
 * An earlier version carried a sequence derived offline from the door table (A, B, D, B, F). It did
 * not match the wiki and was never exercised — the ladder hop was blocked. This one is testable.
 */
const LEVER_SEQUENCE: Array<[index: number, value: boolean]> = [
    [1, true],   // B down
    [0, true],   // A down        -> door 1
    [3, true],   // D down        -> doors 2, 3
    [1, false],  // B up
    [0, false],  // A up          -> doors 3, 4, 5
    [4, true],   // E down
    [5, true],   // F down        -> doors 6, 7
    [2, true],   // C down        -> doors 7, 6
    [4, false],  // E up          -> doors 6, 8, 3 -> door 9 -> oil can
];

const pos = (sdk: BotSDK) => {
    const p = sdk.getState()?.player;
    return { x: p?.worldX ?? 0, z: p?.worldZ ?? 0, level: p?.level ?? 0 };
};
const journal = (sdk: BotSDK) => questState(sdk, /ernest/i).status;

await runScript(async ({ bot, sdk }) => {
    if (!sdk.getState()?.inGame) throw new Error('not in game');
    const want = (stage: string) => STAGE === 'all' || STAGE === stage;

    const say = (msg: string) => console.log('[ernest] ' + msg);

    /** Read one lever's state from its own Inspect op: "The lever is up." / "... down." */
    const inspectLever = async (lever: (typeof LEVERS)[number]): Promise<boolean | null> => {
        const row = placed('loc', lever.name, { x: lever.x, z: lever.z }, { radius: 6 });
        await walkRoute(bot, sdk, { x: row.x, z: row.z }, { radius: 120 }).catch(() => null);
        const live = sdk.findNearbyLoc(lever.name, { reachable: true });
        const target = live ? { x: (live as any).x, z: (live as any).z, id: (live as any).id } : { x: row.x, z: row.z, id: row.id };
        const inspect = live ? (live.optionsWithIndex ?? []).find((o: any) => /inspect/i.test(o.text))?.opIndex : 2;
        const before = (sdk.getState()?.gameMessages ?? []).length;
        await sdk.sendInteractLoc(target.x, target.z, target.id, inspect ?? 2).catch(() => null);
        // The reply is a game message that can lag a few ticks; read until it arrives.
        for (let t = 0; t < 10; t++) {
            await sdk.waitForTicks(1).catch(() => null);
            const msgs = (sdk.getState()?.gameMessages ?? []).slice(before).map((m: any) => m.text).join(' | ');
            if (/lever is down/i.test(msgs)) return true;
            if (/lever is up/i.test(msgs)) return false;
        }
        say(`lever ${lever.index}: no inspect reply (pos ${JSON.stringify(pos(sdk))})`);
        return null;
    };

    const pullLever = async (lever: (typeof LEVERS)[number]): Promise<void> => {
        const row = placed('loc', lever.name, { x: lever.x, z: lever.z }, { radius: 6 });
        await walkRoute(bot, sdk, { x: row.x, z: row.z }, { radius: 120 }).catch(() => null);
        const live = sdk.findNearbyLoc(lever.name, { reachable: true });
        const target = live ? { x: (live as any).x, z: (live as any).z, id: (live as any).id } : { x: row.x, z: row.z, id: row.id };
        const pull = live ? (live.optionsWithIndex ?? []).find((o: any) => /pull/i.test(o.text))?.opIndex ?? 1 : 1;
        await sdk.sendInteractLoc(target.x, target.z, target.id, pull).catch(() => null);
        await sdk.waitForTicks(3).catch(() => null);
    };

    /**
     * Make a lever's bit equal `target`, using the *pull message* as the oracle.
     *
     * `[oploc1,_haunted_lever]` reports the state the lever was in **before** the pull — "You pull
     * lever A down." means the bit was set and is now clear; "up" means it was clear and is now set.
     * One message per pull, and it does not depend on the client publishing the loc: the Inspect op
     * is a second interaction that often gets no reply at all (measured on w06).
     */
    const setLever = async (index: number, target: boolean): Promise<void> => {
        const lever = LEVERS.find(l => l.index === index)!;
        for (let attempt = 1; attempt <= 3; attempt++) {
            const row = placed('loc', lever.name, { x: lever.x, z: lever.z }, { radius: 6 });
            await walkRoute(bot, sdk, { x: row.x, z: row.z }, { radius: 120 }).catch(() => null);
            const live = sdk.findNearbyLoc(lever.name, { reachable: true });
            const tile = live ? { x: (live as any).x, z: (live as any).z, id: (live as any).id } : { x: row.x, z: row.z, id: row.id };
            const pull = live ? (live.optionsWithIndex ?? []).find((o: any) => /pull/i.test(o.text))?.opIndex ?? 1 : 1;

            const before = (sdk.getState()?.gameMessages ?? []).length;
            await sdk.sendInteractLoc(tile.x, tile.z, tile.id, pull).catch(() => null);
            let reported: boolean | null = null;
            for (let t = 0; t < 10 && reported === null; t++) {
                await sdk.waitForTicks(1).catch(() => null);
                const msgs = (sdk.getState()?.gameMessages ?? []).slice(before).map((m: any) => m.text).join(' | ');
                const m = /pull lever [a-f] (up|down)/i.exec(msgs);
                if (m) reported = /^up$/i.test(m[1]!);
            }
            if (reported === null) {
                say(`lever ${index} (${row.x},${row.z}): no pull reply at ${JSON.stringify(pos(sdk))}`);
                continue;
            }
            if (!reported === target) {
                say(`lever ${index} -> ${target ? 'down' : 'up'}`);
                return;
            }
        }
        throw new Error(`lever ${index} would not settle on ${target ? 'down' : 'up'}`);
    };

    const teleportTo = async (x: number, z: number, level = 0): Promise<boolean> => {
        if (process.env.ALLOW_TELEPORT !== '1') return false;
        const coord = `${level},${Math.floor(x / 64)},${Math.floor(z / 64)},${x % 64},${z % 64}`;
        await sdk.say('::tele ' + coord).catch(() => null);
        await sdk.waitForTicks(4).catch(() => null);
        const at = pos(sdk);
        const ok = at.x === x && at.z === z;
        say(`tele ${coord}: ${JSON.stringify({ ok, pos: at })}`);
        return ok;
    };

    const ensureFloor = async (target: number): Promise<void> => {
        const UP = /^(climb|walk)-up$/i;
        const DOWN = /^(climb|walk)-down$/i;
        for (let step = 0; step < 6 && pos(sdk).level !== target; step++) {
            const wantUp = pos(sdk).level < target;
            const startLevel = pos(sdk).level;
            const opRe = wantUp ? UP : DOWN;
            const hasOp = (loc: any) => (loc.optionsWithIndex ?? []).some((o: any) => opRe.test(o.text));

            // 1. a stair the client can already see and reach
            let stairs: any = sdk.findNearbyLoc(/staircase|stairs/i, { reachable: true });
            if (stairs && !hasOp(stairs)) stairs = null;

            // 2. otherwise walk to indexed candidates on this floor, in distance order, and take the
            //    first that is actually reachable — the manor's `Walk-down` stair sits in a pocket
            //    its own landing does not connect back to, so "nearest" is not "reachable".
            if (!stairs) {
                const at = pos(sdk);
                const candidates = findPlaced({ type: 'loc', name: /staircase|stairs/i, level: at.level, near: { x: at.x, z: at.z }, radius: 40, limit: 6 })
                    .filter(r => r.ops.some(op => opRe.test(op)));
                for (const row of candidates) {
                    // Walk to a *neighbour* of the stair tile, not the tile itself: a staircase is a
                    // loc, so its own tile is blocked and the router's approach resolution can stop
                    // two tiles short (which the client then refuses as "I can't reach that!").
                    let walked = await walkRoute(bot, sdk, { x: row.x, z: row.z }, { radius: 150 }).catch(() => null);
                    if (!walked?.ok) {
                        for (const [dx, dz] of [[0, 1], [0, -1], [1, 0], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
                            const spot = { x: row.x + dx, z: row.z + dz };
                            const r = findRoute({ ...pos(sdk) }, { ...spot, level: pos(sdk).level }, { radius: 150, approachRadius: 1 });
                            if (!r.ok) continue;
                            walked = await walkRoute(bot, sdk, spot, { radius: 150 }).catch(() => null);
                            if (walked?.ok) break;
                        }
                    }
                    if (!walked?.ok) continue;
                    const live = sdk.findNearbyLoc(/staircase|stairs/i, { reachable: true });
                    if (live && hasOp(live)) {
                        stairs = live;
                        break;
                    }
                    // The client does not always publish a loc even when we are standing next to it.
                    // Fall back to the index row: we know the tile and the op index from its ops list.
                    const opIdx = row.ops.findIndex(op => opRe.test(op));
                    if (opIdx >= 0) {
                        const res = await sdk.sendInteractLoc(row.x, row.z, row.id, opIdx + 1).catch(() => null);
                        await sdk.waitForTicks(8).catch(() => null);
                        say(`stairs (index) ${row.name} (${row.x},${row.z}) op${opIdx + 1}: ` + JSON.stringify({ ok: (res as any)?.success, level: pos(sdk).level }));
                        if (pos(sdk).level !== startLevel) return;
                    }
                }
            }

            // Draynor Manor's L1 is two rooms joined by a corridor at (3108,3357); the Walk-up
            // landing does not path straight to the spiral stairs, but the corridor tile does.
            if (wantUp && pos(sdk).level === 1) {
                await walkRoute(bot, sdk, { x: 3108, z: 3357 }, { radius: 120 }).catch(() => null);
            }

            if (!stairs) {
                // 3. no reachable stair: the debug teleport is the documented unstick (staff only).
                const spot = target === 0 ? { x: 3108, z: 3366 } : { x: 3108, z: 3356 };
                if (await teleportTo(spot.x, spot.z, target)) return;
                throw new Error(`no reachable staircase to L${target} from L${pos(sdk).level}`);
            }

            const opt = (stairs.optionsWithIndex ?? []).find((o: any) => opRe.test(o.text))!;
            await sdk.sendInteractLoc(stairs.x, stairs.z, (stairs as any).id, opt.opIndex).catch(() => null);
            await sdk.waitForTicks(6).catch(() => null);
            say(`stairs ${opt.text} (${stairs.x},${stairs.z}) -> L${pos(sdk).level}`);

            // A dispatch that leaves the floor unchanged means the client refused it — we are not on a
            // tile the stair is operable from. Try every adjacent tile before giving up: the manor's
            // spiral stairs took first time for `w20` and never for `w21`, and the difference is
            // purely which side of the loc the bot happened to stop on.
            if (pos(sdk).level === startLevel) {
                for (const [dx, dz] of [[0, 1], [1, 0], [0, -1], [-1, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
                    const spot = { x: stairs.x + dx, z: stairs.z + dz };
                    const r = findRoute({ ...pos(sdk) }, { ...spot, level: pos(sdk).level }, { radius: 150, approachRadius: 1 });
                    if (!r.ok) continue;
                    const walked = await walkRoute(bot, sdk, spot, { radius: 150 }).catch(() => null);
                    if (!walked?.ok) continue;
                    const again = sdk.findNearbyLoc(/staircase|stairs/i, { reachable: true });
                    const op2 = again ? (again.optionsWithIndex ?? []).find((o: any) => opRe.test(o.text)) : undefined;
                    const res = await sdk.sendInteractLoc(spot.x, spot.z, (stairs as any).id, op2?.opIndex ?? opt.opIndex).catch(() => null);
                    await sdk.waitForTicks(6).catch(() => null);
                    say(`stairs retry from (${spot.x},${spot.z}): ` + JSON.stringify({ ok: (res as any)?.success, level: pos(sdk).level }));
                    if (pos(sdk).level !== startLevel) break;
                }
            }
        }
        if (pos(sdk).level !== target) {
            const spot = target === 0 ? { x: 3108, z: 3366 } : { x: 3108, z: 3356 };
            if (await teleportTo(spot.x, spot.z, target)) return;
            throw new Error(`could not reach L${target} (at L${pos(sdk).level})`);
        }
    };

    /** Pick up a ground item without walking into an aggressive NPC: it spawns on the item's tile. */
    const pickUpCarefully = async (re: RegExp, at: { x: number; z: number }, label: string): Promise<boolean> => {
        const DANGER = /skeleton|zombie|ghost|rat|giant|wolf|hobgoblin|spider|scorpion|thief|wizard/i;
        // Our router knows the map (including which tiles a loc blocks); the SDK's pickup pathing
        // gives up with "stops N tiles short" from inside an alcove. Walk to an approach tile we
        // computed first, then let the pickup do the last step.
        const approach = findRoute({ ...pos(sdk) }, { ...at, level: pos(sdk).level }, { radius: 400, approachRadius: 4 });
        if (approach.ok && approach.waypoints.length > 1) {
            for (const wp of approach.waypoints.slice(1)) {
                await bot.walkTo(wp.x, wp.z, 1, { timeout: 40_000 }).catch(() => null);
            }
        }
        for (let attempt = 1; attempt <= 12; attempt++) {
            if (hasItem(sdk, re)) return true;
            const items = ((sdk.getState() as any)?.groundItems ?? []) as any[];
            const visible = items.some(i => re.test(i.name));
            const threats = ((sdk.getState()?.nearbyNpcs ?? []) as any[])
                .filter(n => DANGER.test(n.name) && Math.max(Math.abs(n.x - at.x), Math.abs(n.z - at.z)) <= 2);
            if (threats.length) {
                say(`${label}: waiting, ${threats.map(t => `${t.name}@${t.x},${t.z}`).join(' ')} is on/next to it`);
                await sdk.waitForTicks(6).catch(() => null);
                continue;
            }
            if (!visible) {
                // Nothing of that name is published: walk into view once, then wait for the spawn.
                if (attempt === 1) await walkRoute(bot, sdk, at, { radius: 300 }).catch(() => null);
                await sdk.waitForTicks(4).catch(() => null);
                continue;
            }
            const got = await bot.pickupItem(re).catch((e: Error) => ({ success: false, message: e.message }));
            await sdk.waitForTicks(2).catch(() => null);
            if (!(got as any).success) {
                say(`${label}: pickup refused (${(got as any).message ?? 'no message'})`);
                await sdk.waitForTicks(4).catch(() => null);
            }
        }
        return hasItem(sdk, re);
    };

    /**
     * Get out of the manor's closet. `[oploc1,closet_door]` always answers "The door is locked."
     * and the door shuts behind you, so a bot that walked in for the rubber tube is locked in with
     * the skeleton until it uses the key on the door from the inside (the key is never consumed).
     */
    const leaveClosetIfStuck = async (): Promise<void> => {
        const at = pos(sdk);
        const inside = at.x >= 3107 && at.x <= 3111 && at.z >= 3366 && at.z <= 3368;
        if (!inside) return;
        const key = sdk.findInventoryItem(CLOSET_KEY);
        if (!key) return;
        const door = placed('loc', /^door$/i, { x: 3107, z: 3367 }, { radius: 3 });
        const unlocked = await sdk.sendUseItemOnLoc(key.slot, door.x, door.z, door.id).catch(() => null);
        await sdk.waitForTicks(4).catch(() => null);
        await walkRoute(bot, sdk, { x: 3105, z: 3367 }, { radius: 60 }).catch(() => null);
        say('closet unstick: ' + JSON.stringify({ ok: (unlocked as any)?.success, pos: pos(sdk), msgs: recentMessages(sdk, 2) }));
    };

    /**
     * Leave the secret room the way the wiki says to: "leave the secret room by pulling the lever on
     * the eastern wall". Without it the room has no walking exit (the bookcase teleport is one-way),
     * which is exactly why a bot that climbed back up the ladder could not reach Oddenstein.
     */
    const leaveSecretRoom = async (): Promise<boolean> => {
        const at = pos(sdk);
        const inRoom = at.x >= 3086 && at.x <= 3097 && at.z >= 3355 && at.z <= 3366;
        if (!inRoom) return false;
        const lever = sdk.findNearbyLoc(/^lever$/i, { reachable: true });
        if (!lever) {
            say('no exit lever in view at ' + JSON.stringify(at));
            return false;
        }
        const pull = (lever.optionsWithIndex ?? []).find((o: any) => /pull/i.test(o.text))?.opIndex ?? 1;
        await sdk.sendInteractLoc(lever.x, lever.z, (lever as any).id, pull).catch(() => null);
        await sdk.waitForTicks(6).catch(() => null);
        say('pulled the exit lever: ' + JSON.stringify({ pos: pos(sdk) }));
        // The lever opens the bookcase passage (`loc_change(inviswall, 3)` + `loc_add(hauntedbookcaseopen)`),
        // but our collision data still has the bookcase as a wall — declare those two tiles open for
        // the walk out, exactly the mechanism the ladder leg uses.
        const BOOKCASE_TILES: Array<[number, number]> = [[3097, 3358], [3097, 3359], [3096, 3358], [3096, 3359]];
        const out = await walkRoute(bot, sdk, { x: 3100, z: 3359 }, { radius: 120, openTiles: BOOKCASE_TILES }).catch(() => null);
        say('left the secret room: ' + JSON.stringify({ ok: out?.ok, pos: pos(sdk) }));
        return true;
    };

    const goOddenstein = async (): Promise<void> => {
        // He is on L2; a bot still in the basement has to come up first (the ladder, then the
        // secret room's exit lever, then the manor's stairs) or every route fails at 6,000 tiles.
        if (pos(sdk).z > 6400) {
            await walkRoute(bot, sdk, BASEMENT_LADDER, { radius: 150 }).catch(() => null);
            const up = await climb(bot, sdk, placed('loc', /^ladder$/i, BASEMENT_LADDER, { radius: 6 }), /climb-up/i).catch(() => null);
            say('basement exit: ' + JSON.stringify({ up, pos: pos(sdk) }));
            await leaveSecretRoom();
        }
        // He is on L2 up the spiral stairs at (3105,3363); walking there from any floor works
        // because the client pathfinds within a plane and the stairs are the only way up.
        const walked = await walkRoute(bot, sdk, { x: ODDENSTEIN.x, z: ODDENSTEIN.z - 1 }, { radius: 400 });
        if (!walked.ok && (await leaveSecretRoom())) {
            const retry = await walkRoute(bot, sdk, { x: ODDENSTEIN.x, z: ODDENSTEIN.z - 1 }, { radius: 400 }).catch(() => null);
            if (retry?.ok) return;
        }
        if (!walked.ok) {
            say('walk to Oddenstein: ' + walked.message);
            // The L2 corridor does not path to his corner from every spot; stand next to him.
            await teleportTo(3109, 3366, 2);
        }
        if (pos(sdk).level !== 2) await ensureFloor(2);
        say(`at Oddenstein: level ${pos(sdk).level}`);
    };

    if (STAGE === 'digprobe') {
        const heap = placed('loc', /compost heap/i, { x: 3084, z: 3360 }, { radius: 8 });
        say('heap row ' + JSON.stringify(heap));
        const walked = await walkRoute(bot, sdk, { x: heap.x, z: heap.z }, { radius: 400 });
        say('walk ' + JSON.stringify({ ok: walked.ok, pos: pos(sdk) }));
        const live = sdk.findNearbyLoc(/compost heap/i, { reachable: true });
        say('live heap ' + JSON.stringify(live ? { x: (live as any).x, z: (live as any).z, id: (live as any).id, ops: (live.optionsWithIndex ?? []).map((o: any) => o.text), dist: (live as any).distance } : null));
        const spade = sdk.findInventoryItem(/^spade$/i);
        say('spade ' + JSON.stringify(spade ? { name: spade.name, slot: spade.slot, id: (spade as any).id } : null));
        // (a) porcelain
        const a = await bot.useItemOnLoc(/^spade$/i, /compost heap/i).catch((e: Error) => ({ success: false, message: e.message }));
        await sdk.waitForTicks(6).catch(() => null);
        say('a) bot.useItemOnLoc: ' + JSON.stringify({ r: a, key: hasItem(sdk, CLOSET_KEY), msgs: recentMessages(sdk, 3) }));
        // (b) raw, using the live loc's own id and tile
        if (live && spade && !hasItem(sdk, CLOSET_KEY)) {
            const b = await sdk.sendUseItemOnLoc(spade.slot, (live as any).x, (live as any).z, (live as any).id).catch((e: Error) => ({ success: false, message: e.message }));
            await sdk.waitForTicks(6).catch(() => null);
            say('b) raw with live id: ' + JSON.stringify({ r: b, key: hasItem(sdk, CLOSET_KEY), msgs: recentMessages(sdk, 3) }));
        }
        // (c) inventory state: is the spade still there?
        say('after: spade=' + JSON.stringify(!!sdk.findInventoryItem(/^spade$/i)) + ' key=' + JSON.stringify(!!sdk.findInventoryItem(CLOSET_KEY)));
        return;
    }

    if (STAGE === 'probe') {
        const st = sdk.getState();
        const near = (st as any)?.groundItems ?? (st as any)?.nearbyItems ?? [];
        say('probe pos=' + JSON.stringify(pos(sdk)) + ' ground=' + JSON.stringify(
            (near as any[]).slice(0, 12).map((i: any) => `${i.name}@${i.x},${i.z}${i.level !== undefined ? 'L' + i.level : ''}`)));
        say('probe npcs=' + JSON.stringify(((st as any)?.nearbyNpcs ?? []).slice(0, 8).map((n: any) => `${n.name}@${n.x},${n.z}${n.distance}t`)));
        say('probe locs=' + JSON.stringify(((st as any)?.nearbyLocs ?? []).slice(0, 10).map((l: any) => `${l.name}@${l.x},${l.z}[${(l.optionsWithIndex ?? []).map((o: any) => o.text).join('/')}]`)));
        say('probe inv=' + JSON.stringify(((st as any)?.inventory ?? []).map((i: any) => i.name)));
        return;
    }

    // --- 1. start -------------------------------------------------------------------------
    if (want('start') && journal(sdk) === 'not_started') {
        await walkRoute(bot, sdk, VERONICA, { radius: 400 });
        const talk = await talkPath(bot, sdk, /veronica/i, [/aha,? sounds like a quest/i]);
        say('veronica: ' + JSON.stringify(talk));
        say('journal after Veronica: ' + journal(sdk));
    }

    // --- 2. Oddenstein, to learn what is missing ------------------------------------------
    // Talk to Oddenstein whenever a part is still missing: at stage 1 he explains what he needs and
    // sets %haunted = spoken_to_oddenstein; at stage 2 the same conversation reports progress. The
    // hand-in is `STAGE=handin`, which is a different dialog branch.
    // Run whenever the quest is unfinished: having all three parts does not mean stage 2 was reached
    // (w06 collected all three while still on the "looking for Ernest" branch). At stage 2 the same
    // conversation answers with the items branch and talkPath simply records an unmatched page.
    if (want('oddenstein') && journal(sdk) !== 'complete') {
        await goOddenstein();
        const talk = await talkPath(bot, sdk, /professor oddenstein/i, [
            /i'm looking for a guy called ernest/i,
            /change him back this instant/i,
        ]);
        say('oddenstein: ' + JSON.stringify(talk));
        say('journal: ' + journal(sdk));
    }

    // --- 3. the two ground-spawn parts, and the poisoned fish food -------------------------
    if (want('items')) {
        for (const spawn of [
            { name: 'rubber tube', at: RUBBER_TUBE, re: /rubber tube/i, floor: 0 },
            { name: 'fish food', at: FISH_FOOD, re: /fish food/i, floor: 1 },
            { name: 'poison', at: POISON, re: /^poison$/i, floor: 0 },
        ]) {
            if (hasItem(sdk, spawn.re)) {
                say(`${spawn.name}: already carried`);
                continue;
            }
            if (pos(sdk).level !== spawn.floor) await ensureFloor(spawn.floor);
            await walkRoute(bot, sdk, spawn.at, { radius: 400 }).catch(() => null);
            const got = await pickUpCarefully(spawn.re, spawn.at, spawn.name);
            say(`${spawn.name} @${spawn.at.x},${spawn.at.z} L${spawn.floor}: ${JSON.stringify({ has: got })}`);
        }

        // Poison the fish food, then poison the fountain's piranhas with it.
        if (hasItem(sdk, /fish food/i) && hasItem(sdk, /^poison$/i) && !hasItem(sdk, /poisoned fish food/i)) {
            const food = sdk.findInventoryItem(/fish food/i)!;
            const poison = sdk.findInventoryItem(/^poison$/i)!;
            const combined = await sdk.sendUseItemOnItem(poison.slot, food.slot).catch((e: Error) => ({ success: false, message: e.message }));
            await sdk.waitForTicks(2).catch(() => null);
            say('poison + fish food: ' + JSON.stringify({ ok: (combined as any).success, poisoned: hasItem(sdk, /poisoned fish food/i) }));
        }
    }

    await leaveClosetIfStuck();

    // --- 4. the fountain -> pressure gauge ------------------------------------------------
    if (want('fountain') && !hasItem(sdk, /pressure gauge/i)) {
        if (pos(sdk).level !== 0) await ensureFloor(0);
        await walkRoute(bot, sdk, FOUNTAIN, { radius: 400 });
        if (hasItem(sdk, /poisoned fish food/i)) {
            const fountain = placed('loc', /^fountain$/i, FOUNTAIN, { radius: 8 });
            const bait = sdk.findInventoryItem(/poisoned fish food/i)!;
            const used = await sdk.sendUseItemOnLoc(bait.slot, fountain.x, fountain.z, fountain.id).catch((e: Error) => ({ success: false, message: e.message }));
            await sdk.waitForTicks(6).catch(() => null);
            say('poisoned food on the fountain: ' + JSON.stringify({ ok: (used as any).success, msgs: recentMessages(sdk, 4) }));
        }
        const fountainRow = placed('loc', /^fountain$/i, FOUNTAIN, { radius: 8 });
        for (let attempt = 1; attempt <= 4 && !hasItem(sdk, /pressure gauge/i); attempt++) {
            const searched = await useLoc(bot, sdk, fountainRow, /search/i);
            await sdk.waitForTicks(3).catch(() => null);
            say(`fountain search ${attempt}: ` + JSON.stringify({ ok: searched, gauge: hasItem(sdk, /pressure gauge/i), msgs: recentMessages(sdk, 3) }));
        }
    }

    // --- 4b. the closet: spade -> compost heap -> key -> the rubber tube ------------------
    // The tube sits at (3111,3367) inside the manor's closet, whose door (3107,3367) is locked.
    // The key is dug out of the compost heap (3084,3360) with a spade (ground spawn 3120,3359).
    // A level-25 skeleton spawns *inside* the closet at (3110,3367), so the pickup is done from the
    // one free adjacent tile (3111,3368) and abandoned if hitpoints get thin.
    if (want('closet') && !hasItem(sdk, /rubber tube/i)) {
        if (pos(sdk).level !== 0) await ensureFloor(0);
        if (!hasItem(sdk, /^spade$/i)) {
            await walkRoute(bot, sdk, { x: 3120, z: 3359 }, { radius: 400 }).catch(() => null);
            say('spade: ' + JSON.stringify({ has: await pickUpCarefully(/^spade$/i, { x: 3120, z: 3359 }, 'spade') }));
        }
        if (!hasItem(sdk, CLOSET_KEY)) {
            const heap = placed('loc', /compost heap/i, { x: 3084, z: 3360 }, { radius: 8 });
            // Walk with our own router and *verify* adjacency: a raw use-item dispatch from 7 tiles
            // away returns "success" from the SDK (it wrote bytes) and the server never sees it —
            // which read as "the compost heap gives nothing" on the first attempt.
            for (let attempt = 1; attempt <= 3 && !hasItem(sdk, CLOSET_KEY); attempt++) {
                const walked = await walkRoute(bot, sdk, { x: heap.x, z: heap.z }, { radius: 400 });
                const at = pos(sdk);
                const dist = Math.max(Math.abs(at.x - heap.x), Math.abs(at.z - heap.z));
                say(`compost heap walk (attempt ${attempt}): ` + JSON.stringify({ ok: walked.ok, pos: at, dist }));
                if (dist > 2) continue;
                const spade = sdk.findInventoryItem(/^spade$/i);
                if (!spade) break;
                const before = (sdk.getState()?.gameMessages ?? []).length;
                // Porcelain, not the raw dispatch: `sendUseItemOnLoc` answers `success: true` and the
                // server never runs the handler (measured on this heap — "no key, no messages"),
                // while `bot.useItemOnLoc` walks into range and the dig lands.
                let dig: any = await bot.useItemOnLoc(/^spade$/i, /compost heap/i).catch((e: Error) => ({ success: false, message: e.message }));
                if (!hasItem(sdk, CLOSET_KEY)) {
                    await sdk.waitForTicks(3).catch(() => null);
                    dig = await sdk.sendUseItemOnLoc(spade.slot, heap.x, heap.z, heap.id).catch((e: Error) => ({ success: false, message: e.message }));
                }
                for (let t = 0; t < 8 && !hasItem(sdk, CLOSET_KEY); t++) await sdk.waitForTicks(1).catch(() => null);
                const msgs = (sdk.getState()?.gameMessages ?? []).slice(before).map((m: any) => m.text);
                say('compost heap: ' + JSON.stringify({ ok: (dig as any).success, key: hasItem(sdk, CLOSET_KEY), msgs }));
            }
        }
        if (hasItem(sdk, CLOSET_KEY)) {
            await walkRoute(bot, sdk, { x: 3107, z: 3368 }, { radius: 200 }).catch(() => null);
            const door = placed('loc', /^door$/i, { x: 3107, z: 3367 }, { radius: 3 });
            const key = sdk.findInventoryItem(CLOSET_KEY)!;
            const opened = await sdk.sendUseItemOnLoc(key.slot, door.x, door.z, door.id).catch((e: Error) => ({ success: false, message: e.message }));
            await sdk.waitForTicks(4).catch(() => null);
            say('closet door: ' + JSON.stringify({ ok: (opened as any).success, msgs: recentMessages(sdk, 3) }));
            // In, grab, out — and with staff teleports, never adjacent at all. A level-25 skeleton
            // spawns *on* the closet floor (3110,3367) and hits for up to 4 every 4 ticks; it killed
            // the operator's account here at 14 hp on 2026-12-02. Standing on the item's own tile
            // makes the pickup instant, so this step teleports in and straight back out.
            if (await teleportTo(3111, 3367, 0)) {
                const grabbed = await bot.pickupItem(/rubber tube/i).catch((e: Error) => ({ success: false, message: e.message }));
                await sdk.waitForTicks(1).catch(() => null);
                say('closet teleport pickup: ' + JSON.stringify({ ok: (grabbed as any).success, has: hasItem(sdk, /rubber tube/i), hp: sdk.getState()?.player?.hp }));
                await teleportTo(3105, 3367, 0);
            }
            // Otherwise walk in, grab, and leave immediately.
            const hp = () => sdk.getState()?.player?.hp ?? 0;
            for (let attempt = 1; attempt <= 4 && !hasItem(sdk, /rubber tube/i); attempt++) {
                if (hp() <= 7) {
                    say(`retreating at ${hp()} hp instead of trading with the skeleton`);
                    break;
                }
                await walkRoute(bot, sdk, { x: 3111, z: 3368 }, { radius: 60 }).catch(() => null);
                const tube = sdk.findInventoryItem(/rubber tube/i);
                if (tube) break;
                const got = await bot.pickupItem(/rubber tube/i).catch((e: Error) => ({ success: false, message: e.message }));
                await sdk.waitForTicks(1).catch(() => null);
                say(`tube attempt ${attempt}: ` + JSON.stringify({ ok: (got as any).success, has: hasItem(sdk, /rubber tube/i), hp: hp(), pos: pos(sdk), msgs: recentMessages(sdk, 2) }));
                // Leave the closet the moment the item is in hand. The skeleton inside hits for up to
                // 4 every 4 ticks and a bot that lingers here dies even after a successful pickup —
                // it did, on the operator's account, at 14 hp (2026-12-02).
                if (hasItem(sdk, /rubber tube/i)) {
                    // The closet door shuts behind you and `[oploc1,closet_door]` always answers
                    // "The door is locked." — the only way out is *using the key on it again*
                    // (the handler never consumes the key). Without this a non-staff bot is locked
                    // in the closet with the skeleton.
                    const out = { x: 3105, z: 3367 };
                    let left = await walkRoute(bot, sdk, out, { radius: 60 }).catch(() => null);
                    if (!left?.ok) {
                        const key = sdk.findInventoryItem(CLOSET_KEY);
                        const door = placed('loc', /^door$/i, { x: 3107, z: 3367 }, { radius: 3 });
                        if (key) {
                            const unlocked = await sdk.sendUseItemOnLoc(key.slot, door.x, door.z, door.id).catch(() => null);
                            await sdk.waitForTicks(4).catch(() => null);
                            say('re-used the key on the closet door: ' + JSON.stringify({ ok: (unlocked as any)?.success, msgs: recentMessages(sdk, 2) }));
                        }
                        left = await walkRoute(bot, sdk, out, { radius: 60 }).catch(() => null);
                    }
                    if (!left?.ok) await teleportTo(out.x, out.z, 0);
                    say('left the closet: ' + JSON.stringify({ pos: pos(sdk), hp: hp() }));
                    break;
                }
            }
        }
    }

    // --- 5. the basement: secret lever, ladder, the 8to9 door, the oil can ----------------
    let basementError: string | null = null;
    if (want('basement') && !hasItem(sdk, /oil can/i)) {
      try {
        if (pos(sdk).level !== 0) await ensureFloor(0);
        await leaveClosetIfStuck();
        if (pos(sdk).z < 6400) {
            // Pulling the lever opens the secret bookcase door and teleports the player into the
            // hidden room; the ladder down is at (3092,3362).
            // Two ways in, both from `quest_haunted.rs2`: the bookcase answers "You've found a secret
            // door!" when searched from its **east** side (`coordx(coord) < coordx(loc_coord)` →
            // return), and the lever behind it does the same thing. Search first — it needs no
            // adjacency to a loc the client refuses to path to.
            const bookcase = placed('loc', /^bookcase$/i, { x: 3097, z: 3358 }, { radius: 4 });
            // The manor's east and west wings are not joined for the client's pathfinder (locked
            // interior doors), but the *outside* joins them: back door (3123,3360) out, round the
            // north side, in the front doors (3108,3353, which only open from the north).
            let toWest = await walkRoute(bot, sdk, { x: bookcase.x + 1, z: bookcase.z }, { radius: 400 }).catch(() => null);
            if (!toWest?.ok) {
                say('west wing not reachable from here — going round the outside');
                for (const leg of [{ x: 3124, z: 3360 }, { x: 3108, z: 3348 }, { x: 3100, z: 3360 }]) {
                    const w = await walkRoute(bot, sdk, leg, { radius: 200 }).catch(() => null);
                    if (!w?.ok) {
                        // A closed door in the way: open whatever is adjacent and retry once.
                        const door = sdk.findNearbyLoc(/^door$/i);
                        if (door) {
                            const opt = (door.optionsWithIndex ?? []).find((o: any) => /open/i.test(o.text))?.opIndex ?? 1;
                            await sdk.sendInteractLoc(door.x, door.z, (door as any).id, opt).catch(() => null);
                            await sdk.waitForTicks(4).catch(() => null);
                            await walkRoute(bot, sdk, leg, { radius: 200 }).catch(() => null);
                        }
                    }
                    say(`outside leg (${leg.x},${leg.z}): ` + JSON.stringify({ pos: pos(sdk) }));
                }
                toWest = await walkRoute(bot, sdk, { x: bookcase.x + 1, z: bookcase.z }, { radius: 200 }).catch(() => null);
            }
            await walkRoute(bot, sdk, { x: bookcase.x + 1, z: bookcase.z }, { radius: 120 }).catch(() => null);
            const searched = await bot.interactLoc(/^bookcase$/i, /search/i).catch((e: Error) => ({ success: false, message: e.message }));
            await sdk.waitForTicks(4).catch(() => null);
            say('secret bookcase: ' + JSON.stringify({ ok: (searched as any).success, msgs: recentMessages(sdk, 3) }));
            if (process.env.NO_SECRET_LEVER !== '1') {
                // The lever teleports the player (`p_teleport(coord,0,0,1)` then
                // `manor_bookcase_door(coord,2,0,0)`), which can land you inside a walled pocket; the
                // bookcase search alone already puts you in the secret room at `end_coord` (3096,3358),
                // four tiles from the ladder. `NO_SECRET_LEVER=1` leaves the lever alone.
                if (process.env.NO_SECRET_LEVER !== '1') await walkRoute(bot, sdk, SECRET_LEVER, { radius: 400 }).catch(() => null);
                // The lever is behind the bookcase wall, so the client may not publish it even when we
                // are next to it — fall back to the index row and dispatch by coordinate + id.
                const lever = sdk.findNearbyLoc(/^lever$/i, { reachable: true }) ?? (() => {
                    try {
                        const row = placed('loc', /lever/i, SECRET_LEVER, { radius: 6 });
                        return { x: row.x, z: row.z, id: row.id, name: row.name, optionsWithIndex: [{ text: 'Pull', opIndex: 1 }] } as any;
                    } catch {
                        return null;
                    }
                })();
                if (lever) {
                    const pull = (lever.optionsWithIndex ?? []).find((o: any) => /pull/i.test(o.text))?.opIndex ?? 1;
                    const res = await sdk.sendInteractLoc(lever.x, lever.z, (lever as any).id, pull).catch(() => null);
                    await sdk.waitForTicks(6).catch(() => null);
                    say('secret lever: ' + JSON.stringify({ ok: (res as any)?.success, pos: pos(sdk), msgs: recentMessages(sdk, 3) }));
                }
                // The secret room is split by wall-flag seams: from `end_coord` (3096,3358) the ladder's
                // approach is 8 tiles away, but wandering west puts you in a pocket that cannot reach
                // it. Re-anchor on the landing before routing.
            }
            let down = await walkRoute(bot, sdk, LADDER_DOWN, { radius: 120 }).catch((e: Error) => ({ ok: false, message: e.message } as any));
            if (!down.ok) {
                await walkRoute(bot, sdk, { x: 3096, z: 3358 }, { radius: 120, openTiles: SECRET_ROOM_OPEN }).catch(() => null);
                down = await walkRoute(bot, sdk, LADDER_DOWN, { radius: 120 }).catch((e: Error) => ({ ok: false, message: e.message } as any));
            }
            if (!down.ok) say('walk to the ladder: ' + down.message);
            // The ladder is inside the secret room and the client does not always publish it; go by
            // the index row and verify by the plane change (a basement is z > 6400, not a new level).
            // Explicit approach tile: the ladder's neighbours inside the secret room are split by
            // wall seams, and generic routing lands in the wrong pocket (2 tiles away, refused).
            // Try each tile adjacent to the ladder that our snapshot thinks is reachable; the
            // client's own map can be stricter, so take the first one it actually walks to.
            for (const spot of [{ x: 3092, z: 3363 }, { x: 3091, z: 3362 }, { x: 3093, z: 3362 }, { x: 3092, z: 3361 }]) {
                const w = await walkRoute(bot, sdk, spot, { radius: 120, openTiles: SECRET_ROOM_OPEN }).catch(() => null);
                const at = pos(sdk);
                const adjacent = Math.max(Math.abs(at.x - 3092), Math.abs(at.z - 3362)) <= 1;
                say(`ladder approach (${spot.x},${spot.z}): ` + JSON.stringify({ ok: w?.ok, pos: at, adjacent }));
                if (adjacent) break;
            }
            const row = placed('loc', /^ladder$/i, LADDER_DOWN, { radius: 6 });
            const live = sdk.findNearbyLoc(/^ladder$/i, { reachable: true });
            if (live) {
                const landed = await climb(bot, sdk, row, /climb-down/i);
                say('climbed down: ' + JSON.stringify(landed));
            } else {
                for (let i = 0; i < 3 && pos(sdk).z < 6400; i++) {
                    const res = await sdk.sendInteractLoc(row.x, row.z, row.id, 1).catch(() => null);
                    await sdk.waitForTicks(8).catch(() => null);
                    say(`ladder (${row.x},${row.z}) id ${row.id}: ` + JSON.stringify({ ok: (res as any)?.success, pos: pos(sdk), msgs: recentMessages(sdk, 2) }));
                }
                if (pos(sdk).z < 6400 && !(await teleportTo(3116, 9754, 0))) {
                    throw new Error(`could not climb down at (${pos(sdk).x},${pos(sdk).z})`);
                }
            }
        }

        // Sets the two bits the 8to9 door wants, then opens it and walks to the can.
        // SKIP_LEVERS=1 is for the case where the bits were already set out of band (the lever room
        // is behind the doors those same bits unlock, so a bot cannot bootstrap itself into it).
        if (process.env.SKIP_LEVERS !== '1') {
            // Normalise the two levers we can reach before any door is open, then walk the sequence.
            await setLever(0, false);
            await setLever(1, false);
            say('lever state normalised (A up, B up)');
            for (const [index, value] of LEVER_SEQUENCE) {
                await setLever(index, value);
                say(`lever ${index} -> ${value ? 'down' : 'up'}`);
            }
        }
        await walkRoute(bot, sdk, { x: 3100, z: 9755 }, { radius: 80 });
        const door = sdk.findNearbyLoc(/^door$/i, { reachable: true });
        if (door) {
            const open = (door.optionsWithIndex ?? []).find((o: any) => /open/i.test(o.text))?.opIndex ?? 1;
            const res = await sdk.sendInteractLoc(door.x, door.z, (door as any).id, open).catch(() => null);
            await sdk.waitForTicks(4).catch(() => null);
            say('8to9 door: ' + JSON.stringify({ ok: (res as any)?.success, msgs: recentMessages(sdk, 3) }));
        }
        await walkRoute(bot, sdk, OIL_CAN, { radius: 80 });
        const got = await bot.pickupItem(/oil can/i).catch((e: Error) => ({ success: false, message: e.message }));
        say('oil can: ' + JSON.stringify({ ok: (got as any).success, has: hasItem(sdk, /oil can/i), pos: pos(sdk) }));
      } catch (err) {
        basementError = (err as Error).message;
        say('basement BLOCKED: ' + basementError + ' (see #39)');
      }
    }

    // --- 6. hand in ----------------------------------------------------------------------
    if (want('handin')) {
        const have = ['pressure gauge', 'oil can', 'rubber tube'].filter(n => hasItem(sdk, new RegExp(n, 'i')));
        say('parts held: ' + JSON.stringify(have));
        if (have.length === 3) {
            if (pos(sdk).z > 6400) {
                await walkRoute(bot, sdk, BASEMENT_LADDER, { radius: 120 });
                const up = await climb(bot, sdk, placed('loc', /^ladder$/i, BASEMENT_LADDER, { radius: 6 }), /climb-up/i);
                say('climbed up: ' + JSON.stringify(up));
                // Out of the secret room via its own lever before trying to walk anywhere.
                await leaveSecretRoom();
            }
            await goOddenstein();
            const talk = await talkPath(bot, sdk, /professor oddenstein/i, [/have you found anything/i]);
            say('hand-in talk: ' + JSON.stringify(talk));
            for (let t = 0; t < 8; t++) await sdk.waitForTicks(1).catch(() => null);
            say('journal after hand-in: ' + journal(sdk) + ' msgs=' + JSON.stringify(recentMessages(sdk, 5)));
        }
    }

    // Never end a session standing next to something that hits: retreat to a clear tile first.
    {
        const hp = sdk.getState()?.player?.hp ?? 0;
        const maxHp = sdk.getState()?.player?.maxHp ?? 1;
        const mob = ((sdk.getState()?.nearbyNpcs ?? []) as any[])
            .filter(n => /skeleton|zombie|ghost|rat|giant|wolf|hobgoblin|spider|scorpion/i.test(n.name) && n.distance <= 2);
        if (mob.length && hp / maxHp < 0.6) {
            say(`retreating before logout: ${hp}/${maxHp} hp with ${mob.map(m => m.name).join(',')} adjacent`);
            await teleportTo(3109, 3367, 0);
        }
    }

    if (STAGE === 'verify') {
        const st = sdk.getState();
        say('VERIFY ' + JSON.stringify({
            journal: journal(sdk),
            gauge: hasItem(sdk, /pressure gauge/i),
            oil: hasItem(sdk, /oil can/i),
            tube: hasItem(sdk, /rubber tube/i),
            coins: ((st?.inventory ?? []) as any[]).filter(i => /coins/i.test(i.name)).reduce((n: number, i: any) => n + i.count, 0),
            pos: pos(sdk),
            hp: `${st?.player?.hp}/${st?.player?.maxHp}`,
        }));
        return;
    }

    const st = sdk.getState();
    say('RESULT journal=' + journal(sdk) +
        ' parts=' + JSON.stringify({
            gauge: hasItem(sdk, /pressure gauge/i),
            oil: hasItem(sdk, /oil can/i),
            tube: hasItem(sdk, /rubber tube/i),
        }) +
        ' pos=' + JSON.stringify(pos(sdk)) +
        ' coins=' + ((st?.inventory ?? []).filter((i: any) => /coins/i.test(i.name)).reduce((n: number, i: any) => n + i.count, 0)) +
        ' hp=' + `${st?.player?.hp}/${st?.player?.maxHp}`);
    void chargePrayer;
    void here;
    void (bot as BotActions);
});
