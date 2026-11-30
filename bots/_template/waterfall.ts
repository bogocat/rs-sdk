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
import { findRoute } from '../../scripts/lib/route';
import { eatUp, stayAlive, survey } from './survival';
import {
    climb,
    hasItem,
    liveLocAt,
    placed,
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

        // From the island: rope on the crossing rock, which requires being inside the zone and
        // south of the rock (z greater than 3468).
        const rock = sdk.findNearbyLoc(/^rock$/i);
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

        // 1. get underground. Routing is per-plane (`findRoute` takes a level), so an upstairs
        // start would plan a route to the ladder on the floor above it and fail.
        for (let down = 0; down < 3 && (pos(sdk)?.level ?? 0) > 0; down++) {
            const stairs = sdk.findNearbyLoc(/stairs|staircase|ladder/i, { reachable: true });
            if (!stairs) break;
            const opt = (stairs.optionsWithIndex ?? []).find((o: any) => /climb-down/i.test(o.text))?.opIndex ?? 1;
            const res = await sdk.sendInteractLoc(stairs.x, stairs.z, (stairs as any).id, opt).catch(() => null);
            console.log('[wf] climb down: ' + JSON.stringify({ loc: stairs.name, ok: (res as any)?.success, pos: pos(sdk) }));
            await sdk.waitForTicks(6).catch(() => null);
        }

        if ((pos(sdk)?.z ?? 0) <= 6400) {
            const walk = await walkRoute(bot, sdk, LADDER, { preferDir: [-1, 0] });
            console.log('[wf] walk to cellar ladder: ' + JSON.stringify(walk));
            dump(sdk, 'at-ladder');
            const ladder = sdk.findNearbyLoc(/^ladder$/i, { reachable: true });
            if (!ladder) throw new Error(`no ladder in view at (${pos(sdk)?.x},${pos(sdk)?.z})`);
            const landing = await climb(bot, sdk, { ...ladder, name: ladder.name, debug: '', id: (ladder as any).id, ops: [], type: 'loc', level: 0, extra: 0 } as any, /climb-down/i);
            console.log('[wf] climbed down: ' + JSON.stringify(landing));
            // The landing tile is a hobgoblin spawn: move off it and top HP up.
            await eatUp(bot, sdk, 0.8);
        }
        dump(sdk, 'in-dungeon');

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
        const FORBIDDEN = /axe|pickaxe|knife|dagger|sword|scimitar|mace|hammer|staff|spear|halberd|javelin|dart|arrow|bow|rune|log|leather|needle|thread|armour|chain|plate|helm|shield|cape|kite|med helm|clue|scroll/i;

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
                await sdk.waitForTicks(5).catch(() => null);
                console.log('[wf] coffin: ' + JSON.stringify({ ok: (left as any)?.success, urn: hasItem(sdk, /urn/i), msgs: recentMessages(sdk, 3) }));
            }
        }

        dump(sdk, 'after-tomb');
        const inv = (sdk.getState()?.inventory ?? []).map((i: any) => i.name);
        console.log('[wf] RESULT urn=' + JSON.stringify(hasItem(sdk, /urn/i)) +
            ' amulet=' + JSON.stringify(hasItem(sdk, /amulet/i)) + ' pack=' + JSON.stringify(inv));
        if (!hasItem(sdk, /urn/i) || !hasItem(sdk, /amulet/i)) throw new Error(`tomb incomplete: urn=${hasItem(sdk, /urn/i)} amulet=${hasItem(sdk, /amulet/i)}`);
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
        dump(sdk, 'after-escape');
        console.log('[wf] escaped: ' + JSON.stringify({ from: before, to: pos(sdk) }));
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
        await sdk.waitForTicks(5).catch(() => null);
        dump(sdk, 'after-search');
        const book = sdk.findInventoryItem(/baxtorian/i);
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
