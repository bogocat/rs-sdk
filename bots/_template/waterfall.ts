// Waterfall Quest, instrumented stage by stage (issue #15).
//
//   STAGE=start|raft|readbook|golrie|escape bash scripts/batch.sh <bot> waterfall.ts
//
// The repo's rule is instrument before you program: this runs one stage, prints what the world
// actually contains at each step (position, nearby locs, journal), and stops. Once a stage is
// understood the same code path becomes the real quest program.
//
// Stage map (docs/HERO-QUESTS.md, from server/content/scripts/quests/quest_waterfall):
//   1 start   Almera (2522,3498), p_choice2 option 2
//   2 island  be inside zone 0_39_54 (14,20)-(18,25) = x 2510-2514, z 3476-3481, talk Hudon
//   3 book    Search the bookcase at (2520,3426) L1, then read Book on Baxtorian
//   pebble    STAGE=golrie: cellar ladder (2533,3155) Climb-down -> crate (2548,9565) large key
//             -> gate (2515,9575) -> Golrie (2515,9581) -> Glarial's pebble

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import type { BotActions } from '../../sdk/actions';
import type { BotSDK } from '../../sdk/index';
import { findRoute, neighbours } from '../../scripts/lib/route';
import { eatUp, stayAlive, survey } from './survival';
import {
    climb,
    countItem,
    messagesSince,
    hasItem,
    liveLocAt,
    placed,
    questState,
    recentMessages,
    talkThrough,
    useLoc,
    waitForNpc,
    walkRoute,
} from './quest-lib';

const STAGE = process.env.STAGE ?? 'start';
const ALMERA = { x: 2522, z: 3498 };
/** Zone 0_39_54 (14,20)-(18,25) — Hudon cannot hear you outside it. */
const ZONE = { x1: 2510, z1: 3476, x2: 2514, z2: 3481 };
const ROCK = { x: 2512, z: 3468 };
const BOOKCASE = { x: 2520, z: 3426 };

const pos = (sdk: any) => {
    const p = sdk.getState()?.player;
    return p ? { x: p.worldX, z: p.worldZ, level: p.level } : null;
};
/**
 * The Waterfall ledge is a **pocket**, and getting off it is a door question, not a walking one
 * (#36).
 *
 * `p_teleport(0_39_54_15_7)` — the rope on the dead tree, and the interior door
 * `baxtorian_door_waterfall_quest` — both land on (2511,3463), and that tile has **no steppable
 * neighbour** (`scripts/lib/route.ts neighbours()` returns nothing; the collision data is the
 * engine's own). So the usual exit, the dead tree's `Climb`, is unreachable from it: its operable
 * tiles are (2512,3464), (2512,3466), (2513,3465), (2511,3465) and none can be walked to.
 *
 * The one op that *is* accepted from the pocket is the ledge door at (2511,3464), and
 * `quest_waterfall.rs2` says what it does:
 *
 *   amulet carried or worn -> p_teleport(0_40_154_15_5) = (2575,9861)  [back inside]
 *   otherwise              -> "the corridor floods" -> p_teleport(fail_coord) = (2527,3413)
 *
 * so the way home is the door *without* Glarial's amulet. Dropping it is recoverable: the tomb is
 * opened with Glarial's **pebble**, not the amulet, and the chest in the tomb hands the amulet back
 * (`glarials_chest_open` search). Measured 2026-12-05 on w06: door -> flood -> (2527,3413).
 */
/** The Waterfall ledge proper: the rope landing, the three ledge doors and the dead tree. */
const onLedge = (p: { x: number; z: number; level: number } | null): boolean =>
    !!p && p.level === 0 && p.z >= 3460 && p.z <= 3472 && p.x >= 2505 && p.x <= 2525;

