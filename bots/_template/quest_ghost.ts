declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import {
    blockQuest,
    clearUi,
    questPoints,
    questState,
    countItem,
    getProgress,
    hasItem,
    interactLoc,
    pickUp,
    saveProgress,
    seek,
    startProgress,
    talkTo,
    talkUntil,
    waitForNpc,
    useItemOnLoc,
} from './quest-lib';

// The Restless Ghost — the first *completable* hero quest (docs/HERO-QUESTS.md step 2b).
//
//   bash scripts/batch.sh <bot> quest_ghost.ts
//
// Why this one: no items required, no unavoidable combat (a level-13 skeleton spawns when the
// skull is taken — evade or eat), 1,125 Prayer xp and a quest point. Prayer is otherwise slow
// and expensive to train, so this is the cheapest Prayer level in the game.
//
// Stages are resumable via bots/<bot>/quests.json, and completion is only claimed when the
// reward xp actually moves.

const QUEST = 'restless_ghost';
const BOT = process.env.BOT_USERNAME ?? 'bot';
const REWARD_XP = 1125;

// Father Aereck / Father Urhney coordinates come from wiki/npcs/*.md (the quest page only says
// "Lumbridge chapel" and "swamp"). The graveyard coffin, the ladder and the altar are found by
// scanning around those anchors, because the loc names differ between content revisions.
const CHAPEL = { x: 3244, z: 3206 };
const URHNEY = { x: 3235, z: 3153 };
const GRAVEYARD = [
    { x: 3244, z: 3200 },
    { x: 3248, z: 3196 },
    { x: 3240, z: 3203 },
];
// Wizard's Tower is "south of Draynor Village"; the basement is reached by a ladder.
// Scouted 2026-11-28: the tower is at (3105,3160) with a Ladder@4 and Staircase@5 indoors.
const WIZARD_TOWER_TOWN = [
    { x: 3105, z: 3160 },
    { x: 3110, z: 3170 },
];

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');

    let progress = getProgress(BOT, QUEST) ?? startProgress(BOT, QUEST);
    progress.attempts++;
    const prayerBefore = sdk.getSkill('Prayer')?.experience ?? 0;

    const step = (stage: number, evidence: string) => {
        // Advancing a stage clears any earlier block: the block was a snapshot of a failure
        // that no longer describes this quest's state.
        const { blocked, blockedReason, ...rest } = progress as any;
        progress = { ...rest, stage, evidence, updatedAt: new Date().toISOString() };
        saveProgress(BOT, progress);
        console.log(`[ghost] stage ${stage}: ${evidence}`);
    };

    const journal = questState(sdk, /restless ghost/i);
    console.log(`[ghost] journal: ${JSON.stringify(journal)} questPoints=${questPoints(sdk)} (ledger stage ${progress.stage})`);
    if (journal.status === 'complete') {
        progress = { ...progress, complete: true, evidence: 'journal says complete', updatedAt: new Date().toISOString() };
        saveProgress(BOT, progress);
        console.log('[ghost] already complete per the quest journal');
        await sdk.sendClickComponent(2458);
        return progress;
    }
    console.log(`[ghost] start at stage ${progress.stage}, amulet=${countItem(sdk, /ghostspeak/i)}, skull=${countItem(sdk, /skull/i)}`);

    // --- stage 0: accept from Father Aereck -----------------------------------------
    // Deliberately NOT gated on the ledger. A previous run recorded "spoke to Aereck" while
    // taking a lore branch that never sets %prieststart, so trusting the ledger skipped the
    // only step that starts the quest and every later step failed for an unrelated-looking
    // reason. Re-talking is one dialog and is safe when already started: the server switches
    // to the "already started" branch.
    {
        const walk = await bot.walkTo(CHAPEL.x, CHAPEL.z, 3, { timeout: 90_000 });
        if (!walk.success) throw new Error(`cannot reach the Lumbridge chapel: ${walk.message}`);
        // Aereck's first page is "Who's Saradomin?" / "Nice place you've got here." /
        // "I'm looking for a quest!" - only the last one sets %prieststart. An earlier run
        // picked the lore branch (because "who" scored as a positive keyword) and left the
        // quest var at 0, which made every later step fail for an unrelated-looking reason.
        // Prefer must therefore name the quest intent explicitly, and it has to sit in the
        // OPTIONS argument - a copy of it inside the callback is unreachable code.
        const talk = await talkUntil(bot, sdk, /father aereck/i, () => {
            const msgs = (sdk.getState()?.gameMessages ?? []).slice(-12).map((m: any) => m.text).join(' ');
            return /urhney|swamp/i.test(msgs);
            // One conversation only: re-talking after the var is set switches Aereck to his
            // "already started" branch, which re-asks a lore question and pollutes the trace.
        }, { maxTries: 1, prefer: /quest|job|ghost|urhney|help|problem/i });
        console.log(`[ghost] aereck dialog: ${JSON.stringify(talk.texts)}`);
        await step(1, 'spoke to Father Aereck');
    }

    // --- stage 1: Ghostspeak amulet from Father Urhney -------------------------------
    // Gated on the LEDGER, not on item presence. The amulet is worn after stage 2, and
    // presence checks are unreliable across a death or takeover (the client can miss an
    // equipped item), which made the bot re-run this conversation and block itself even
    // though it had the amulet on. The ledger is the durable record.
    if (!hasItem(sdk, /ghostspeak/i) && progress.stage < 2) {
        // Urhney lives indoors: arrive, open the door, step in. Interacting through a closed
        // door is rejected in a way that reads as "no NPC here".
        const walk = await bot.walkTo(URHNEY.x, URHNEY.z, 3, { timeout: 90_000 });
        if (!walk.success) throw new Error(`cannot reach Father Urhney (${URHNEY.x},${URHNEY.z}): ${walk.message}`);
        await interactLoc(bot, sdk, /^door$/i, /open/i).catch(() => false);
        const inside = await bot.walkTo(URHNEY.x, URHNEY.z, 1, { timeout: 30_000 }).catch(() => ({ success: false }));
        console.log(`[ghost] stepped inside: ${inside.success}`);
        await waitForNpc(sdk, /father urhney/i);

        // His real branches are option 3 of a p_choice3 ("Father Aereck sent me to talk to
        // you." / "I've lost the amulet."), which is exactly the index the raw
        // sendClickDialog() path could not click. clickDialogText() uses the guarded click.
        const talk = await talkUntil(bot, sdk, /father urhney/i, () => hasItem(sdk, /ghostspeak/i), {
            maxTries: 4,
            prefer: /amulet|lost|aereck|sent|ghost|graveyard/i,
        });
        console.log(`[ghost] urhney dialog (${talk.tries} tries): ${JSON.stringify(talk.texts.slice(-6))}`);
        if (!hasItem(sdk, /ghostspeak/i)) {
            const st = sdk.getState();
            console.log(
                `[ghost] diagnostic pos=(${st?.player?.worldX},${st?.player?.worldZ}) npcs=${JSON.stringify((st?.nearbyNpcs ?? []).map((n: any) => `${n.name}@${n.distance}`).slice(0, 6))}`
            );
            blockQuest(BOT, QUEST, 'Father Urhney did not hand over the ghostspeak amulet');
            throw new Error('no ghostspeak amulet after talking to Father Urhney');
        }
        await step(2, 'received the ghostspeak amulet');
    } else if (progress.stage < 2) {
        // It may already be worn from an earlier session; record the fact rather than
        // re-running the conversation (which now only offers joke branches).
        await step(2, 'already carrying the ghostspeak amulet');
    }

    // --- stage 2: equip amulet, speak to the ghost -----------------------------------
    if (countItem(sdk, /skull/i) === 0 || progress.stage <= 2) {
        if (!hasItem(sdk, /ghostspeak/i)) {
            const inv = (sdk.getState()?.equipment ?? []).some(i => /ghostspeak/i.test(i.name));
            if (!inv) throw new Error('ghostspeak amulet is missing from inventory and equipment');
        } else {
            const eq = await bot.equipItem(/ghostspeak/i).catch(() => null);
            console.log(`[ghost] equip amulet: success=${!!eq?.success}`);
        }
        const coffin = await seek(bot, sdk, GRAVEYARD, s => s.findNearbyLoc(/coffin/i, { reachable: true }) ?? s.findNearbyLoc(/coffin/i));
        if (!coffin) throw new Error('no coffin loc found in the graveyard behind the chapel');
        // The coffin is opened (or searched) before the ghost will talk.
        const optText = (coffin.optionsWithIndex ?? []).map(o => o.text).join(', ');
        console.log(`[ghost] coffin options: ${optText}`);
        const opened = await interactLoc(bot, sdk, /coffin/i, /open|search/i).catch(() => false);
        console.log(`[ghost] opened coffin: ${opened}`);
        const talk = await talkUntil(bot, sdk, /restless ghost|ghost/i, () => false, {
            maxTries: 1,
            prefer: /skull|wizard|help|yes|no/i,
        });
        console.log(`[ghost] ghost dialog: ${JSON.stringify(talk.texts.slice(0, 8))}`);
        // The ghost's dialog is the evidence here: it only mentions the stolen skull once the
        // quest is in progress and the amulet is worn.
        const mentioned = talk.texts.some(t => /skull|wizard/i.test(t));
        if (!talk.ok || !mentioned) {
            console.log('[ghost] ghost did not describe the skull — continuing anyway, the altars step will prove it');
        }
        await step(3, `spoke to the ghost (mentions skull: ${mentioned})`);
    }

    // --- stage 3: the skull from the Wizard's Tower basement -------------------------
    if (countItem(sdk, /skull/i) === 0) {
        // Deliberately accept an *unreachable* match: the ladder sits behind a closed door,
        // so requiring reachability made the tower look absent even while standing in it.
        const found = await seek(bot, sdk, WIZARD_TOWER_TOWN, s => s.findNearbyLoc(/ladder/i) ?? s.findNearbyLoc(/staircase/i));
        if (!found) throw new Error("no Wizard's Tower / ladder found near Draynor");
        // Walk in and go down.
        await interactLoc(bot, sdk, /^door$/i, /open/i).catch(() => false);
        await bot.walkTo(3105, 3161, 1, { timeout: 30_000 }).catch(() => ({ success: false }));
        // Descend: ladder down into the basement.
        const down = await interactLoc(bot, sdk, /ladder/i, /climb.down|down/i).catch(() => false);
        console.log(`[ghost] ladder down: ${down}`);
        await sdk.waitForTicks(3).catch(() => {});
        const state = sdk.getState();
        console.log(`[ghost] position after ladder: ${state?.player?.worldX},${state?.player?.worldZ}`);

        const taken = await interactLoc(bot, sdk, /altar/i, /search/i).catch(() => false);
        if (!taken) await pickUp(bot, sdk, /skull/i).catch(() => false);
        await sdk.waitForTicks(2).catch(() => {});
        if (countItem(sdk, /skull/i) > 0) {
            await step(4, 'took the skull from the altar');
        } else {
            console.log('[ghost] skull not obtained (altar interaction needs discovery)');
        }
    }

    // --- stage 4: return the skull ---------------------------------------------------
    if (countItem(sdk, /skull/i) > 0) {
        const coffin = await seek(bot, sdk, GRAVEYARD, s => s.findNearbyLoc(/coffin/i, { reachable: true }) ?? s.findNearbyLoc(/coffin/i));
        if (!coffin) throw new Error('cannot find the coffin again for the hand-in');
        const used = await useItemOnLoc(bot, sdk, /skull/i, /coffin/i).catch(() => false);
        console.log(`[ghost] used skull on coffin: ${used}`);
        await clearUi(bot, sdk);
    }

    const gained = (sdk.getSkill('Prayer')?.experience ?? 0) - prayerBefore;
    if (gained >= REWARD_XP) {
        progress = { ...progress, stage: 5, complete: true, evidence: `prayer +${gained}`, updatedAt: new Date().toISOString() };
        saveProgress(BOT, progress);
        console.log(`[ghost] COMPLETE: prayer +${gained} xp`);
    } else {
        console.log(`[ghost] prayer +${gained} (need ${REWARD_XP}) — progress saved at stage ${progress.stage}`);
    }

    const logout = await sdk.sendClickComponent(2458);
    console.log('[ghost] logout: ' + JSON.stringify(logout));
    console.log(`[ghost] journal after run: ${JSON.stringify(questState(sdk, /restless ghost/i))} questPoints=${questPoints(sdk)}`);
    console.log('[ghost] ledger: ' + JSON.stringify(getProgress(BOT, QUEST)));

    if (gained < REWARD_XP) throw new Error(`quest not complete (stage ${progress.stage}); prayer +${gained}`);
    return getProgress(BOT, QUEST);
}, { timeout: 900_000 });
