declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import {
    chooseDialog,
    clearUi,
    countItem,
    getProgress,
    hasItem,
    interactLoc,
    pickUp,
    saveProgress,
    seek,
    blockQuest,
    questPoints,
    questState,
    startProgress,
    talkTo,
    useItemOnNpc,
    useItemOnLoc,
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

// Locations from wiki/quests/cooks-assistant.md and the npc docs. The fields are searched,
// not single tiles: chickens and cows wander, and a rebuilt map moves the spawn cluster.
const COOK = { x: 3209, z: 3215 }; // Lumbridge castle kitchen, ground floor
const CHICKEN_SPOTS = [
    // Scouted 2026-11-28: chickens + eggs on the ground live here, not at the wiki's
    // "northeast of Lumbridge" note (that coordinate is ~40 tiles off on this map).
    { x: 3230, z: 3295 },
    { x: 3225, z: 3300 },
    { x: 3240, z: 3290 },
];
const COW_SPOTS = [
    { x: 3255, z: 3280 }, // Lumbridge cow field (verified by the combat runs)
    { x: 3245, z: 3290 },
    { x: 3265, z: 3270 },
];
const WHEAT_SPOTS = [
    // Wheat field scouted at (3205-3230, 3340-3355); dark wizards patrol the north edge.
    { x: 3205, z: 3345 },
    { x: 3215, z: 3350 },
    { x: 3210, z: 3340 },
];
const WINDMILL_SPOTS = [
    // Not yet located; the mill should stand at the north end of the wheat field.
    { x: 3225, z: 3362 },
    { x: 3235, z: 3358 },
    { x: 3215, z: 3368 },
    { x: 3245, z: 3365 },
];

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
    if (progress.stage <= 0) {
        const walk = await bot.walkTo(COOK.x, COOK.z, 3, { timeout: 60_000 });
        if (!walk.success) throw new Error(`cannot reach the Cook (${COOK.x},${COOK.z}): ${walk.message}`);
        const talk = await talkTo(bot, sdk, /^cook$/i, { options: /what's wrong|help|yes/i });
        console.log(`[quest] cook dialog: ${JSON.stringify(talk.texts.slice(0, 8))}`);
        if (!talk.ok) throw new Error(`cannot talk to the Cook: ${talk.message}`);
        await step(1, 'spoke to the Cook');
    }

    // --- stage 1: bucket of milk ----------------------------------------------------
    if (progress.stage <= 1 && countItem(sdk, /^bucket of milk$/i) === 0) {
        if (!hasItem(sdk, /^bucket$/i)) {
            console.log('[quest] no empty bucket — the tutorial kit provides one; buying is a repair task');
        } else {
            // The wiki says "dairy cow"; this content names the animal "Cow" and - checked
            // against the unpacked npc config - exposes only Attack (op2), no Milk option
            // (`grep -c 'op1=Milk' all.npc` = 0 at the time of writing). So the milk step is
            // not merely hard here, it is unimplemented: fail fast and record it, instead of
            // burning a session rediscovering that.
            const cow = await seek(
                bot,
                sdk,
                COW_SPOTS,
                s => s.findNearbyNpc(/^cow$/i, { reachable: true }) ?? s.findNearbyNpc(/dairy cow/i, { reachable: true })
            );
            if (!cow) {
                blockQuest(BOT, QUEST, 'no cow in the Lumbridge field');
                throw new Error('no cow found in the Lumbridge cow field');
            }
            const hasMilkOpt = (cow.optionsWithIndex ?? []).some(o => /milk/i.test(o.text));
            const milked = hasMilkOpt
                ? await bot.interactNpc(cow, (cow.optionsWithIndex ?? []).find(o => /milk/i.test(o.text))!.opIndex).then(r => r.success)
                : await useItemOnNpc(bot, sdk, /^bucket$/i, /^cow$|dairy cow/i);
            await sdk.waitForTicks(2).catch(() => {});
            if (!milked) console.log('[quest] use bucket-on-dairy-cow rejected');
            if (countItem(sdk, /^bucket of milk$/i) > 0) {
                await step(2, 'milked a cow');
            } else {
                blockQuest(
                    BOT,
                    QUEST,
                    'milk is unobtainable in this content build: the Cow npc exposes no Milk option (op1=Milk count = 0)'
                );
                throw new Error('Cook\'s Assistant is not completable here: no npc offers Milk');
            }
        }
    }

    // --- stage 2: egg ---------------------------------------------------------------
    if (progress.stage <= 2 && countItem(sdk, /^egg$/i) === 0) {
        const egg = await seek(bot, sdk, CHICKEN_SPOTS, s => s.findGroundItem(/^egg$/i, { reachable: true }) ?? s.findGroundItem(/^egg$/i));
        if (!egg) throw new Error('no egg on the ground at the chicken farm');
        if (await pickUp(bot, sdk, /^egg$/i)) await step(3, 'picked up an egg');
        else console.log('[quest] egg pickup failed');
    }

    // --- stage 3: pot of flour (grain → hopper → bin) --------------------------------
    if (progress.stage <= 3 && countItem(sdk, /^pot of flour$/i) === 0) {
        if (!hasItem(sdk, /^pot$/i)) throw new Error('no empty pot for the flour');
        if (countItem(sdk, /^grain$/i) === 0) {
            // Grain is picked from the wheat locs themselves (no ground spawn to take).
            const wheatLoc = await seek(
                bot,
                sdk,
                WHEAT_SPOTS,
                s => s.findNearbyLoc(/wheat/i, { reachable: true }) ?? s.findNearbyLoc(/wheat/i)
            );
            if (!wheatLoc) throw new Error('no wheat found in the field');
            const before = countItem(sdk, /^grain$/i);
            await bot.interactLoc(wheatLoc, /pick/i).catch(() => null);
            await sdk
                .waitForCondition((s: any) => (s?.inventory ?? []).some((i: any) => /^grain$/i.test(i.name)), 8000)
                .catch(() => {});
            if (countItem(sdk, /^grain$/i) > before) await step(4, 'picked grain');
            if (countItem(sdk, /^grain$/i) === 0) throw new Error('could not obtain grain from the wheat field');
        } else {
            await step(4, 'already carrying grain');
        }

        // Windmill: use grain on the hopper (top floor), operate the controls, collect from
        // the bin on the ground floor with the pot.
        const mill = await seek(bot, sdk, WINDMILL_SPOTS, s => s.findNearbyLoc(/hopper|windmill/i, { reachable: true }) ?? s.findNearbyLoc(/hopper|windmill/i));
        if (!mill) throw new Error('no windmill/hopper found');
        const hopper = await interactLoc(bot, sdk, /hopper/i, /fill|use/i).catch(() => false);
        if (!hopper) await useItemOnLoc(bot, sdk, /^grain$/i, /hopper/i).catch(() => false);
        await interactLoc(bot, sdk, /hopper controls|controls|lever/i, /operate|pull/i).catch(() => false);

        const bin = await interactLoc(bot, sdk, /flour bin|bin/i, /empty|fill|take/i).catch(() => false);
        if (!bin) await useItemOnLoc(bot, sdk, /^pot$/i, /flour bin|bin/i).catch(() => false);
        await sdk.waitForTicks(2).catch(() => {});
        if (countItem(sdk, /^pot of flour$/i) > 0) await step(5, 'milled grain into a pot of flour');
        else console.log('[quest] flour step incomplete (hopper/bin interaction needs discovery)');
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