const ledgeEscape = async (bot: BotActions, sdk: BotSDK): Promise<boolean> => {
    const LEDGE_DOOR = { x: 2511, z: 3464, id: 2010 };
    const here0 = pos(sdk);
    if (!here0) return false;
    const steppable = neighbours(here0.level, here0.x, here0.z);
    const pocket = steppable.length === 0;

    // Not a pocket: the tree's "Climb" is the ordinary way off the ledge and costs 8 hp.
    if (!pocket) {
        const tree = sdk.findNearbyLoc(/dead tree/i, { reachable: true });
        if (!tree) {
            console.log('[wf] ledge: not a pocket and no reachable dead tree: ' + JSON.stringify(here0));
            return false;
        }
        await sdk.sendInteractLoc(tree.x, tree.z, (tree as any).id, 1).catch(() => null);
        await sdk.waitForTicks(20).catch(() => null);
        const end = pos(sdk);
        console.log('[wf] ledge: climbed the dead tree -> ' + JSON.stringify({ pos: end, msgs: recentMessages(sdk, 4) }));
        return !!end && Math.abs(end.z - 3413) <= 25;
    }

    // Pocket. The flood costs 8 hp, so do not start it on a nearly-dead account.
    const p = sdk.getState()?.player;
    if (p && p.hp <= 12) {
        console.log(`[wf] ledge: pocket with ${p.hp}/${p.maxHp} hp — eating first (the flood costs 8)`);
        await eatUp(bot, sdk, 0.7).catch(() => null);
    }

    // The door only floods when the amulet is neither carried nor worn.
    const worn = (sdk.getState()?.equipment ?? []).some((e: any) => /glarial's amulet/i.test(e.name));
    if (worn) {
        await bot.unequipItem(/glarial's amulet/i).catch(() => null);
        await sdk.waitForTicks(2).catch(() => null);
    }
    const held = sdk.findInventoryItem(/glarial's amulet/i);
    if (held) {
        const drop = await sdk.sendDropItem(held.slot).catch(() => null);
        await sdk.waitForTicks(2).catch(() => null);
        console.log('[wf] ledge: dropped Glarial\'s amulet so the door floods instead of going back inside ' +
            JSON.stringify({ ok: (drop as any)?.success, stillHeld: !!sdk.findInventoryItem(/glarial's amulet/i) }));
    }

    const door = await sdk.sendInteractLoc(LEDGE_DOOR.x, LEDGE_DOOR.z, LEDGE_DOOR.id, 1).catch(() => null);
    for (let t = 0; t < 25; t++) {
        await sdk.waitForTicks(1).catch(() => null);
        const now = pos(sdk);
        if (now && (now.z > 6400 || Math.abs(now.x - 2511) > 3 || Math.abs(now.z - 3463) > 3)) break;
    }
    const end = pos(sdk);
    const escaped = !!end && end.z <= 6400 && Math.abs(end.z - 3463) > 3;
    console.log('[wf] ledge: pocket door ' + JSON.stringify({
        pocket, steppable: steppable.length, ok: (door as any)?.success, pos: end, escaped, msgs: recentMessages(sdk, 5)
    }));
    return escaped;
};

const dump = (sdk: any, label: string) => {
    const st = sdk.getState();
    console.log(
        `[wf] ${label} ` +
            JSON.stringify({
                pos: pos(sdk),
                inv: (st?.inventory ?? []).map((i: any) => i.name),
                journal: (st?.quests ?? []).find((q: any) => /waterfall/i.test(q.name))?.status ?? 'unknown',
                npcs: (st?.nearbyNpcs ?? []).slice(0, 6).map((n: any) => `${n.name}@${n.x},${n.z}`),
                locs: (st?.nearbyLocs ?? []).slice(0, 8).map((l: any) => `${l.name}@${l.x},${l.z}${l.optionsWithIndex?.length ? '[' + l.optionsWithIndex.map((o: any) => o.text).join('/') + ']' : ''}`),
            })
    );
};

/**
 * Get to the ground floor before routing anywhere.
 *
 * `findRoute` (and the client) route per-plane: a bot on L1 aiming at a shop, a ladder or a raft
 * gets "no walkable route ... level 1" and every downstream stage fails. The bookcase in Hadley's
 * house is upstairs, so the natural order (book, then shops) walks straight into this.
 */
/**
 * Put Protect from Melee up if the account can, and say how long it buys.
 *
 * `npc_combat_melee.rs2:44-46` sets incoming melee damage to **0** while it is active, and every
 * mob in the two dungeons this quest uses is melee. Needs Prayer 43; The Restless Ghost gives 47.
 * Measured drain is 0.83 s per point, so 47 points is ~39 s of cover — longer than any crossing
 * here. It never throws: a bot that cannot pray has the HP guard as a fallback, and failing a stage
 * because prayer was unavailable would be worse than the risk it mitigates.
 */
async function protectMe(bot: BotActions, sdk: BotSDK): Promise<boolean> {
    if (process.env.PRAY === '0') return false;
    const base = sdk.getSkill('Prayer')?.baseLevel ?? 1;
    const points = sdk.getPrayerState()?.prayerPoints ?? 0;
    if (base < 43) {
        console.log(`[wf] no Protect from Melee (Prayer ${base} < 43) — relying on the HP guard`);
        return false;
    }
    if (points < 5) {
        console.log(`[wf] prayer points ${points}/${base} — charge at an altar first (STAGE=pray)`);
        return false;
    }
    const res = await bot.activatePrayer('protect_from_melee').catch((e: Error) => ({ success: false, message: e.message }));
    await sdk.waitForTicks(2).catch(() => null);
    const active = (sdk.getPrayerState()?.activePrayers ?? [])[14] === true;
    console.log(`[wf] protect from melee: ${JSON.stringify({ ok: (res as any).success, active, points })} ` +
        `~${Math.round(points * 0.83)}s of cover`);
    return active;
}

async function toGroundFloor(bot: BotActions, sdk: BotSDK): Promise<void> {
    for (let down = 0; down < 3 && (sdk.getState()?.player?.level ?? 0) > 0; down++) {
        const stairs = sdk.findNearbyLoc(/staircase|stairs|ladder/i, { reachable: true });
        if (!stairs) break;
        const opt = (stairs.optionsWithIndex ?? []).find((o: any) => /climb-down/i.test(o.text))?.opIndex ?? 1;
        const res = await sdk.sendInteractLoc(stairs.x, stairs.z, (stairs as any).id, opt).catch(() => null);
        await sdk.waitForTicks(6).catch(() => null);
        console.log('[wf] to ground floor: ' + JSON.stringify({ loc: stairs.name, ok: (res as any)?.success, level: sdk.getState()?.player?.level }));
    }
}

await runScript(async ({ bot, sdk }) => {
    if (!sdk.getState()?.inGame) throw new Error('not in game');
    const lifeId0 = sdk.getState()?.player?.lifeId;

    // --- a rope, if we do not have one (ground spawn, free) -------------------------------
    const hasRope = () => !!sdk.findInventoryItem(/^rope$/i);

    /**
     * Rope is required *before* boarding the raft: the island is a peninsula and the only way
     * back over the river is throwing the rope at the crossing rock (2512,3468), which needs the
     * player inside zone 0_39_54 (14,20)-(18,25). The map-placed "Rope" objects the index lists
     * are scenery with no ops — they are not pickable — so buy one. [lathas_shopkeeper] is the
     * nearest trade NPC (2514,3385); the Khazard general store (2641,3171) stocks 30.
     */
    async function ensureRope(): Promise<boolean> {
        if (hasRope()) return true;
        const shops = [
            { name: /shop keeper/i, x: 2514, z: 3385 },
            { name: /shop keeper/i, x: 2641, z: 3171 },
        ];
        for (const shop of shops) {
            await bot.walkTo(shop.x, shop.z, 3, { timeout: 180_000 }).catch(() => null);
            const keeper = sdk.findNearbyNpc(/shop keeper|shopkeeper|bolkoy|yrsa/i, { reachable: true });
            if (!keeper) {
                console.log(`[wf] no shopkeeper near ${shop.x},${shop.z}`);
                continue;
            }
            const open = await bot.openShop(keeper).catch((e: Error) => ({ success: false, message: e.message }));
            console.log(`[wf] shop ${keeper.name}@${shop.x},${shop.z}: ` + JSON.stringify(open));
            if (!open.success) continue;
            const stock = (sdk.getState() as any)?.shop?.items?.map((i: any) => i.name).slice(0, 12);
            console.log('[wf] stock: ' + JSON.stringify(stock));
            const bought = await bot.buyFromShop(/^rope$/i, 1).catch((e: Error) => ({ success: false, message: e.message }));
            console.log('[wf] buy rope: ' + JSON.stringify(bought));
            await bot.closeShop().catch(() => null);
            if (hasRope()) return true;
        }
        return hasRope();
    }

    if (STAGE === 'start') {
        await bot.walkTo(ALMERA.x, ALMERA.z, 3, { timeout: 150_000 });
        dump(sdk, 'at-almera');
        const almera = sdk.findNearbyNpc(/almera/i, { reachable: true });
        if (!almera) throw new Error('Almera not found near (2522,3498)');
        const talk = await bot.talkTo(almera);
        console.log('[wf] talk: ' + JSON.stringify(talk));
        // p_choice2 → "How can I help?" is option 2.
        for (let page = 0; page < 8; page++) {
            const dlg = sdk.getDialog();
            if (!dlg?.isOpen) break;
            console.log('[wf] page ' + JSON.stringify(dlg.options.map((o: any) => `${o.index}:${o.text.trim()}`)));
            const help = dlg.options.find((o: any) => /help/i.test(o.text));
            const cont = dlg.options.find((o: any) => /continue|click here/i.test(o.text));
            if (help) await sdk.sendClickDialog(help.index).catch(() => null);
            else if (cont) await sdk.sendClickDialog(cont.index).catch(() => null);
            else await sdk.sendClickDialog(dlg.options[0]?.index ?? 0).catch(() => null);
            await sdk.waitForTicks(4).catch(() => null);
        }
        await bot.closeInterface().catch(() => null);
        dump(sdk, 'after-almera');

        // Walk into the zone and try the rope on the rock.
        await bot.walkTo(Math.floor((ZONE.x1 + ZONE.x2) / 2), ZONE.z2 - 1, 0, { timeout: 90_000 }).catch(() => null);
        dump(sdk, 'in-zone');
        const rock = sdk.findNearbyLoc(/^rock$/i);
        console.log('[wf] rock: ' + JSON.stringify(rock ? { x: rock.x, z: rock.z, opts: rock.optionsWithIndex?.map((o: any) => o.text) } : null));
        if (rock && hasRope()) {
            const use = await bot.useItemOnLoc(/^rope$/i, rock).catch((e: Error) => ({ success: false, message: e.message }));
            console.log('[wf] rope-on-rock: ' + JSON.stringify(use));
            await sdk.waitForTicks(10).catch(() => null);
            dump(sdk, 'after-rope');
        }

        // If we ended up in the zone, talk to Hudon.
        const hudon = sdk.findNearbyNpc(/hudon/i);
        if (hudon) {
            const t = await bot.talkTo(hudon).catch((e: Error) => ({ success: false, message: e.message }));
            console.log('[wf] hudon talk: ' + JSON.stringify(t));
            for (let page = 0; page < 10; page++) {
                const dlg = sdk.getDialog();
                if (!dlg?.isOpen) break;
                console.log('[wf] hdlg ' + JSON.stringify(dlg.options.map((o: any) => `${o.index}:${o.text.trim()}`)));
                const pick = dlg.options.find((o: any) => /help|mum|mother|mus/i.test(o.text)) ?? dlg.options.find((o: any) => /continue|click here/i.test(o.text)) ?? dlg.options[0];
                if (pick) await sdk.sendClickDialog(pick.index).catch(() => null);
                await sdk.waitForTicks(4).catch(() => null);
            }
            await bot.closeInterface().catch(() => null);
            dump(sdk, 'after-hudon');
        }
    }

    if (STAGE === 'raft' || STAGE === 'prep') {
        // The rope is best-effort and only needed for the *old* crossing route (rope on the
        // rock, then on the dead tree). It is NOT needed to advance the quest: the raft is a
        // one-way teleport that force-runs the Hudon dialogue, and the way off the island is
        // the crossing rock's "Swim to" (fail coord = mainland, 8 damage). Blocking on a rope
        // that costs 25 gp a bot may not have stopped this stage dead on 2026-11-30.
        const got = await ensureRope();
        console.log('[wf] rope ready: ' + got + (got ? '' : ' (continuing without one)'));
        if (STAGE === 'prep') {
            dump(sdk, 'prep-done');
            const out = await sdk.sendClickComponent(2458);
            console.log('[wf] logout: ' + JSON.stringify(out));
            return;
        }
    }

    if (STAGE === 'raft') {
        // `[oploc1,lograft_waterfall_quest]` teleports the player to 0_39_54_16_25 = (2512,3481)
        // — the island, inside Hudon's zone — and, at stage 1, force-runs the Hudon dialogue.
        await bot.walkTo(2509, 3493, 2, { timeout: 150_000 });
        dump(sdk, 'at-raft');
        const board = await bot.interactLoc(/log raft/i, /board/i).catch((e: Error) => ({ success: false, message: e.message }));
        console.log('[wf] board raft: ' + JSON.stringify(board));
        await sdk.waitForTicks(20).catch(() => null);
        dump(sdk, 'after-raft');

        // Hudon must be talked to *from the zone*. `talkTo` walks adjacent, which is z=3484 —
        // outside the zone — so dispatch the interaction in place instead.
        const hudonHere = sdk.findNearbyNpc(/hudon/i);
        if (hudonHere) {
            const res = await sdk.sendInteractNpc(hudonHere.index, 1);
            console.log('[wf] hudon from zone: ' + JSON.stringify(res));
            await sdk.waitForCondition((s: any) => s.dialog?.isOpen, 6000).catch(() => null);
        }
        for (let page = 0; page < 20; page++) {
            const dlg = sdk.getDialog();
            if (!dlg?.isOpen) break;
            console.log('[wf] rdlg ' + JSON.stringify(dlg.options.map((o: any) => `${o.index}:${o.text.trim()}`)));
            const pick = dlg.options.find((o: any) => /continue|click here/i.test(o.text)) ?? dlg.options[0];
            if (pick) await sdk.sendClickDialog(pick.index).catch(() => null);
            await sdk.waitForTicks(4).catch(() => null);
        }
        await bot.closeInterface().catch(() => null);
        dump(sdk, 'after-raft-dialog');

        // From the island: rope on the crossing rock. **Only when asked** (`RAFT_CROSS=1`): the
        // throw force-moves the player onto the rock, which is a sealed pocket — from there no
        // route exists to anywhere, so a `raft` stage that also crossed stranded w19 and cost the
        // whole remaining chain (2026-11-30). Cross in `STAGE=enter`, which throws from exactly 8
        // tiles south and continues to the tree and the ledge.
        const rock = process.env.RAFT_CROSS === '1' ? sdk.findNearbyLoc(/^rock$/i) : null;
        console.log('[wf] rock: ' + JSON.stringify(rock ? { x: rock.x, z: rock.z } : null));
        if (rock && hasRope()) {
            // The rope is *thrown*: the server's handler force-walks the player to 8 tiles south
            // of the rock itself (`forcewalk2(movecoord($rock_coord,0,0,8))`), so walking adjacent
            // is impossible (the river is unroutable) and `bot.useItemOnLoc` correctly refuses.
            // Dispatch the op from where we stand — 8 tiles south of the rock, inside the zone.
            // Stand exactly 8 tiles south of the rock: the handler force-walks the player there
            // itself, and a longer throw is refused.
            await bot.walkTo(rock.x, rock.z + 8, 0, { timeout: 60_000 }).catch(() => null);
            console.log('[wf] throw-from: ' + JSON.stringify(pos(sdk)));
            const rope = sdk.findInventoryItem(/^rope$/i)!;
            const use = await sdk.sendUseItemOnLoc(rope.slot, rock.x, rock.z, (rock as any).id ?? 1996);
            console.log('[wf] throw rope: ' + JSON.stringify(use));
            await sdk.waitForTicks(20).catch(() => null);
            dump(sdk, 'after-rope');
        }
    }

    if (STAGE === 'gnome') {
        // Steps 6-8, CORRECTED (2026-11-30.4). The hollowed rock `gnome_caveentrance#194` (2408,3417)
        // is NOT how you reach Golrie: it is inside the Tree Gnome Village hedge maze, and the
        // maze's interior has **no walkable adjacency to the open world at all** (10,869-tile
        // sealed region, verified tile-by-tile against the live server's own /api/exportCollision
        // — the bundled snapshot and the local world differ on six tiles, none of them here).
        //
        // That is what three sessions of probe tiles were actually telling us: there was nothing
        // to find by walking. `scripts/route.ts` answers the same question in 150 ms. The real
        // entrance to Golrie's chamber is a plain cellar ladder outside the village; see
        // STAGE=golrie and docs/HERO-QUESTS.md.
        const route = findRoute(
            { x: pos(sdk)!.x, z: pos(sdk)!.z, level: pos(sdk)!.level },
            { x: 2408, z: 3417, level: 0 },
            { radius: 900, preferDir: [-1, 0], explain: true },
        );
        console.log('[wf] rock route: ' + JSON.stringify({
            ok: route.ok,
            reason: route.reason,
            region: route.region && { size: route.region.size, bbox: route.region.bbox },
        }));
        console.log('[wf] the rock is sealed inside the village: run STAGE=golrie instead');
        dump(sdk, 'gnome-verdict');
    }

    if (STAGE === 'golrie') {
        // Steps 6-8: Glarial's pebble comes from Golrie (2515,9581), locked behind a gate
        // (2515,9575) with the key in a crate (2548,9565). The way in is the cellar ladder
        // `ladder_cellar#1754` at (2533,3155): `Climb-down` moves +6400 in z (`ladders.rs2:83-85`)
        // to (2533,9555) — 35 tiles from Golrie, and 0 tiles from a hobgoblin spawn.
        //
        // The chamber is a real combat dungeon: 9 hobgoblins around the ladder and the gate, plus
        // zombies and giant bats by the crate (`bun scripts/world-index.ts '.*' --type npc
        // --near 2520,9570 --radius 45`). A 23-HP account with no food died on the first attempt
        // (2026-11-30), so this program refuses to start without food and keeps `stayAlive` in
        // the loop between objective steps.
        //
        // Requirement: %waterfall_quest >= opened_book (stage 3), or the crate answers "You find
        // nothing of interest" (`quest_waterfall.rs2:315-330`); reading it is STAGE=readbook.
        const LADDER = { x: 2533, z: 3155 };
        const CRATE = { x: 2548, z: 9565 };
        const GATE = { x: 2515, z: 9575 };
        const GOLRIE_AT = { x: 2515, z: 9581 };
        // The crate's reward is `golrie_key_waterfall_quest`, whose *display name is "A key"*
        // (`quest_waterfall/configs/*.obj:17`), not "large key" — only the message says "large".
        // A `/large key/i` test never matched, so the loop re-searched the crate for 12 rounds
        // while the hobgoblins ate the account (w06, 2026-11-30). Match what the pack calls it.
        const KEY = /^a key$|large key/i;

        /** Out of Golrie's chamber: the gate closes behind you, so open it, then climb the ladder. */
        const leaveChamber = async (): Promise<void> => {
            for (let attempt = 0; attempt < 4 && (pos(sdk)?.z ?? 0) > 6400; attempt++) {
                const door = sdk.findNearbyLoc(/door|gate/i, { reachable: true });
                if (door) {
                    const opt = (door.optionsWithIndex ?? []).find((o: any) => /open/i.test(o.text))?.opIndex ?? 1;
                    await sdk.sendInteractLoc(door.x, door.z, (door as any).id, opt).catch(() => null);
                    await sdk.waitForTicks(4).catch(() => null);
                }
                const ladder = sdk.findNearbyLoc(/ladder/i, { reachable: true });
                if (ladder) {
                    const up = (ladder.optionsWithIndex ?? []).find((o: any) => /climb-up/i.test(o.text))?.opIndex ?? 1;
                    await sdk.sendInteractLoc(ladder.x, ladder.z, (ladder as any).id, up).catch(() => null);
                    await sdk.waitForTicks(6).catch(() => null);
                    continue;
                }
                // Still boxed in (gate not passed): walk toward the ladder's side of the room.
                await walkRoute(bot, sdk, { x: 2533, z: 9557 }).catch(() => null);
            }
            console.log('[wf] leaveChamber -> ' + JSON.stringify(pos(sdk)));
        };

        if (!sdk.getState()?.inGame) throw new Error('not in game');
        const startedAt = { lifeId: sdk.getState()?.player?.lifeId, hp: sdk.getState()?.player?.hp };
        const died = () => {
            const p = sdk.getState()?.player;
            return !p || p.isDead || (startedAt.lifeId !== undefined && p.lifeId !== undefined && p.lifeId !== startedAt.lifeId);
        };
        const log = (msg: string) => console.log(`[wf] ${msg}`);

        const start = survey(sdk);
        console.log(`[wf] start hp ${start.hp}/${start.maxHp} food ${start.food} pos ${JSON.stringify(pos(sdk))}`);
        // The chamber killed a 34-HP account repeatedly; a 49-HP one with a real Strength level
        // can fight its way out (`stayAlive` swings below 40%), so the hard stop is capability-
        // dependent rather than absolute.
        if (start.food < 1 && start.maxHp < 40) {
            throw new Error(`no cooked food and only ${start.maxHp} max HP for the hobgoblin chamber; train or fish first`);
        }
        // This is a smash-and-grab, not a fight: 9 hobgoblins (level 28) and zombies live here and
        // a 34-HP account loses that trade. Eat, keep moving, and only swing back below 40% HP.
        const FIGHT_BELOW = Number(process.env.WF_FIGHT_BELOW ?? 0.4);

        // Already in the chamber with the objective in hand (a previous run got the pebble then
        // died / lost its session): leave before doing anything else, or every later step's
        // routing fails with "destination is unreachable — may be underground".
        if ((pos(sdk)?.z ?? 0) > 6400 && hasItem(sdk, /pebble/i)) {
            await leaveChamber();
            dump(sdk, 'left-chamber');
            console.log('[wf] RESULT pebble=true (already held; left the dungeon)');
            return;
        }

        // 1. get underground (routing is per-plane; see `toGroundFloor`).
        await toGroundFloor(bot, sdk);

        if ((pos(sdk)?.z ?? 0) <= 6400) {
            const walk = await walkRoute(bot, sdk, LADDER, { preferDir: [-1, 0] });
            console.log('[wf] walk to cellar ladder: ' + JSON.stringify(walk));
            if (!walk.ok) throw new Error(`cannot reach the cellar ladder from (${pos(sdk)?.x},${pos(sdk)?.z}): ${walk.message}`);
            dump(sdk, 'at-ladder');
            const ladder = sdk.findNearbyLoc(/^ladder$/i, { reachable: true });
            if (!ladder) throw new Error(`no ladder in view at (${pos(sdk)?.x},${pos(sdk)?.z})`);
            const landing = await climb(bot, sdk, { ...ladder, name: ladder.name, debug: '', id: (ladder as any).id, ops: [], type: 'loc', level: 0, extra: 0 } as any, /climb-down/i);
            console.log('[wf] climbed down: ' + JSON.stringify(landing));
            // The landing tile is a hobgoblin spawn: move off it and top HP up.
            await eatUp(bot, sdk, 0.8);
        }
        dump(sdk, 'in-dungeon');

        await protectMe(bot, sdk);

        // 2. objective loop, survival first
        for (let round = 1; round <= 24; round++) {
            if (died()) throw new Error(`died in the chamber (started ${startedAt.hp}/${start.maxHp} HP, ${start.food} food)`);
            if (hasItem(sdk, /pebble/i)) break;
            const now = survey(sdk);
            if (now.frac < FIGHT_BELOW) {
                await stayAlive(bot, sdk, log);
            } else {
                await eatUp(bot, sdk, 0.6);
            }

            // Once through the gate the door closes behind you and the crate is outside the room:
            // walking back there burns 40 legs of exposure while the hobgoblins work on the
            // account (w06 died that way with the pebble already in the pack). Only look for a key
            // while we are still on the near side.
            const insideRoom = (pos(sdk)?.z ?? 0) > GATE.z;
            if (!hasItem(sdk, KEY) && !insideRoom) {
                // the key crate, straight ahead of the ladder
                const walked = await walkRoute(bot, sdk, CRATE);
                if (!walked.ok) console.log('[wf] crate walk: ' + JSON.stringify(walked));
                const crate = placed('loc', /^crate$/i, CRATE, { radius: 3 });
                const search = await useLoc(bot, sdk, crate, /search/i);
                // The key arrives a tick after "and find a large key" (published state lags the
                // action - the same trap that read an empty pack right after the bookcase).
                for (let t = 0; t < 6 && !hasItem(sdk, /large key/i); t++) await sdk.waitForTicks(1);
                console.log(`[wf] crate: ${JSON.stringify({ ok: search, key: hasItem(sdk, /large key/i), msgs: recentMessages(sdk, 3) })}`);
                // Once through the gate the door closes behind you and the crate is outside the room:
            // walking back there burns 40 legs of exposure while the hobgoblins work on the
            // account (w06 died that way with the pebble already in the pack). Only look for a key
            // while we are still on the near side.
            const insideRoom = (pos(sdk)?.z ?? 0) > GATE.z;
            if (!hasItem(sdk, KEY) && !insideRoom) {
                    const msgs = recentMessages(sdk, 4).join(' | ');
                    if (/nothing of interest/i.test(msgs)) {
                        throw new Error('crate says "nothing of interest": %waterfall_quest is below opened_book — run STAGE=readbook first');
                    }
                }
                continue;
            }

            // 3. the gate, then Golrie. Stand north of the gate and use the key on it:
            // `[oplocu,golrie_gate_waterfall_quest]` opens the door and walks you through.
            const gateWalk = await walkRoute(bot, sdk, { x: GATE.x, z: GATE.z - 1 });
            if (!gateWalk.ok) console.log('[wf] gate walk: ' + JSON.stringify(gateWalk));
            const key = sdk.findInventoryItem(KEY);
            const gate = liveLocAt(sdk, GATE, /^door$/i) ?? sdk.findNearbyLoc(/door|gate/i, { reachable: true });
            if (key && gate) {
                const used = await bot.useItemOnLoc(key.name, gate).catch((e: Error) => ({ success: false, message: e.message }));
                await sdk.waitForTicks(6).catch(() => null);
                console.log('[wf] key on gate: ' + JSON.stringify({ ok: (used as any).success, pos: pos(sdk), msgs: recentMessages(sdk, 3) }));
            }

            // 4. Golrie - the dialogue walks through "have a look" and hands over the pebble
            const golrie = sdk.findNearbyNpc(/golrie/i, { reachable: true }) ?? await waitForNpc(sdk, /golrie/i, 10);
            if (!golrie) {
                const walkedG = await walkRoute(bot, sdk, { x: GOLRIE_AT.x, z: GOLRIE_AT.z - 2 });
                console.log('[wf] golrie not in view: ' + JSON.stringify({ walk: walkedG, msgs: recentMessages(sdk, 3) }));
                continue;
            }
            const pages = await talkThrough(bot, sdk, /golrie/i, 24);
            console.log('[wf] golrie: ' + JSON.stringify(pages));
            for (let t = 0; t < 6 && !hasItem(sdk, /pebble/i); t++) await sdk.waitForTicks(1);
            // Objective met: get out of the dungeon NOW. Every extra tick in the hobgoblin room
            // is a chance to lose the pebble to a death (three times on 2026-11-30).
            if (hasItem(sdk, /pebble/i)) break;
        }

        dump(sdk, 'after-golrie');
        if (hasItem(sdk, /pebble/i)) {
            await eatUp(bot, sdk, 0.6);
            await leaveChamber();
        }
        const done = survey(sdk);
        console.log('[wf] RESULT pebble=' + JSON.stringify(hasItem(sdk, /pebble/i)) +
            ' key=' + JSON.stringify(hasItem(sdk, KEY)) +
            ` hp ${done.hp}/${done.maxHp} food ${done.food}`);
        if (!hasItem(sdk, /pebble/i)) throw new Error('no Glarial\'s pebble after the objective loop');
    }

    if (STAGE === 'supplies') {
        // The last quarter needs: 1 rope (crossing rock + dead tree), and **18 runes** — 6 air,
        // 6 water and 6 earth. Not a puzzle to solve: `waterfall_pillars.rs2` sets one bit per
        // (pillar, rune type) and the statue only opens at `getbit_range(%pillar_waterfall_quest,
        // 1, 18) = 2^18 - 1` (`quest_waterfall.rs2:417`), i.e. all six rune types on all six
        // pillars. The "3^6 = 729 states to search" note in HERO-QUESTS was wrong: there is
        // nothing to search, you place every combination once.
        //
        // Betty (3012,3259) sells air/water/earth at 4 gp; the Khazard General Store (2641,3171)
        // sells rope at 25 gp. Coins come from the bank.
        await toGroundFloor(bot, sdk);
        const WANT_RUNES = process.env.RUNES !== '0';
        const RUNE_NEED: Array<[RegExp, string]> = [
            [/^air rune$/i, 'air'],
            [/^water rune$/i, 'water'],
            [/^earth rune$/i, 'earth'],
        ];
        const NEED = 6;
        const have = (re: RegExp) => countItem(sdk, re);

        // Rope first: it is the item that gates the whole route (ROPE=0 buys only the net, for an
        // account that needs to fish before it can afford either).
        if (!hasItem(sdk, /^rope$/i) && process.env.ROPE !== '0') {
            const walked = await walkRoute(bot, sdk, { x: 2641, z: 3171 });
            console.log('[wf] walk to the Khazard store: ' + JSON.stringify(walked));
            const keeper = sdk.findNearbyNpc(/shop keeper|shopkeeper/i, { reachable: true });
            if (!keeper) throw new Error('no shopkeeper at the Khazard General Store');
            const opened = await bot.openShop(keeper);
            console.log('[wf] shop: ' + JSON.stringify(opened));
            const bought = await bot.buyFromShop(/^rope$/i, 1).catch((e: Error) => ({ success: false, message: e.message }));
            console.log('[wf] buy rope: ' + JSON.stringify(bought));
            await bot.closeShop().catch(() => null);
            if (!hasItem(sdk, /^rope$/i)) throw new Error(`could not buy a rope (${(bought as any).message}); coins=${have(/^coins$/i)}`);
        }

        // A net is the food supply's tool (fish + cook at the Lumbridge range); 5 gp at Gerrant's.
        if (!hasItem(sdk, /small fishing net/i)) {
            const walked = await walkRoute(bot, sdk, { x: 3013, z: 3226 });
            console.log('[wf] walk to Gerrant: ' + JSON.stringify(walked));
            const gerrant = sdk.findNearbyNpc(/gerrant/i, { reachable: true });
            if (gerrant) {
                const opened = await bot.openShop(gerrant);
                const bought = await bot.buyFromShop(/small fishing net/i, 1).catch((e: Error) => ({ success: false, message: e.message }));
                await bot.closeShop().catch(() => null);
                console.log('[wf] net: ' + JSON.stringify({ shop: opened, buy: (bought as any).success }));
            }
        }

        if (!WANT_RUNES) {
            const have = { rope: hasItem(sdk, /^rope$/i), net: hasItem(sdk, /net/i) };
            console.log('[wf] RUNES=0: keeping the pack light (' + JSON.stringify(have) + ')');
            if (!have.net) throw new Error('no fishing net after the shop trip — food cannot be made');
            return;
        }

        const missing = RUNE_NEED.filter(([re]) => have(re) < NEED);
        console.log('[wf] runes before: ' + JSON.stringify(RUNE_NEED.map(([re, name]) => `${name}:${have(re)}`)) + ` coins:${have(/^coins$/i)}`);
        if (missing.length) {
            const walked = await walkRoute(bot, sdk, { x: 3012, z: 3262 });
            console.log('[wf] walk to Betty: ' + JSON.stringify(walked));
            const betty = sdk.findNearbyNpc(/betty/i, { reachable: true });
            if (!betty) throw new Error('Betty not found at Port Sarim (3012,3259)');
            const opened = await bot.openShop(betty);
            console.log('[wf] Betty: ' + JSON.stringify(opened));
            for (const [re, name] of missing) {
                const want = NEED - have(re);
                const res = await bot.buyFromShop(re, want).catch((e: Error) => ({ success: false, message: e.message }));
                console.log(`[wf] buy ${name} x${want}: ` + JSON.stringify(res));
            }
            await bot.closeShop().catch(() => null);
        }

        const after = RUNE_NEED.map(([re, name]) => `${name}:${have(re)}`);
        const free = 28 - (sdk.getState()?.inventory ?? []).length;
        console.log('[wf] RESULT rope=' + hasItem(sdk, /^rope$/i) + ' runes=' + JSON.stringify(after) +
            ` freeSlots=${free} coins:${have(/^coins$/i)}`);
        if (!hasItem(sdk, /^rope$/i) || RUNE_NEED.some(([re]) => have(re) < NEED)) {
            throw new Error('supplies incomplete: ' + JSON.stringify({ rope: hasItem(sdk, /^rope$/i), after }));
        }
    }

    if (STAGE === 'enter') {
        // Into the waterfall. The ledge (2511,3463) is unreachable on foot from the mainland
        // (`scripts/route.ts` puts the nearest reachable tile 10 tiles away, across the river),
        // so this is the scripted route: raft -> island (inside Hudon's zone) -> rope on the
        // crossing rock -> rope on the dead tree -> the ledge -> the ledge door (needs the amulet
        // carried or worn) -> the waterfall interior at (2575,9861).
        const ROCK_XY = { x: 2512, z: 3468 };
        const TREE_XY = { x: 2512, z: 3465 };
        const LEDGE_DOOR_XY = { x: 2511, z: 3464 };
        const INTERIOR_Z = 9861;

        if (!sdk.getState()?.inGame) throw new Error('not in game');
        await toGroundFloor(bot, sdk);
        if (!hasItem(sdk, /^rope$/i)) throw new Error('no rope — run STAGE=supplies');
        if (!hasItem(sdk, /glarial's amulet/i)) throw new Error("no Glarial's amulet — run STAGE=tomb");

        const insideWaterfall = () => (pos(sdk)?.z ?? 0) > 9800 && (pos(sdk)?.x ?? 0) > 2500;
        if (insideWaterfall()) {
            console.log('[wf] already inside the waterfall: ' + JSON.stringify(pos(sdk)));
            return;
        }

        // Already on the ledge (a previous run came back out through the door): the way in is the
        // door under our feet, not another raft trip — the ledge is not walkable to the mainland.
        const onLedge = (() => {
            const p = pos(sdk);
            return !!p && Math.abs(p.z - LEDGE_DOOR_XY.z) <= 3 && Math.abs(p.x - LEDGE_DOOR_XY.x) <= 3;
        })();
        if (onLedge) {
            console.log('[wf] on the ledge; opening the door from here');
            const door = await sdk.sendInteractLoc(LEDGE_DOOR_XY.x, LEDGE_DOOR_XY.z, 2010, 1).catch(() => null);
            await sdk.waitForTicks(12).catch(() => null);
            console.log('[wf] ledge door: ' + JSON.stringify({ ok: (door as any)?.success, pos: pos(sdk), msgs: recentMessages(sdk, 4) }));
            if (!insideWaterfall()) throw new Error(`did not get inside the waterfall: ${recentMessages(sdk, 3).join(' | ')}`);
            return;
        }

        // 1. raft (2509,3493) -> (2512,3481), inside zone 0_39_54_14_20..18_25 (the rope throw and
        // the "Swim to" both check that zone).
        await walkRoute(bot, sdk, { x: 2509, z: 3493 }, { radius: 900 });
        const board = await bot.interactLoc(/log raft/i, /board/i).catch((e: Error) => ({ success: false, message: e.message }));
        await sdk.waitForTicks(20).catch(() => null);
        console.log('[wf] raft: ' + JSON.stringify({ ok: (board as any).success, pos: pos(sdk) }));

        // 2. rope on the crossing rock. `bot.useItemOnLoc` refuses (cant_reach: the river is
        // unroutable), but the server handler force-walks the player to 8 tiles south of the rock
        // itself, so the raw dispatch is the correct instrument — **from exactly 8 tiles south**.
        // The raft lands at (2512,3481), 13 tiles out, and a dispatch from there answers the
        // client's "I can't reach that!" without ever reaching the handler (measured 2026-11-30).
        await bot.walkTo(ROCK_XY.x, ROCK_XY.z + 8, 0, { timeout: 60_000 }).catch(() => null);
        console.log('[wf] throw-from: ' + JSON.stringify(pos(sdk)));
        const rope1 = sdk.findInventoryItem(/^rope$/i)!;
        const throw1 = await sdk.sendUseItemOnLoc(rope1.slot, ROCK_XY.x, ROCK_XY.z, 1996);
        await sdk.waitForTicks(20).catch(() => null);
        console.log('[wf] rope on rock: ' + JSON.stringify({ ok: (throw1 as any).success, pos: pos(sdk) }));

        // 3. rope on the dead tree -> the ledge. `[oplocu,overhanging_tree1]` teleports to
        // 0_39_54_15_7 = (2511,3463). Its op1 "Climb" is the *fail* path (over the waterfall).
        const rope2 = sdk.findInventoryItem(/^rope$/i);
        const tree = { x: TREE_XY.x, z: TREE_XY.z };
        const tie = rope2
            ? await sdk.sendUseItemOnLoc(rope2.slot, tree.x, tree.z, 2020)
            : { success: false } as any;
        await sdk.waitForTicks(12).catch(() => null);
        console.log('[wf] rope on tree: ' + JSON.stringify({ ok: (tie as any).success, pos: pos(sdk) }));

        // 4. the ledge door: opens only with the amulet carried or worn, then teleports inside.
        const at = pos(sdk)!;
        if (Math.abs(at.z - LEDGE_DOOR_XY.z) > 3 || Math.abs(at.x - LEDGE_DOOR_XY.x) > 3) {
            console.log('[wf] not on the ledge yet: ' + JSON.stringify(at));
        }
        const door = await sdk.sendInteractLoc(LEDGE_DOOR_XY.x, LEDGE_DOOR_XY.z, 2010, 1).catch(() => null);
        await sdk.waitForTicks(12).catch(() => null);
        console.log('[wf] ledge door: ' + JSON.stringify({ ok: (door as any)?.success, pos: pos(sdk), msgs: recentMessages(sdk, 4) }));
        dump(sdk, 'after-ledge-door');
        if (!insideWaterfall()) throw new Error(`did not get inside the waterfall: ${recentMessages(sdk, 3).join(' | ')}`);
    }

    if (STAGE === 'exitwf') {
        // Out of the waterfall. The interior door `baxtorian_door_waterfall_quest` (2575,9861)
        // teleports to `0_39_54_15_7` = (2511,3463) — which is a **one-tile pocket** with no
        // steppable neighbour (#36), so "out" there is not out: the dead tree's Climb is
        // unreachable from it and the only op accepted from the tile is the ledge door, which
        // floods you to the riverside for 8 hp and costs Glarial's amulet.
        //
        // So this stage no longer *ends* on the ledge. It arrives, then runs the same escape
        // `STAGE=leave` uses. `EXITWF_PARK=1` restores the old behaviour (sit on the ledge to
        // regenerate — it really does have no hostiles within 50 tiles) for a deliberate reason,
        // and says out loud that it parks a bot in the pocket.
        const INTERIOR_DOOR = { x: 2575, z: 9861 };
        const insideWaterfall = () => (pos(sdk)?.z ?? 0) > 9800 && (pos(sdk)?.x ?? 0) > 2500;
        if (!insideWaterfall()) {
            console.log('[wf] not inside the waterfall: ' + JSON.stringify(pos(sdk)));
            return;
        }
        const door = await sdk.sendInteractLoc(INTERIOR_DOOR.x, INTERIOR_DOOR.z, 2000, 1).catch(() => null);
        await sdk.waitForTicks(12).catch(() => null);
        console.log('[wf] interior door: ' + JSON.stringify({ ok: (door as any)?.success, pos: pos(sdk), msgs: recentMessages(sdk, 3) }));
        if (insideWaterfall()) throw new Error('did not get out of the waterfall');

        if (process.env.EXITWF_PARK === '1') {
            console.log('[wf] PARKED on the ledge (EXITWF_PARK=1): it is a pocket — leave with STAGE=leave (door without the amulet, 8 hp)');
        } else if (onLedge(pos(sdk))) {
            const out = await ledgeEscape(bot, sdk);
            console.log('[wf] ledge escape: ' + JSON.stringify({ out, pos: pos(sdk) }));
            if (!out) throw new Error('arrived on the ledge but could not leave it');
        }
        const fin = pos(sdk)!;
        console.log('[wf] RESULT exitwf: ' + JSON.stringify(fin) +
            ' escaped=' + (!onLedge(fin) && fin.z <= 6400));
    }

    if (STAGE === 'opendoor') {
        // Probe: does the puzzle-room door open with plain `op1` from the north side?
        // `[oploc1,baxtorian_door_2_waterfall_quest]` refuses when `coordz < 9895`; the door at
        // (2566,9901) is at z 9901, so standing at (2566,9900) is the one place the key should be
        // unnecessary (and the key costs a trip back through the fire-giant room to the crate).
        const DOOR = { x: 2566, z: 9901 };
        const stand = { x: 2566, z: 9900 };
        const hpFrac = () => {
            const p = sdk.getState()?.player;
            return (p?.hp ?? 0) / (p?.maxHp || 1);
        };
        console.log('[wf] start ' + JSON.stringify({ pos: pos(sdk), hp: `${sdk.getState()?.player?.hp}/${sdk.getState()?.player?.maxHp}` }));

        // Step off the closed door tile first: the client will not path from a tile it treats as a
        // wall, which is why the earlier run logged "no waypoints" from (2568,9893).
        const here = pos(sdk)!;
        if (here.x === 2568 && here.z === 9893) {
            await bot.walkTo(2568, 9894, 0, { timeout: 20_000 }).catch(() => null);
            console.log('[wf] stepped off the door: ' + JSON.stringify(pos(sdk)));
        }
        for (let leg = 0; leg < 4; leg++) {
            const at = pos(sdk)!;
            if (Math.max(Math.abs(at.x - stand.x), Math.abs(at.z - stand.z)) <= 1) break;
            if (hpFrac() < 0.12) throw new Error(`HP ${sdk.getState()?.player?.hp} — too low to move, regen first`);
            const route = findRoute({ ...at }, { ...stand, level: at.level }, { radius: 60 });
            if (!route.ok) {
                console.log('[wf] no route to the door: ' + route.reason);
                break;
            }
            for (const wp of route.waypoints.slice(1)) {
                await bot.walkTo(wp.x, wp.z, 0, { timeout: 20_000 }).catch(() => null);
            }
        }
        console.log('[wf] at the door: ' + JSON.stringify(pos(sdk)));

        const res = await sdk.sendInteractLoc(DOOR.x, DOOR.z, 2002, 1).catch(() => null);
        await sdk.waitForTicks(6).catch(() => null);
        console.log('[wf] RESULT door op1: ' + JSON.stringify({
            ok: (res as any)?.success,
            pos: pos(sdk),
            hp: `${sdk.getState()?.player?.hp}/${sdk.getState()?.player?.maxHp}`,
            msgs: recentMessages(sdk, 4),
        }));
    }

    if (STAGE === 'leave') {
        // Escape hatch: get out of wherever the waterfall chain left the bot, whatever stage it is
        // at. The rooms are sealed from each other (the pillar room, the raised room, the entry and
        // the fire-giant corridor are four regions joined by keyed doors), so a generic
        // "walk to the nearest ladder" cannot do it — `surface.ts` tried and failed at the door.
        if (!sdk.getState()?.inGame) throw new Error('not in game');
        const pos0 = pos(sdk)!;
        const underground = (pos0.z ?? 0) > 6400;
        console.log('[wf] leave from ' + JSON.stringify(pos0) + ' underground=' + underground);

        const useKey = async (x: number, z: number): Promise<boolean> => {
            const key = sdk.findInventoryItem(/^a key$|large key/i);
            if (!key) return false;
            const res = await sdk.sendUseItemOnLoc(key.slot, x, z, 2002).catch(() => null);
            await sdk.waitForTicks(5).catch(() => null);
            console.log(`[wf] key on door (${x},${z}): ` + JSON.stringify({ ok: (res as any)?.success, pos: pos(sdk) }));
            return !!(res as any)?.success;
        };

        // In a basement: the pillar rooms first (keyed doors north), then the tomb/golrie ladders.
        if (underground) {
            const z = pos0.z;
            if (z >= 9890 && z <= 9935) {
                // pillar / raised rooms -> door #2002 (2568,9893) -> entry door #2000 -> ledge
                for (let i = 0; i < 3; i++) {
                    const at = pos(sdk)!;
                    // The last iteration's interior door teleports to the ledge (z 3463): once that
                    // has happened the room loop is done, and continuing it just re-uses the key on
                    // a door that is now 6,000 tiles away (noisy, and ten ticks wasted per run).
                    if (at.z < 6400) break;
                    if (Math.abs(at.z - 9861) < 6) break;
                    await bot.walkTo(2568, 9894, 1, { timeout: 40_000 }).catch(() => null);
                    if (!(await useKey(2568, 9893))) {
                        await bot.interactLoc(/^door$/i, /open/i).catch(() => null);
                        await sdk.waitForTicks(4).catch(() => null);
                    }
                    await bot.walkTo(2575, 9862, 1, { timeout: 40_000 }).catch(() => null);
                }
            }
            if ((pos(sdk)?.z ?? 0) > 9860) {
                // still in the waterfall interior: the entry door teleports to the ledge
                await sdk.sendInteractLoc(2575, 9861, 2000, 1).catch(() => null);
                await sdk.waitForTicks(10).catch(() => null);
                console.log('[wf] interior door -> ' + JSON.stringify(pos(sdk)));
            }
            if ((pos(sdk)?.z ?? 0) > 6400) {
                // tomb (z~9844) or golrie's chamber (z~9556): nearest reachable Climb-up
                for (let i = 0; i < 3 && (pos(sdk)?.z ?? 0) > 6400; i++) {
                    const gate = sdk.findNearbyLoc(/door|gate/i, { reachable: true });
                    if (gate) {
                        const opt = (gate.optionsWithIndex ?? []).find((o: any) => /open/i.test(o.text))?.opIndex ?? 1;
                        await sdk.sendInteractLoc(gate.x, gate.z, (gate as any).id, opt).catch(() => null);
                        await sdk.waitForTicks(4).catch(() => null);
                    }
                    const ladder = sdk.findNearbyLoc(/ladder|staircase|stairs/i, { reachable: true });
                    if (!ladder) {
                        // walk to the known ladders for these two basements
                        for (const target of [{ x: 2556, z: 9844 }, { x: 2533, z: 9556 }]) {
                            const w = await walkRoute(bot, sdk, target).catch(() => null);
                            if (w?.ok) break;
                        }
                        continue;
                    }
                    const up = (ladder.optionsWithIndex ?? []).find((o: any) => /climb-up/i.test(o.text))?.opIndex ?? 1;
                    await sdk.sendInteractLoc(ladder.x, ladder.z, (ladder as any).id, up).catch(() => null);
                    await sdk.waitForTicks(8).catch(() => null);
                }
            }
        }

        // On the ledge (the only other place the chain parks a bot). The tile the rope and the
        // interior door both deliver to is a one-tile pocket with no steppable neighbour, so the
        // dead tree's Climb is unreachable from it — `ledgeEscape` takes the door and the flood
        // instead (#36). The band is the ledge itself (z 3460-3472, x 2505-2525), not the river
        // south of it: the old `z < 3460` test never matched, because the pocket is at z **3463**.
        const end = pos(sdk)!;
        if (onLedge(end)) {
            const out = await ledgeEscape(bot, sdk);
            console.log('[wf] ledge escape: ' + JSON.stringify({ out, pos: pos(sdk) }));
        }
        const fin = pos(sdk)!;
        // "Surfaced" is not `z <= 6400`: the ledge is at z 3463, above ground and still stranded. It
        // means the mainland - any place with a route to it.
        const escaped = !onLedge(fin) && fin.z <= 6400 && neighbours(fin.level, fin.x, fin.z).length > 0;
        console.log('[wf] RESULT leave: ' + JSON.stringify(fin) + ' surfaced=' + escaped);
    }

    if (STAGE === 'pillars') {
        // The last room: crate -> key -> the puzzle-room door -> 6 pillars x 3 rune types ->
        // the amulet on the Statue of Glarial -> the urn on the Chalice of Eternity.
        //
        // The success condition is `getbit_range(%pillar_waterfall_quest, 1, 18) = 2^18 - 1`,
        // so all 18 (pillar, rune) pairs must be placed. Placing a duplicate answers "You remember
        // putting that type of rune there." and costs nothing, which makes the loop idempotent.
        const CRATE_XY = { x: 2589, z: 9888 };
        const PILLAR_XY = [
            { x: 2562, z: 9910 }, { x: 2562, z: 9912 }, { x: 2562, z: 9914 },
            { x: 2569, z: 9910 }, { x: 2569, z: 9912 }, { x: 2569, z: 9914 },
        ];
        const PUZZLE_DOOR_XY = { x: 2566, z: 9901 };
        const QUEEN_STATUE_XY = { x: 2565, z: 9916 };
        const CHALICE_XY = { x: 2603, z: 9910 };
        const KEY = /^a key$|large key/i;
        const RUNES = [/^air rune$/i, /^water rune$/i, /^earth rune$/i];

        if (!sdk.getState()?.inGame) throw new Error('not in game');

        // The room between the entry and the puzzle-door corridor is a fire-giant camp (level 86,
        // 111 HP, five spawns at (2562-2568, 9886-9891) with a `giantskeleton` cluster by the
        // crate). The closet-size route to the crate passes >4 tiles from every giant; the return
        // to the door does not, so walk it waypoint by waypoint and stop the moment HP gets thin
        // rather than discovering it at the far end.
        const hpFrac = () => {
            const p = sdk.getState()?.player;
            return (p?.hp ?? 0) / (p?.maxHp || 1);
        };
        const guardedWalk = async (to: { x: number; z: number }, floor = 0.45): Promise<void> => {
            for (let leg = 0; leg < 10; leg++) {
                const at = pos(sdk)!;
                // Eat before moving, not after: a fire giant's cycle is ~5 ticks, so the damage
                // arrives between waypoints and a bot that only checks HP will always be one bite
                // late (w06 died at 12/49 holding two shrimps).
                await eatUp(bot, sdk, 0.7);
                if (hpFrac() < floor) {
                    throw new Error(`HP ${sdk.getState()?.player?.hp}/${sdk.getState()?.player?.maxHp} at (${at.x},${at.z}) — giants engaged, retreating instead of dying`);
                }
                if (Math.max(Math.abs(at.x - to.x), Math.abs(at.z - to.z)) <= 2) return;
                const route = findRoute({ x: at.x, z: at.z, level: at.level }, { ...to, level: at.level }, { radius: 120 });
                if (!route.ok) throw new Error(`no route to (${to.x},${to.z}): ${route.reason}`);
                for (const wp of route.waypoints.slice(1)) {
                    const r = await bot.walkTo(wp.x, wp.z, 1, { timeout: 45_000 }).catch((e: Error) => ({ success: false, message: e.message }));
                    if (!r.success) {
                        console.log(`[wf] guardedWalk leg (${wp.x},${wp.z}) failed: ${(r as any).message}`);
                        break;
                    }
                }
            }
            const end = pos(sdk)!;
            if (Math.max(Math.abs(end.x - to.x), Math.abs(end.z - to.z)) > 4) {
                throw new Error(`did not reach (${to.x},${to.z}); at (${end.x},${end.z})`);
            }
        };

        const qBefore = questState(sdk, /waterfall/i);
        console.log('[wf] journal before: ' + JSON.stringify(qBefore) + ' pos ' + JSON.stringify(pos(sdk)));

        // Raw dispatches by coordinate + loc id, not by name. The room holds 25 generic crates
        // (`crate_old`, `crate2`, ...) and `findNearbyLoc(/^crate$/)` picked one of those: the
        // answer was the generic handler's "You search the crate but find nothing." and the key
        // never existed (w06, 2026-11-30). Same trap as "A key" — the name is not the identity.
        const interactAt = async (x: number, z: number, id: number, op = 1): Promise<boolean> => {
            const res = await sdk.sendInteractLoc(x, z, id, op).catch(() => null);
            await sdk.waitForTicks(4).catch(() => null);
            console.log(`[wf] loc ${id} op${op} at (${x},${z}): ` + JSON.stringify({ ok: (res as any)?.success, pos: pos(sdk), msgs: recentMessages(sdk, 3) }));
            return !!(res as any)?.success;
        };
        const useAt = async (itemRe: RegExp, x: number, z: number, id: number): Promise<boolean> => {
            const item = sdk.findInventoryItem(itemRe);
            if (!item) throw new Error(`no ${itemRe} in the pack`);
            const res = await sdk.sendUseItemOnLoc(item.slot, x, z, id).catch(() => null);
            await sdk.waitForTicks(4).catch(() => null);
            console.log(`[wf] use ${item.name} on loc ${id} at (${x},${z}): ` + JSON.stringify({ ok: (res as any)?.success, pos: pos(sdk), msgs: recentMessages(sdk, 4) }));
            return !!(res as any)?.success;
        };

        // 1. the quest crate (id 1999) inside the waterfall: the only source of
        // `baxtorian_key_waterfall_quest` (`quest_waterfall.rs2:369-377`)
        if (!hasItem(sdk, KEY)) {
            await guardedWalk({ x: CRATE_XY.x - 1, z: CRATE_XY.z - 1 });
            await interactAt(CRATE_XY.x, CRATE_XY.z, 1999);
            for (let t = 0; t < 6 && !hasItem(sdk, KEY); t++) await sdk.waitForTicks(1);
            console.log('[wf] key held: ' + JSON.stringify(hasItem(sdk, KEY)) + ' pack ' + JSON.stringify((sdk.getState()?.inventory ?? []).map((i: any) => i.name)));
        }

        // 2. the two baxtorian doors. `[oploc1]` refuses below z 9895 ("The door is locked"), which
        // is why the key is needed for the first one; `[oplocu]` with the key opens both and walks
        // the player through (`open_and_close_door`). The key is not consumed.
        const inPillarRoom = () => {
            const p = pos(sdk);
            return !!p && p.z >= 9904 && Math.abs(p.x - 2565) <= 12;
        };
        for (let pass = 0; pass < 4 && !inPillarRoom(); pass++) {
            await guardedWalk({ x: 2568, z: 9892 }).catch(e => console.log('[wf] door1 walk: ' + e.message));
            await useAt(KEY, 2568, 9893, 2002);
            if (inPillarRoom()) break;
            await guardedWalk({ x: 2566, z: 9900 }).catch(e => console.log('[wf] door2 walk: ' + e.message));
            await useAt(KEY, 2566, 9901, 2002);
            if (inPillarRoom()) break;
            await guardedWalk({ x: 2565, z: 9906 }).catch(e => console.log('[wf] into pillars: ' + e.message));
        }
        console.log('[wf] in the pillar room: ' + JSON.stringify(inPillarRoom()) + ' pos ' + JSON.stringify(pos(sdk)));
        dump(sdk, 'pillar-room');

        // 3. eighteen rune placements. Every pillar takes every rune type; a repeat answers "You
        // remember putting that type of rune there." and costs nothing, so this is idempotent.
        // Success is all 18 bits (`quest_waterfall.rs2:417`).
        let placed = 0;
        for (const pillar of PILLAR_XY) {
            for (const rune of RUNES) {
                // Judge by EFFECT ("You place the rune on the stand." / "You remember putting that
                // type of rune there."), not by the dispatch: on the first attempt three water
                // placements dispatched `ok` and did nothing, and a filter that hid the expected
                // messages hid the failures with them (w06, 2026-11-30).
                let landed = false;
                for (let attempt = 1; attempt <= 3 && !landed; attempt++) {
                    const item = sdk.findInventoryItem(rune);
                    if (!item) {
                        console.log(`[wf] no ${rune.source} left for (${pillar.x},${pillar.z})`);
                        break;
                    }
                    await bot.walkTo(pillar.x, pillar.z, 1, { timeout: 30_000 }).catch(() => null);
                    // Read only the messages this dispatch produced. `recentMessages(n)` keeps
                    // matching the *previous* pillar's "You place the rune on the stand." and
                    // reports a silent no-op as a success — which is why one water placement kept
                    // "landing" without consuming a rune.
                    const before = countItem(sdk, rune);
                    const cursor = messagesSince(sdk);
                    const res = await sdk.sendUseItemOnLoc(item.slot, pillar.x, pillar.z, 2004).catch(() => null);
                    await sdk.waitForTicks(3).catch(() => null);
                    const fresh = cursor();
                    const consumed = countItem(sdk, rune) < before;
                    landed = consumed || fresh.some(m => /place the rune|remember putting/i.test(m));
                    console.log(`[wf] ${rune.source}@(${pillar.x},${pillar.z}) try${attempt}: ` +
                        JSON.stringify({ dispatched: !!(res as any)?.success, consumed, finished: landed, left: countItem(sdk, rune), msgs: fresh }));
                }
                if (landed) placed++;
            }
        }
        const left = RUNES.map(re => `${re.source}:${countItem(sdk, re)}`).join(' ');
        console.log(`[wf] placements=${placed} runes left: ${left}`);
        dump(sdk, 'after-pillars');

        // 4. the amulet on the Statue of Glarial (id 2006 at (2565,9916)). With all 18 bits set this
        // teleports to the raised room (2603,9914) and consumes the amulet; without them it is a
        // 20-damage boulder, so the rune count above is the pre-flight check.
        if (RUNES.some(re => countItem(sdk, re) > 0)) {
            throw new Error(`runes left in the pack (${left}) — not all 18 placements landed; refusing to take 20 damage from the statue`);
        }
        await bot.walkTo(QUEEN_STATUE_XY.x, QUEEN_STATUE_XY.z - 1, 1, { timeout: 60_000 }).catch(() => null);
        await useAt(/glarial's amulet/i, QUEEN_STATUE_XY.x, QUEEN_STATUE_XY.z, 2006);
        await sdk.waitForTicks(8).catch(() => null);
        dump(sdk, 'after-statue');
        const afterStatue = pos(sdk)!;
        if (Math.max(Math.abs(afterStatue.x - 2603), Math.abs(afterStatue.z - 9914)) > 6) {
            throw new Error(`the statue did not raise the ground; still at (${afterStatue.x},${afterStatue.z}) — ${recentMessages(sdk, 4).join(' | ')}`);
        }

        // 5. the urn on the Chalice of Eternity (id 2014). Needs 5 free slots for the reward:
        // 2 diamonds, 2 gold bars, 40 mithril seeds.
        const free = 28 - (sdk.getState()?.inventory ?? []).length;
        console.log('[wf] free slots at the chalice: ' + free);
        if (free < 5) throw new Error(`only ${free} free slots; the chalice needs 5 for the reward`);
        await bot.walkTo(CHALICE_XY.x, CHALICE_XY.z, 2, { timeout: 60_000 }).catch(() => null);
        await useAt(/urn/i, CHALICE_XY.x, CHALICE_XY.z, 2014);
        await sdk.waitForTicks(16).catch(() => null);
        dump(sdk, 'after-chalice');

        const qAfter = questState(sdk, /waterfall/i);
        const inv = (sdk.getState()?.inventory ?? []).map((i: any) => `${i.name}x${i.count}`);
        console.log('[wf] RESULT journal=' + JSON.stringify(qAfter) +
            ' attack=' + JSON.stringify(sdk.getSkill('Attack')) +
            ' strength=' + JSON.stringify(sdk.getSkill('Strength')) +
            ' pack=' + JSON.stringify(inv));
        if (qAfter.status !== 'complete') throw new Error(`quest journal is ${qAfter.status}, not complete — ${recentMessages(sdk, 4).join(' | ')}`);
    }

    if (STAGE === 'tomb') {
        // Steps 4-5: Glarial's tomb. `Use pebble on the Tombstone of Glarial` (2558,3444) teleports
        // to 0_39_153_58_52 = (2554,9844) — but only if the pack is *peaceful*
        // (`waterfall_can_enter_glarials_tomb`): no weapon, armour, cape, shield, rune, arrow, bow,
        // log, knife, needle, thread, leather or clue, carried OR worn. A working bot carries an
        // axe and a log, so this stage refuses to start until the pack is banked.
        //
        // Inside: the coffin "Tomb of glarial" #1993 at (2542,9811) `Search` -> urn full of ashes;
        // the closed chest #1994 at (2530,9844) `Open` then `Search` -> Glarial's amulet.
        const TOMBSTONE = { x: 2558, z: 3444 };
        const COFFIN = { x: 2542, z: 9811 };
        const CHEST = { x: 2530, z: 9844 };
        const PEBBLE = /glarial's pebble/i;
        // The proc's own list, minus the log-pattern overlap handled by DISPOSABLE below.
        const FORBIDDEN = /axe|pickaxe|knife|dagger|sword|scimitar|mace|hammer|staff|spear|halberd|javelin|dart|arrow|bow|rune|logs?$|leather|needle|thread|armour|chain|plate|helm|shield|cape|kite|clue|scroll/i;

        if (!sdk.getState()?.inGame) throw new Error('not in game');
        if (!hasItem(sdk, PEBBLE)) throw new Error("no Glarial's pebble — run STAGE=golrie first");

        // The tomb is a basement (z ~9844) but on level 0; anything else means we are elsewhere.
        const inTomb = () => {
            const p = pos(sdk);
            return !!p && p.z > 9600 && p.x > 2500 && p.x < 2600;
        };

        if (!inTomb()) {
            // Surface first: routing is per-plane, and the dungeon needs its ladder.
            for (let up = 0; up < 3 && (pos(sdk)?.z ?? 0) > 6400; up++) {
                const ladder = sdk.findNearbyLoc(/ladder/i, { reachable: true });
                if (!ladder) break;
                const opt = (ladder.optionsWithIndex ?? []).find((o: any) => /climb-up/i.test(o.text))?.opIndex ?? 1;
                const res = await sdk.sendInteractLoc(ladder.x, ladder.z, (ladder as any).id, opt).catch(() => null);
                await sdk.waitForTicks(6).catch(() => null);
                console.log('[wf] climb up: ' + JSON.stringify({ loc: ladder.name, ok: (res as any)?.success, pos: pos(sdk) }));
            }

            // Junk that the tomb refuses is cheaper to DROP than to bank: a bank trip from the
            // tombstone is 782 tiles through White-wolf and highwayman country (measured), and a
            // fresh account picks up logs on the way. Only obvious junk is dropped — anything else
            // still needs a bank, because guessing wrong loses a weapon.
            const DISPOSABLE = /logs$|^raw\b|^bones?$|^ashes$/i;
            for (let i = 0; i < 8; i++) {
                const drop = (sdk.getState()?.inventory ?? []).find((it: any) => DISPOSABLE.test(it.name));
                if (!drop) break;
                await sdk.sendDropItem((drop as any).slot).catch(() => null);
                await sdk.waitForTicks(1).catch(() => null);
                console.log('[wf] dropped ' + drop.name + ' (the tomb refuses it)');
            }

            // Explicit dead weight (a bow with no arrows, a spare axe) can be dropped rather than
            // carried 780 tiles to a bank: DROP="Longbow,Bronze axe".
            for (const pattern of (process.env.DROP ?? '').split(',').map(v => v.trim()).filter(Boolean)) {
                const re = new RegExp(`^${pattern}$`, 'i');
                for (let i = 0; i < 6; i++) {
                    const item = (sdk.getState()?.inventory ?? []).find((it: any) => re.test(it.name));
                    if (!item) break;
                    await sdk.sendDropItem((item as any).slot).catch(() => null);
                    await sdk.waitForTicks(1).catch(() => null);
                    console.log('[wf] dropped ' + item.name + ' (DROP)');
                }
            }

            const pack = (sdk.getState()?.inventory ?? []).map((i: any) => i.name);
            const blockers = pack.filter((n: string) => FORBIDDEN.test(n));
            const worn = ((sdk.getState()?.equipment ?? []) as any[]).map((i: any) => i.name ?? '').filter(Boolean);
            const wornBlockers = worn.filter((n: string) => FORBIDDEN.test(n));
            console.log('[wf] pack: ' + JSON.stringify(pack));
            console.log('[wf] carriers of a forbidden category: ' + JSON.stringify({ inventory: blockers, worn: wornBlockers }));
            if (blockers.length || wornBlockers.length) {
                throw new Error(
                    `the tomb refuses a pack carrying ${JSON.stringify([...blockers, ...wornBlockers])} — ` +
                    `bank them first: KEEP="Glarial's pebble,Shrimps,Anchovies" WITHDRAW="" bash scripts/batch.sh <bot> bank.ts`,
                );
            }

            await protectMe(bot, sdk);
            const walked = await walkRoute(bot, sdk, TOMBSTONE, { preferDir: [-1, -1] });
            console.log('[wf] walk to the tombstone: ' + JSON.stringify(walked));
            const stone = liveLocAt(sdk, TOMBSTONE, /tombstone/i) ?? sdk.findNearbyLoc(/tombstone/i, { reachable: true });
            if (!stone) throw new Error(`no tombstone in view at (${pos(sdk)?.x},${pos(sdk)?.z})`);
            const pebble = sdk.findInventoryItem(PEBBLE)!;
            const used = await bot.useItemOnLoc(pebble.name, stone).catch((e: Error) => ({ success: false, message: e.message }));
            console.log('[wf] pebble on tombstone: ' + JSON.stringify({ ok: (used as any).success, msgs: recentMessages(sdk, 5) }));
            // "But nothing happens." means the pack still carries something the check refuses.
            for (let t = 0; t < 10 && !inTomb(); t++) await sdk.waitForTicks(1).catch(() => {});
            if (!inTomb()) throw new Error(`did not enter the tomb: ${recentMessages(sdk, 3).join(' | ')}`);
            dump(sdk, 'in-tomb');
        }

        // Chest FIRST, coffin second. The tomb is a second combat dungeon (the teleport tile has
        // a zombie, a moss giant, a skeleton and two goblins within 6 tiles), and the chest is 24
        // tiles west of the landing while the coffin is 33 tiles north — a coffin-first run spent
        // the account's HP on the detour and died standing over an opened chest (w06, 2026-11-30).
        // The urn is the cheap half and survives a death; the amulet is the half worth reaching.

        if (!hasItem(sdk, /amulet/i)) {
            await eatUp(bot, sdk, 0.75);
            const walked = await walkRoute(bot, sdk, CHEST);
            console.log('[wf] walk to the chest: ' + JSON.stringify(walked));
            for (let attempt = 0; attempt < 4 && !hasItem(sdk, /amulet/i); attempt++) {
                const chest = sdk.findNearbyLoc(/chest/i, { reachable: true }) ?? liveLocAt(sdk, CHEST, /chest/i);
                if (!chest) {
                    console.log('[wf] no chest in view: ' + JSON.stringify({ pos: pos(sdk), msgs: recentMessages(sdk, 3) }));
                    break;
                }
                // Closed chest: `Open` swaps in the open form; `Search` (op1 again) hands over the
                // amulet. Two interactions on two different loc ids.
                await bot.interactLoc(chest, /open|search/i).catch(() => null);
                await sdk.waitForTicks(4).catch(() => null);
                const amulet = (sdk.getState()?.inventory ?? []).some((i: any) => /amulet/i.test(i.name));
                console.log(`[wf] chest pass ${attempt + 1}: ` + JSON.stringify({ amulet, pos: pos(sdk), msgs: recentMessages(sdk, 3) }));
                if (amulet) break;
                await eatUp(bot, sdk, 0.6);
            }
        }

        if (!hasItem(sdk, /urn/i)) {
            await eatUp(bot, sdk, 0.6);
            const walked = await walkRoute(bot, sdk, COFFIN);
            console.log('[wf] walk to the coffin: ' + JSON.stringify(walked));
            const coffin = liveLocAt(sdk, COFFIN, /tomb of glarial|coffin/i) ?? sdk.findNearbyLoc(/tomb of glarial|coffin/i, { reachable: true });
            if (coffin) {
                const left = await sdk.sendInteractLoc(coffin.x, coffin.z, (coffin as any).id, 1).catch(() => null);
                // The urn lands a beat after the message — sometimes a whole session later
                // (published-state lag), so poll generously and accept message evidence as the
                // fallback: a re-run of this stage picks up whatever is still missing.
                for (let t = 0; t < 12 && !hasItem(sdk, /urn/i); t++) await sdk.waitForTicks(1).catch(() => null);
                console.log('[wf] coffin: ' + JSON.stringify({ ok: (left as any)?.success, urn: hasItem(sdk, /urn/i), msgs: recentMessages(sdk, 3) }));
            }
        }

        // Leave the tomb before ending the session: the landing tile has a zombie, a moss giant
        // and a skeleton on it, and a batch that logs out standing in that room dies to the next
        // interact (w19 lost the amulet, the urn and 648 coins this way one minute after a PASS).
        if ((pos(sdk)?.z ?? 0) > 6400) {
            for (let up = 0; up < 3 && (pos(sdk)?.z ?? 0) > 6400; up++) {
                const ladder = sdk.findNearbyLoc(/ladder|staircase|stairs/i, { reachable: true });
                if (!ladder) break;
                const opt = (ladder.optionsWithIndex ?? []).find((o: any) => /climb-up/i.test(o.text))?.opIndex ?? 1;
                await sdk.sendInteractLoc(ladder.x, ladder.z, (ladder as any).id, opt).catch(() => null);
                await sdk.waitForTicks(8).catch(() => null);
            }
            console.log('[wf] left the tomb: ' + JSON.stringify(pos(sdk)));
        }

        dump(sdk, 'after-tomb');
        const inv = (sdk.getState()?.inventory ?? []).map((i: any) => i.name);
        console.log('[wf] RESULT urn=' + JSON.stringify(hasItem(sdk, /urn/i)) +
            ' amulet=' + JSON.stringify(hasItem(sdk, /amulet/i)) + ' pack=' + JSON.stringify(inv));
        const urnEvidence = hasItem(sdk, /urn/i) || recentMessages(sdk, 6).some(m => /urn full of ashes/i.test(m));
        if (!urnEvidence || !hasItem(sdk, /amulet/i)) {
            throw new Error(`tomb incomplete: urn=${urnEvidence} amulet=${hasItem(sdk, /amulet/i)} — re-run STAGE=tomb (it skips what is already held)`);
        }
    }

    if (STAGE === 'escape') {
        // The way off the island without a rope: the crossing rock's op1 "Swim to" drowns the
        // player, who is then washed ashore at `^waterfall_fail_coord` = (2527,3413) — the
        // mainland, north of the river — for 8 damage. Logging out does NOT help: position
        // persists across sessions (`PlayerLoading.ts:75`), so relogging puts you back here.
        const before = pos(sdk);
        const rock = sdk.findNearbyLoc(/^rock$/i) ?? sdk.findNearbyLoc(/crossing/i);
        console.log('[wf] escape rock: ' + JSON.stringify(rock ? { x: rock.x, z: rock.z, opts: (rock as any).optionsWithIndex?.map((o: any) => o.text) } : null));
        if (rock) {
            // "Swim to" may need a walk toward the rock first; the handler force-moves us.
            await bot.walkTo(rock.x, rock.z + 8, 0, { timeout: 60_000 }).catch(() => null);
            const opt = (rock as any).optionsWithIndex?.find((o: any) => /swim/i.test(o.text))?.opIndex ?? 1;
            const res = await sdk.sendInteractLoc(rock.x, rock.z, (rock as any).id ?? 1997, opt).catch((e: Error) => ({ success: false, message: String(e) }));
            console.log('[wf] swim: ' + JSON.stringify(res));
            await sdk.waitForTicks(25).catch(() => null);
        }
        // The rock's "Swim to" needs the island's zone; from the ledge the only way off is the
        // dead tree's op1 ("Climb") — the *fail* path, which tumbles the player over the waterfall
        // to the fail coord for 8 damage. Reliable, and better than being stranded in a pocket.
        const mainland = () => {
            const p = pos(sdk);
            return !!p && (p.z < 3455 || p.x > 2525);
        };
        if (!mainland()) {
            const tree = sdk.findNearbyLoc(/dead tree/i);
            console.log('[wf] dead tree fallback: ' + JSON.stringify(tree ? { x: tree.x, z: tree.z } : null));
            // Stand ON the tree's south tile first: a dispatch from 2 tiles away is accepted by the
            // SDK and never reaches the server (the client's approach check refuses, silently).
            for (let attempt = 1; tree && attempt <= 3 && !mainland(); attempt++) {
                await bot.walkTo(tree.x, tree.z + 1, 0, { timeout: 20_000 }).catch(() => null);
                const opt = (tree.optionsWithIndex ?? []).find((o: any) => /climb/i.test(o.text))?.opIndex ?? 1;
                const tumble = await sdk.sendInteractLoc(tree.x, tree.z, (tree as any).id, opt).catch(() => null);
                await sdk.waitForTicks(25).catch(() => null);
                console.log(`[wf] tumble ${attempt}: ` + JSON.stringify({ ok: (tumble as any)?.success, pos: pos(sdk), mainland: mainland() }));
            }
        }
        dump(sdk, 'after-escape');
        console.log('[wf] escaped: ' + JSON.stringify({ from: before, to: pos(sdk), mainland: mainland() }));
    }

    if (STAGE === 'readbook') {
        // Step 5b: reading the book is what sets stage 3 (`[opheld1,baxtorian_book_waterfall_quest]`).
        const book = sdk.findInventoryItem(/baxtorian/i);
        if (!book) throw new Error('no Book on Baxtorian in the pack (search the L1 bookcase in Hadley\'s house)');
        const use = await sdk.sendUseItem(book.slot).catch((e: Error) => ({ success: false, message: String(e) }));
        console.log('[wf] use book: ' + JSON.stringify(use));
        await sdk.waitForCondition((s: any) => s.dialog?.isOpen || !!s.interface?.isOpen, 6000).catch(() => null);
        for (let page = 0; page < 20; page++) {
            const st2 = sdk.getState();
            const dlg = sdk.getDialog();
            if (!dlg?.isOpen) {
                if (st2?.interface?.isOpen) await sdk.sendCloseModal().catch(() => null);
                break;
            }
            const pick = dlg.options.find((o: any) => /continue|click here/i.test(o.text)) ?? dlg.options[0];
            if (pick) await sdk.sendClickDialog(pick.index).catch(() => null);
            await sdk.waitForTicks(2).catch(() => null);
        }
        await bot.closeInterface().catch(() => null);
        dump(sdk, 'after-readbook');
    }

    if (STAGE === 'scout') {
        // Generic: walk to SC_X/SC_Z and print what is there — used to find the gnome-village
        // cave without guessing coordinates.
        const x = Number(process.env.SC_X ?? 2520);
        const z = Number(process.env.SC_Z ?? 3470);
        const walk = await bot.walkTo(x, z, Number(process.env.SC_R ?? 4), { timeout: 180_000 });
        console.log('[wf] scout walk: ' + JSON.stringify({ x, z, ok: walk.success, msg: walk.message }));
        dump(sdk, 'scout');
    }

    if (STAGE === 'runes') {
        // Step 13 needs 6 air + 6 water + 6 earth runes on the pillars. Betty (3012,3259, Port
        // Sarim) and Aubury (3253,3402, Varrock) both trade runes.
        const need: Array<[RegExp, number]> = [[/^air rune$/i, 6], [/^water rune$/i, 6], [/^earth rune$/i, 6]];
        const held = (re: RegExp) => (sdk.getState()?.inventory ?? []).filter((i: any) => re.test(i.name)).reduce((n: number, i: any) => n + i.count, 0);
        const missing = need.filter(([re, n]) => held(re) < n);
        console.log('[wf] runes missing: ' + JSON.stringify(missing.map(([re, n]) => `${re.source}:${held(re)}/${n}`)));
        if (missing.length === 0) {
            console.log('[wf] already carrying 6/6/6');
        } else {
            await bot.walkTo(3012, 3262, 3, { timeout: 180_000 });
            const betty = sdk.findNearbyNpc(/betty/i, { reachable: true });
            if (!betty) throw new Error('Betty not found near Port Sarim');
            const open = await bot.openShop(betty);
            console.log('[wf] shop: ' + JSON.stringify(open));
            for (const [re, n] of missing) {
                const want = n - held(re);
                const res = await bot.buyFromShop(re, want).catch((e: Error) => ({ success: false, message: e.message }));
                console.log(`[wf] buy ${re.source} x${want}: ` + JSON.stringify(res));
            }
            await bot.closeShop().catch(() => null);
        }
        dump(sdk, 'runes');
    }

    if (STAGE === 'swing') {
        // wiki/quests/waterfall-quest.md step 3: "Use a rope on the rock in the river to cross
        // safely. Then use the rope on the dead tree to swing across." The dead tree's op1
        // ("Climb") is the *fail* path; the rope is what works ([oplocu,overhanging_tree1]).
        await bot.walkTo(2513, 3468, 2, { timeout: 90_000 }).catch(() => null);
        const tree = sdk.findNearbyLoc(/dead tree/i);
        console.log('[wf] dead tree: ' + JSON.stringify(tree ? { x: tree.x, z: tree.z } : null));
        if (tree && hasRope()) {
            const rope = sdk.findInventoryItem(/^rope$/i)!;
            const use = await sdk.sendUseItemOnLoc(rope.slot, tree.x, tree.z, (tree as any).id ?? 2020);
            console.log('[wf] rope-on-tree: ' + JSON.stringify(use));
            await sdk.waitForTicks(15).catch(() => null);
            dump(sdk, 'after-swing');
        }
    }

    if (STAGE === 'barrel') {
        // Step 4: the barrel washes you downstream to Hadley's house — a *useful* teleport, not
        // the trap it looks like from the script's `p_teleport(^waterfall_fail_coord)`.
        await bot.walkTo(2512, 3463, 2, { timeout: 90_000 }).catch(() => null);
        const res = await bot.interactLoc(/barrel/i, /get in/i).catch((e: Error) => ({ success: false, message: e.message }));
        console.log('[wf] barrel: ' + JSON.stringify(res));
        await sdk.waitForTicks(20).catch(() => null);
        dump(sdk, 'after-barrel');
    }

    if (STAGE === 'dungeon') {
        // From the rock (2513,3468) the way in is one of the rockslides / overhanging rock.
        // Try each and report where we end up: the dungeon is at z~9570.
        // Measured: rockslide and overhanging rock are inert (unrouted, no op registered); the
        // dead tree is the *fail* path (tumbles you to 0_39_53_31_21). The waterfall ledge doors
        // at (2510-2512,3464) are the way in.
        const candidates = [/^ledge$/i];
        for (const re of candidates) {
            const loc = sdk.findNearbyLoc(re);
            if (!loc) {
                console.log(`[wf] no ${re} in view`);
                continue;
            }
            const before = pos(sdk);
            const res = await sdk.sendInteractLoc(loc.x, loc.z, (loc as any).id, 1).catch((e: Error) => ({ success: false, message: e.message }));
            console.log(`[wf] ${re} op1: ` + JSON.stringify({ loc: { x: loc.x, z: loc.z, name: loc.name }, res }));
            await sdk.waitForTicks(12).catch(() => null);
            const after = pos(sdk);
            console.log(`[wf] ${re}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
            if (after && Math.abs(after.z - (before?.z ?? 0)) > 500) break; // we are in the dungeon
        }
        dump(sdk, 'after-dungeon-try');
        const golrie = sdk.findNearbyNpc(/golrie/i);
        console.log('[wf] golrie: ' + JSON.stringify(golrie ? { x: golrie.x, z: golrie.z } : null));
    }

    if (STAGE === 'book') {
        await bot.walkTo(BOOKCASE.x, BOOKCASE.z, 3, { timeout: 150_000 });
        dump(sdk, 'at-bookcase-ground');
        // The quest bookcase is on floor 1 (`#1989` at 2520,3426 L1): climb first.
        if (pos(sdk)?.level === 0) {
            const stairs = sdk.findNearbyLoc(/stairs|staircase/i);
            if (stairs) {
                const opt = (stairs.optionsWithIndex ?? []).find((o: any) => /climb-up/i.test(o.text))?.opIndex ?? 1;
                const up = await sdk.sendInteractLoc(stairs.x, stairs.z, (stairs as any).id, opt).catch((e: Error) => ({ success: false, message: e.message }));
                console.log('[wf] climb stairs: ' + JSON.stringify(up));
                await sdk.waitForTicks(6).catch(() => null);
            }
            await bot.walkTo(BOOKCASE.x, BOOKCASE.z, 2, { timeout: 30_000 }).catch(() => null);
        }
        dump(sdk, 'at-bookcase');
        const bookcase = placed('loc', /^bookcase$/i, BOOKCASE, { level: 1 });
        console.log('[wf] bookcase row: ' + JSON.stringify(bookcase));
        const res = await bot.interactLoc(/^bookcase$/i, /search/i).catch((e: Error) => ({ success: false, message: e.message }));
        console.log('[wf] search: ' + JSON.stringify(res));
        // The book arrives a tick *after* the message ("You find a book named 'Book on Baxtorian'").
        for (let t = 0; t < 8 && !sdk.findInventoryItem(/baxtorian/i); t++) await sdk.waitForTicks(1);
        dump(sdk, 'after-search');
        const book = sdk.findInventoryItem(/baxtorian/i);
        if (!book) {
            // "You find nothing of interest" here means the quest is still at stage 1 (Almera or the
            // raft/Hudon step did not land) — the stage-4 crate will refuse for the same reason, so
            // fail at the cause instead of 20 minutes downstream.
            throw new Error(`no Book on Baxtorian after searching the bookcase: ${recentMessages(sdk, 3).join(' | ')}`);
        }
        if (book) {
            console.log('[wf] book in pack: ' + book.name);
            const use = await sdk.sendUseItem(book.slot).catch((e: Error) => ({ success: false, message: String(e) }));
            console.log('[wf] read book: ' + JSON.stringify(use));
            await sdk.waitForCondition((s: any) => s.dialog?.isOpen || !!s.interface?.isOpen, 5000).catch(() => null);
            for (let page = 0; page < 12; page++) {
                const dlg = sdk.getDialog();
                if (!dlg?.isOpen) {
                    if (sdk.getState()?.interface?.isOpen) await sdk.sendCloseModal().catch(() => null);
                    break;
                }
                const pick = dlg.options.find((o: any) => /continue|click here/i.test(o.text)) ?? dlg.options[0];
                if (pick) await sdk.sendClickDialog(pick.index).catch(() => null);
                await sdk.waitForTicks(3).catch(() => null);
            }
            await bot.closeInterface().catch(() => null);
        }
        dump(sdk, 'after-read');
    }

    const end = sdk.getState();
    if (end?.player?.lifeId !== lifeId0) console.log('[wf] NOTE: died during the run');
    const logout = await sdk.sendClickComponent(2458);
    console.log('[wf] logout: ' + JSON.stringify(logout));
});
