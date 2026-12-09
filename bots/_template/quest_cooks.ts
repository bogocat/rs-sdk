declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import {
    chooseDialog,
    clearUi,
    countItem,
    getProgress,
    pickUp,
    saveProgress,
    questPoints,
    questState,
    startProgress,
    talkTo,
    useItemOnNpc,
    hasItemCarried,
    placed,
    here,
    goTo,
    useLoc,
    useItemOnLocAt,
    liveLocAt,
    climb,
    recentMessages,
    talkPath,
    messagesSince,
} from './quest-lib';

// Cook's Assistant — the framework proof for hero accounts (docs/HERO-QUESTS.md step 2).
//
//   bash scripts/batch.sh <bot> quest_cooks.ts
//
// No combat, no gates: the Cook in Lumbridge castle wants an egg, a pot of flour and a
// bucket of milk. It is the right first quest because it exercises everything a hero
// program needs — multi-page dialog with option branches, item-on-NPC (milking), ground-item
// pickup (egg, grain), a multi-floor machine (windmill hopper → bin), and a reward that is
// the only completion oracle the server offers.
//
// Progress is staged in bots/<bot>/quests.json so a crashed or killed session resumes
// instead of replaying. Each stage records the evidence that completed it.

const QUEST = 'cooks_assistant';
const BOT = process.env.BOT_USERNAME ?? 'bot';

