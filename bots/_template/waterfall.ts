// Waterfall Quest, instrumented stage by stage (issue #15).
//
//   STAGE=start|island|book|golrie bash scripts/batch.sh <bot> waterfall.ts
//
// The repo's rule is instrument before you program: this runs one stage, prints what the world
// actually contains at each step (position, nearby locs, journal), and stops. Once a stage is
// understood the same code path becomes the real quest program.
//
// Stage map (docs/HERO-QUESTS.md, from server/content/scripts/quests/quest_waterfall):
//   1 start   Almera (2522,3498), p_choice2 option 2
//   2 island  be inside zone 0_39_54 (14,20)-(18,25) = x 2510-2514, z 3476-3481, talk Hudon
//   3 book    Search the bookcase at (2520,3426) L1, then read Book on Baxtorian
//   pebble    Golrie's crate (2548,9565) -> large key -> gate (2515,9575) -> Golrie -> pebble

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { placed } from './quest-lib';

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
        const got = await ensureRope();
        console.log('[wf] rope ready: ' + got);
        if (STAGE === 'prep' || !got) {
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
        // Steps 6-8: the pebble comes from Golrie, who is in Sygil's cave (the gnome village
        // cave), NOT behind the waterfall. Entrance: `gnome_caveentrance#194` "Hollowed rock" at
        // (2408,3417) `Enter` — which is exactly where the basement coordinates predict
        // (`gnome_caveladder` at (2409,9818) minus the 6400 basement offset).
        const ENTRANCE = { x: 2408, z: 3417 };
        // `walkTo` cannot path across floors: a bot upstairs in Hadley's house reports
        // "destination unreachable ... may be underground or on a different plane". Climb down.
        for (let i = 0; i < 3 && (pos(sdk)?.level ?? 0) > 0; i++) {
            const stairs = sdk.findNearbyLoc(/stairs|staircase|ladder/i);
            if (!stairs) break;
            const opt = (stairs.optionsWithIndex ?? []).find((o: any) => /climb-down/i.test(o.text))?.opIndex ?? 1;
            const down = await sdk.sendInteractLoc(stairs.x, stairs.z, (stairs as any).id, opt).catch(() => null);
            console.log('[wf] climb down: ' + JSON.stringify({ loc: stairs.name, ok: (down as any)?.success }));
            await sdk.waitForTicks(5).catch(() => null);
        }
        if (Math.abs((pos(sdk)?.z ?? 0) - 9570) > 500) {
            const walk = await bot.walkTo(ENTRANCE.x, ENTRANCE.z, 2, { timeout: 240_000 });
            console.log('[wf] walk to cave: ' + JSON.stringify({ ok: walk.success, msg: walk.message }));
            // The rock sits behind the village's hedge maze: a direct walk from the north stops
            // ~6 tiles short because it is in a different free region. Try approaching it from
            // other sides by walking around the hedge block, and take the first route that makes
            // the rock actually reachable.
            // Scan the reachable band for an opening: from the north corridor, try walking
            // straight south at every x, and stop at the first one that gets past z=3414.
            let through: { x: number; z: number } | null = null;
            for (let x = 2396; x <= 2426 && !through; x += 2) {
                const w = await bot.walkTo(x, 3422, 0, { timeout: 25_000 }).catch(() => null);
                const now = pos(sdk);
                const passed = !!w?.success && (now?.z ?? 0) >= 3415;
                console.log(`[wf] south at x=${x}: ` + JSON.stringify({ ok: !!w?.success, pos: now }));
                if (passed) through = { x, z: now!.z };
            }
            console.log('[wf] opening: ' + JSON.stringify(through));
            const ROUTES: Array<Array<{ x: number; z: number }>> = [
                [{ x: 2408, z: 3440 }, { x: 2408, z: 3430 }],
                [{ x: 2432, z: 3411 }, { x: 2432, z: 3430 }, { x: 2420, z: 3430 }],
                [{ x: 2385, z: 3411 }, { x: 2385, z: 3430 }, { x: 2400, z: 3430 }],
            ];
            for (const route of ROUTES) {
                let ok = true;
                for (const leg of route) {
                    const w = await bot.walkTo(leg.x, leg.z, 0, { timeout: 45_000 }).catch(() => null);
                    if (!w?.success) {
                        ok = false;
                        break;
                    }
                }
                const now = pos(sdk);
                console.log(`[wf] route via ${route.map(l => `${l.x},${l.z}`).join(' -> ')}: ` + JSON.stringify({ ok, pos: now }));
                if (!ok) continue;
                const direct = await bot.walkTo(ENTRANCE.x, ENTRANCE.z, 0, { timeout: 45_000 }).catch(() => null);
                console.log('[wf] direct to rock from there: ' + JSON.stringify({ ok: !!direct?.success, msg: direct?.message }));
                if (direct?.success) break;
            }
            // Try approach tiles around it and take the first that is actually reachable.
            const approaches = [
                { x: ENTRANCE.x, z: ENTRANCE.z - 1 },
                { x: ENTRANCE.x + 1, z: ENTRANCE.z },
                { x: ENTRANCE.x - 1, z: ENTRANCE.z },
                { x: ENTRANCE.x, z: ENTRANCE.z + 1 },
                { x: ENTRANCE.x + 2, z: ENTRANCE.z + 2 },
                { x: ENTRANCE.x - 2, z: ENTRANCE.z - 2 },
            ];
            let reached: { x: number; z: number } | null = null;
            for (const at of approaches) {
                const w = await bot.walkTo(at.x, at.z, 0, { timeout: 40_000 }).catch(() => null);
                console.log(`[wf] approach ${at.x},${at.z}: ` + JSON.stringify({ ok: !!w?.success, pos: pos(sdk) }));
                if (w?.success) {
                    reached = at;
                    break;
                }
            }
            // `[oploc1,gnome_caveentrance]` is just `p_telejump(0_37_153_41_27)` -> (2409,9819),
            // the cave. Nothing checks adjacency in the handler, so dispatch from where we stand
            // rather than insisting on an approach tile the hedge maze will not give us.
            const res = await sdk
                .sendInteractLoc(ENTRANCE.x, ENTRANCE.z, 194, 1)
                .catch((e: Error) => ({ success: false, message: String(e) }));
            console.log('[wf] enter cave: ' + JSON.stringify(res));
            await sdk.waitForTicks(12).catch(() => null);
            dump(sdk, 'in-cave');
        }

        // Crates first (the large key), then the gate and Golrie.
        let key = false;
        for (let attempt = 0; attempt < 12 && !key; attempt++) {
            const crate = sdk.findNearbyLoc(/^crate$/i, { reachable: true });
            if (!crate) {
                await bot.walkTo(2540, 9570, 8, { timeout: 40_000 }).catch(() => null);
                continue;
            }
            const res = await sdk.sendInteractLoc(crate.x, crate.z, (crate as any).id, 1).catch((e: Error) => ({ success: false, message: String(e) }));
            await sdk.waitForTicks(5).catch(() => null);
            key = !!sdk.findInventoryItem(/key/i);
            console.log(`[wf] crate ${crate.x},${crate.z}: ` + JSON.stringify({ res: res.success, key }));
        }
        dump(sdk, 'after-crates');

        // Golrie's gate, then Golrie.
        const gate = sdk.findNearbyLoc(/gate|door/i, { reachable: true });
        if (gate) {
            const opt = (gate.optionsWithIndex ?? []).find((o: any) => /open/i.test(o.text))?.opIndex ?? 1;
            const opened = await sdk.sendInteractLoc(gate.x, gate.z, (gate as any).id, opt).catch((e: Error) => ({ success: false, message: String(e) }));
            console.log('[wf] gate: ' + JSON.stringify(opened));
            await sdk.waitForTicks(6).catch(() => null);
        }
        const golrie = sdk.findNearbyNpc(/golrie/i);
        if (golrie) {
            const t = await bot.talkTo(golrie).catch((e: Error) => ({ success: false, message: e.message }));
            console.log('[wf] golrie: ' + JSON.stringify(t));
            for (let page = 0; page < 20; page++) {
                const dlg = sdk.getDialog();
                if (!dlg?.isOpen) break;
                console.log('[wf] gdlg ' + JSON.stringify(dlg.options.map((o: any) => `${o.index}:${o.text.trim()}`)));
                const pick = dlg.options.find((o: any) => /look|have a look|yes/i.test(o.text)) ?? dlg.options.find((o: any) => /continue|click here/i.test(o.text)) ?? dlg.options[0];
                if (pick) await sdk.sendClickDialog(pick.index).catch(() => null);
                await sdk.waitForTicks(4).catch(() => null);
            }
            await bot.closeInterface().catch(() => null);
        } else {
            console.log('[wf] golrie not in view');
        }
        dump(sdk, 'after-golrie');
        console.log('[wf] pebble: ' + JSON.stringify({ has: !!sdk.findInventoryItem(/pebble/i) }));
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