// Anchor only; every other target (pot, bucket, egg, cow field, wheat, the mill's three
// floors) is resolved through the world index (scripts/world-index.ts).
const COOK = { x: 3209, z: 3215 }; // Lumbridge castle kitchen, ground floor

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');

    let progress = getProgress(BOT, QUEST) ?? startProgress(BOT, QUEST);
    progress.attempts++;
    const cookBefore = sdk.getSkill('Cooking')?.experience ?? 0;

    const step = async (stage: number, evidence: string) => {
        const { blocked, blockedReason, ...rest } = progress as any;
        progress = { ...rest, stage, evidence, updatedAt: new Date().toISOString() };
        saveProgress(BOT, progress);
        console.log(`[quest] stage ${stage}: ${evidence}`);
    };

    const items = () => ({
        milk: countItem(sdk, /^bucket of milk$/i),
        egg: countItem(sdk, /^egg$/i),
        flour: countItem(sdk, /^pot of flour$/i),
        pot: countItem(sdk, /^pot$/i),
        bucket: countItem(sdk, /^bucket$/i),
        grain: countItem(sdk, /^grain$/i),
    });
    const journal = questState(sdk, /cook/i);
    console.log(`[quest] journal: ${JSON.stringify(journal)} questPoints=${questPoints(sdk)} (ledger stage ${progress.stage})`);
    if (journal.status === 'complete') {
        progress = { ...progress, complete: true, evidence: 'journal says complete', updatedAt: new Date().toISOString() };
        saveProgress(BOT, progress);
        console.log('[quest] already complete per the quest journal - nothing to do');
        await sdk.sendClickComponent(2458);
        return progress;
    }
    console.log(`[quest] start at stage ${progress.stage}, items ${JSON.stringify(items())}`);

    // --- stage 0: accept the quest from the Cook ------------------------------------
    if (journal.status === 'not_started') {
        const walk = await bot.walkTo(COOK.x, COOK.z, 3, { timeout: 60_000 });
        if (!walk.success) throw new Error(`cannot reach the Cook (${COOK.x},${COOK.z}): ${walk.message}`);
        // Exact branch from quests/quest_cook/scripts/quest_cook.rs2: "What's wrong?"
        // (p_choice4) then "Yes, I'll help you." (p_choice2) sets %cookquest = 1.
        const talk = await talkPath(bot, sdk, /^cook$/i, [/^what's wrong\?/i, /^yes, i'll help you/i]);
        console.log(`[quest] cook: taken=${JSON.stringify(talk.taken)} unmatched=${JSON.stringify(talk.unmatched)}`);
        await sdk.waitForTicks(2).catch(() => {});
        const now = questState(sdk, /cook/i).status;
        if (now !== 'in_progress') throw new Error(`the Cook conversation did not start the quest (journal: ${now})`);
        await step(1, "journal: in_progress after \"Yes, I'll help you.\"");
    }

    // --- ingredients are gated on the INVENTORY, not on ledger stages --------------
    // Items are the real state (the server's hand-in checks inv_total of each), and stage
    // gates went wrong in both directions: a stale stage skipped a missing item, a low stage
    // redid one already carried. The ledger keeps evidence; the inventory decides.

    // --- bucket of milk -------------------------------------------------------------
    // Cows here offer Milk (op1, upstream PR #118 "dairy cows can be milked"; the first
    // version of this script wrongly blocked the quest after grepping an older config).
    if (countItem(sdk, /^bucket of milk$/i) === 0) {
        if (!hasItemCarried(sdk, /^bucket$/i)) {
            // Chicken farm: buckets and eggs spawn on the ground here. A client's cache has no
            // ground-item table (the server places them), so the *coordinate* is the program's prior
            // and the *item* is observed: walk to the farm, pick up whatever bucket is lying there.
            const FARM = { x: 3229, z: 3299, level: 0 };
            await goTo(bot, sdk, FARM, 3);
            if (!(await pickUp(bot, sdk, /^bucket$/i))) throw new Error('no bucket on the ground at the chicken farm (3229,3299) — it may have been taken; it respawns');
        }
        // NPC rows are spawn points and cows wander, so: walk to the field from the index,
        // then use whichever cow is live and reachable.
        // Cows wander and a client's cache has no NPC spawn table: the field is the prior, the cow
        // is whatever the client can see.
        const COW_FIELD = { x: 3255, z: 3280, level: 0 };
        await goTo(bot, sdk, COW_FIELD, 5);
        const cow = sdk.findNearbyNpc(/^cow$/i, { reachable: true }) ?? sdk.findNearbyNpc(/^cow$/i);
        if (!cow) throw new Error('no live cow near the field at (3255,3280)');
        const milkOpt = (cow.optionsWithIndex ?? []).find(o => /^milk$/i.test(o.text));
        if (milkOpt) await bot.interactNpc(cow, milkOpt.opIndex).catch(() => null);
        else await useItemOnNpc(bot, sdk, /^bucket$/i, /^cow$/i);
        await sdk.waitForCondition((st: any) => (st?.inventory ?? []).some((i: any) => /^bucket of milk$/i.test(i.name)), 10000).catch(() => {});
        if (countItem(sdk, /^bucket of milk$/i) === 0) throw new Error(`milking gave no milk: ${recentMessages(sdk, 3).join(' | ')}`);
        await step(2, 'milked a cow');
    }

    // --- egg: a map-placed ground item at the chicken farm --------------------------
    if (countItem(sdk, /^egg$/i) === 0) {
        const FARM = { x: 3229, z: 3299, level: 0 };
        await goTo(bot, sdk, FARM, 3);
        if (!(await pickUp(bot, sdk, /^egg$/i))) throw new Error('no egg on the ground at the chicken farm (3229,3299); taken by someone - it respawns');
        await step(3, 'picked up an egg at the chicken farm');
    }

    // --- stage 3: pot of flour (grain -> hopper L2 -> controls L2 -> flour bin L0) -----
    // Every target here is map-placed, so it comes from the world index, not a scan
    // (scripts/world-index.ts). The first version "could not find the windmill" because the
    // hopper is on L2 of the Lumbridge mill at (3166,3307): inside the box scout.ts had walked,
    // invisible from the ground floor. Mechanics from general_use/scripts/windmills.rs2:
    // grain-on-hopper sets %hopper_full, Operate on the controls moves it to %flour, and the
    // L0 bin's Empty (needs an empty pot) turns one %flour into a pot of flour.
    if (countItem(sdk, /^pot of flour$/i) === 0) {
        if (!hasItemCarried(sdk, /^pot$/i)) {
            // The Lumbridge kitchen has pots on the floor by the Cook — same rule: coordinate is a
            // prior, the pot is observed.
            await goTo(bot, sdk, { ...COOK, level: 0 }, 3);
            if (!(await pickUp(bot, sdk, /^pot$/i))) throw new Error('no pot on the kitchen floor near the Cook');
        }
        const MILL = { x: 3166, z: 3306 };
        // Display names, not debug names. `hopper_lumbridge` / `millbase` are the *debug* names from the
        // server's `pack/*.pack`, which a client's cache does not carry (docs/DIRECTIVE.md, #43) — the
        // display names are "Hopper" and "Flour bin", and matching those works on either source.
        const hopperRow = placed('loc', /^hopper$/i, MILL, { level: 2 });
        const controlsRow = placed('loc', /^hopper controls$/i, MILL, { level: 2, radius: 4 });
        const binRow = placed('loc', /^flour bin$/i, MILL, { level: 0, radius: 4 });
        const ladder = (level: number) => placed('loc', /^ladder$/i, MILL, { level, radius: 6 });
        // `/^wheat$/` matched only because the *content* index carries the debug name `wheat`; the
        // client index carries the display name `Wheat` (#43). Always match display names, case-insensitively.
        const wheatRow = placed('loc', /^wheat$/i, MILL, { level: 0 });

        // The quest needs one flour; a bin may already hold some from an earlier run (%flour is
        // a player var), so try the bin first when we are on the ground floor.
        const tryBin = async () => {
            if (here(sdk).level !== 0) return false;
            await goTo(bot, sdk, binRow, 1);
            const live = liveLocAt(sdk, binRow, /^flour bin$/i);
            const rejectedBefore = (sdk.getState() as any)?.opFeedback?.opRejectedCount ?? 0;
            const ok = await useLoc(bot, sdk, binRow, /^empty$/i);
            const rejected = ((sdk.getState() as any)?.opFeedback?.opRejectedCount ?? 0) - rejectedBefore;
            console.log(`[quest] flour bin live=${live?.id}@(${live?.x},${live?.z}) ops=${JSON.stringify(live?.options)} interact=${ok} rejected+${rejected}`);
            await sdk.waitForCondition((st: any) => (st?.inventory ?? []).some((i: any) => /^pot of flour$/i.test(i.name)), 6000).catch(() => {});
            console.log(`[quest] flour bin: ${recentMessages(sdk, 2).join(' | ')}`);
            return countItem(sdk, /^pot of flour$/i) > 0;
        };

        // Floor-aware: a session can end (and resume) on any floor of the mill, and the hopper
        // can already hold grain from an interrupted run (%hopper_full is a player var).
        const toFloor = async (target: number) => {
            for (let guard = 0; guard < 4 && here(sdk).level !== target; guard++) {
                const lvl = here(sdk).level;
                await climb(bot, sdk, ladder(lvl), lvl < target ? /^climb-up$/i : /^climb-down$/i);
            }
            if (here(sdk).level !== target) throw new Error(`could not reach mill floor L${target} (on L${here(sdk).level})`);
        };
        const pickGrain = async () => {
            await toFloor(0);
            await goTo(bot, sdk, wheatRow, 1);
            const live = liveLocAt(sdk, wheatRow, /^wheat$/i) ?? sdk.findNearbyLoc(/^wheat$/i, { reachable: true });
            if (!live) throw new Error(`no live wheat near (${wheatRow.x},${wheatRow.z})`);
            await bot.interactLoc(live, /pick/i).catch(() => null);
            await sdk.waitForCondition((st: any) => (st?.inventory ?? []).some((i: any) => /^grain$/i.test(i.name)), 8000).catch(() => {});
            if (countItem(sdk, /^grain$/i) === 0) throw new Error(`picking wheat gave no grain: ${recentMessages(sdk, 3).join(' | ')}`);
            await step(4, `picked grain at (${wheatRow.x},${wheatRow.z})`);
        };
        const milled = /grain slides down the chute|flour bin downstairs is (now )?full/i;
        const emptyHopper = /operate the empty hopper/i;
        const operate = async (): Promise<'milled' | 'empty'> => {
            await toFloor(2);
            if (countItem(sdk, /^grain$/i) > 0) {
                const filled = await useItemOnLocAt(bot, sdk, /^grain$/i, hopperRow);
                await sdk.waitForTicks(2).catch(() => {});
                console.log(`[quest] grain on hopper: ${filled} | ${recentMessages(sdk, 1).join(' | ')}`);
            }
            // The controls answer after a walk + p_arrivedelay; poll for the server's message
            // instead of a fixed wait (3 ticks was too short and read as "did not mill"). A
            // click straight after the grain-in-hopper animation can be dropped, so re-click.
            const since = messagesSince(sdk);
            const fresh = () => since().join(' | ');
            let op = false;
            for (let attempt = 0; attempt < 3 && !milled.test(fresh()) && !emptyHopper.test(fresh()); attempt++) {
                op = await useLoc(bot, sdk, controlsRow, /^operate$/i);
                for (let i = 0; i < 10 && !milled.test(fresh()) && !emptyHopper.test(fresh()); i++) await sdk.waitForTicks(1).catch(() => {});
            }
            console.log(`[quest] operate controls (ok=${op}): ${fresh()}`);
            if (milled.test(fresh())) return 'milled';
            if (emptyHopper.test(fresh())) return 'empty';
            throw new Error(`hopper controls gave no recognisable answer: ${fresh()}`);
        };

        await toFloor(0);
        if (!(await tryBin())) {
            let r = await operate();
            if (r === 'empty') {
                await pickGrain();
                r = await operate();
                if (r === 'empty') throw new Error('hopper still empty after adding grain');
            }
            await toFloor(0);
            if (!(await tryBin())) throw new Error(`flour bin gave no flour: ${recentMessages(sdk, 3).join(' | ')}`);
        }
        await step(5, 'milled grain into a pot of flour');
    }

    // --- stage 4: hand in ------------------------------------------------------------
    const inv = items();
    console.log(`[quest] inventory before hand-in: ${JSON.stringify(inv)}`);
    if (inv.milk > 0 && inv.egg > 0 && inv.flour > 0) {
        await clearUi(bot, sdk);
        const walk = await bot.walkTo(COOK.x, COOK.z, 3, { timeout: 60_000 });
        if (!walk.success) throw new Error(`cannot return to the Cook: ${walk.message}`);
        const talk = await talkTo(bot, sdk, /^cook$/i, { options: /yes|here|have/i });
        console.log(`[quest] hand-in dialog: ${JSON.stringify(talk.texts.slice(0, 8))}`);
        await chooseDialog(sdk, /yes|thank/i).catch(() => null);

        const gained = (sdk.getSkill('Cooking')?.experience ?? 0) - cookBefore;
        if (gained >= 300) {
            progress = { ...progress, stage: 5, complete: true, evidence: `cooking +${gained}`, updatedAt: new Date().toISOString() };
            saveProgress(BOT, progress);
            console.log(`[quest] COMPLETE: cooking +${gained} xp`);
        } else {
            console.log(`[quest] hand-in produced ${gained} cooking xp (expected 300)`);
        }
    } else {
        console.log('[quest] not enough ingredients yet — progress saved, next session resumes');
    }

    const logout = await sdk.sendClickComponent(2458);
    console.log('[quest] logout: ' + JSON.stringify(logout));

    console.log(`[quest] journal after run: ${JSON.stringify(questState(sdk, /cook/i))} questPoints=${questPoints(sdk)}`);
    const final = getProgress(BOT, QUEST);
    console.log('[quest] ledger: ' + JSON.stringify(final));
    // The only success claim: the reward xp moved.
    if ((sdk.getSkill('Cooking')?.experience ?? 0) - cookBefore < 300) {
        throw new Error(`quest not complete (stage ${final?.stage}); cooking +${(sdk.getSkill('Cooking')?.experience ?? 0) - cookBefore}`);
    }
    return final;
}, { timeout: 900_000 });
