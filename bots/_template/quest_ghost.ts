declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import {
    blockQuest,
    changeFloor,
    clearUi,
    questPoints,
    questState,
    countItem,
    getProgress,
    hasItem,
    saveProgress,
    startProgress,
    waitForNpc,
    hasItemCarried,
    placed,
    here,
    goTo,
    useLoc,
    useItemOnLocAt,
    liveLocAt,
    climb,
    talkPath,
    recentMessages,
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
//
// T2 run (2026-12-12, w23, `RS_BOT_ENV=bots/w23/bot.local.env RS_TIER=t2 bash scripts/batch.sh w23
// quest_ghost.ts`): PASS, the whole quest in 106 s — journal `complete`, Prayer +28,125 (client
// units), quest points 1 -> 2, and every stage ran on the portable path:
//
//   aereck: taken=["I'm looking for a quest!"]        (NPC from a prior, seen by the client)
//   urhney: amulet received, equip: true              (same)
//   ghost dialog: took the "tell me the problem" branch
//   skull taken at (3120,9567); skeleton spawned      (prior + findGroundItem)
//   used skull on coffin: true                        (/^coffin$/i, display name)
//   journal after run: complete, questPoints=2
//
// No staff command, no `server/content/**`, no `/api/exportCollision`, and no NPC/obj index row —
// the two lookups that used to make this program T1-only are gone.

const QUEST = 'restless_ghost';
const BOT = process.env.BOT_USERNAME ?? 'bot';
const REWARD_XP = 1125;

// Anchors only. Two things used to be looked up here and must not be (issue #45,
// docs/DIRECTIVE.md §4b): NPC spawns, which a client cache has no table for, and the loc/obj rows
// by *debug* name (`shutghostcoffin`, `wizards_tower_ladder`), which exist only in the server's
// pack/*.pack. So the NPCs are priors matched by observation, and every loc is a display name.
// Aereck (3244,3206) and Urhney (3235,3153) are the spawn points the wiki and the content index
// agree on; if one is missing the program walks on and says so, it does not conjure a row.
const CHAPEL = { x: 3244, z: 3206 };
const URHNEY = { x: 3235, z: 3153 };
// The skull is a map-placed ground item (obj 553) at (3120,9567) L0. A prior, then observation:
// `takeSkull` picks up whatever ground Skull the client can see from there.
const SKULL = { x: 3120, z: 9567 };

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

    // Every target in this quest is on the surface, and `goTo` refuses to cross floors: a bot that
    // finished a manor or dungeon quest parks upstairs and this program used to die with "bot is on
    // L2; climb first" before it asked anyone anything. Descend first, with the reach-rule logic.
    if (here(sdk).level > 0) {
        const at = await changeFloor(bot, sdk, 0);
        console.log(`[ghost] descended to L${at.level} (${at.x},${at.z})`);
    }

    // --- stage 0: accept from Father Aereck -----------------------------------------
    // Exact branch from areas/area_lumbridge/scripts/father_aereck.rs2: option 3 of a
    // p_choice3, "I'm looking for a quest!", is the only path that sets %prieststart = 1.
    // The first version used keyword scoring, which picked "Who's Saradomin?" (it contains
    // "who") and left the quest unstarted while the ledger said "spoke to Aereck". The
    // journal is the authority on whether this already happened.
    if (journal.status === 'not_started') {
        await goTo(bot, sdk, CHAPEL, 3);
        // talkPath waits for the NPC itself (waitForNpc, 12 ticks): the prior gets us to the spot,
        // the client's own entity list says whether he is there.
        if (!(await waitForNpc(sdk, /father aereck/i))) throw new Error(`no Father Aereck in view from (${CHAPEL.x},${CHAPEL.z})`);
        const talk = await talkPath(bot, sdk, /father aereck/i, [/^i'm looking for a quest/i]);
        console.log(`[ghost] aereck: taken=${JSON.stringify(talk.taken)} unmatched=${JSON.stringify(talk.unmatched)}`);
        await sdk.waitForTicks(2).catch(() => {});
        const now = questState(sdk, /restless ghost/i).status;
        if (now !== 'in_progress') throw new Error(`Aereck conversation did not start the quest (journal: ${now})`);
        await step(1, 'journal: in_progress after "I\'m looking for a quest!"');
    }

    // --- stage 1: Ghostspeak amulet from Father Urhney -------------------------------
    // father_urhney.rs2: at %prieststart=1 the branch is "Father Aereck sent me to talk to
    // you." then "He's got a ghost haunting his graveyard." (sets spoken_urhney, gives the
    // amulet). If the amulet was lost later, the branch is "I've lost the amulet.".
    // Evidence is the amulet itself, worn or carried (hasItem covers both).
    if (!hasItem(sdk, /ghostspeak/i)) {
        // He lives in a shack; walkTo opens doors on the way, and waitForNpc covers the
        // tick or two before an indoor NPC is published.
        await goTo(bot, sdk, URHNEY, 1);
        await waitForNpc(sdk, /father urhney/i);
        const talk = await talkPath(bot, sdk, /father urhney/i, [
            /^(father aereck sent me to talk to you|i've lost the amulet)/i,
            /^he's got a ghost haunting his graveyard/i,
        ]);
        console.log(`[ghost] urhney: taken=${JSON.stringify(talk.taken)} unmatched=${JSON.stringify(talk.unmatched)}`);
        await clearUi(bot, sdk);
        // "I've lost the amulet." hands it over with no second choice, so a 1-step path is ok.
        if (!hasItem(sdk, /ghostspeak/i)) {
            const st = sdk.getState();
            console.log(`[ghost] diagnostic pos=(${st?.player?.worldX},${st?.player?.worldZ}) npcs=${JSON.stringify((st?.nearbyNpcs ?? []).map((n: any) => `${n.name}@${n.distance}`).slice(0, 6))}`);
            throw new Error('no ghostspeak amulet after talking to Father Urhney');
        }
        await step(2, 'received the ghostspeak amulet');
    }

    // --- stages 2-4, rebuilt from the server script (quest_priest/scripts/*.rs2) -------
    // Facts the rs2 settles, replacing three wrong guesses in the first version:
    //   - the ghost is script-spawned (npc_add at 0_50_49_49_58 = (3249,3194)) when the coffin
    //     is opened or searched; it only talks sense with the amulet WORN;
    //   - the only branch that sets %prieststart = spoken_ghost (3) is
    //     "Yep, now tell me what the problem is." (-> priest_ghost_certain_task). Keyword
    //     scoring with `no` in prefer could pick "No, you sound like you're speaking nonsense";
    //   - the skull is a map-placed GROUND ITEM (obj 553 at (3120,9567) L0, `[opobj3,ghostskull]`),
    //     not an altar search. Taking it below stage 3 only shows "That skull looks scary";
    //     at stage 3 it spawns a level-13 skeleton at (3120,9565);
    //   - the "altar" is the OPENED coffin (loc_change shutghostcoffin -> restless_ghost_altar,
    //     300 ticks); the hand-in is skull-on-open-coffin, and using it on the shut one only
    //     says "Maybe I should open it first."
    // Display names, not debug names: the client index has `Coffin` and `Ladder`, never
    // `shutghostcoffin` / `wizards_tower_laddertop`, and the two tower ladders are distinguished by
    // *floor* (the anchor coordinate), not by name — one is `Climb-down` above, one is `Climb-up`
    // in the basement at (3103,9576), a different region rather than a different plane.
    const coffinRow = placed('loc', /^coffin$/i, CHAPEL, { level: 0 });
    const towerLadderDown = placed('loc', /^ladder$/i, { x: 3104, z: 3162 }, { level: 0, radius: 8 });
    const basementLadderUp = placed('loc', /^ladder$/i, { x: 3103, z: 9576 }, { level: 0, radius: 8 });
    const skullRow = SKULL;
    const inBasement = () => here(sdk).z > 6400;
    const eatIfHurt = async () => {
        const p = sdk.getState()?.player;
        if (p && p.hp <= Math.max(3, Math.floor(p.maxHp / 2))) {
            const food = (sdk.getState()?.inventory ?? []).find(i => /^(shrimps|bread|cooked .*|anchovies|trout|meat)$/i.test(i.name));
            if (food) {
                await bot.eatFood(food).catch(() => null);
                console.log(`[ghost] ate ${food.name} at hp ${p.hp}/${p.maxHp}`);
            }
        }
    };

    const ensureAmuletWorn = async () => {
        const worn = (sdk.getState()?.equipment ?? []).some((i: any) => /ghostspeak/i.test(i.name));
        if (worn) return;
        if (!hasItemCarried(sdk, /ghostspeak/i)) throw new Error('ghostspeak amulet neither worn nor carried');
        const eq = await bot.equipItem(/ghostspeak/i).catch(() => null);
        console.log(`[ghost] equip amulet: ${!!eq?.success}`);
    };

    const openCoffin = async () => {
        await goTo(bot, sdk, coffinRow, 2);
        const isOpen = () => (liveLocAt(sdk, coffinRow, /^coffin$/i)?.options ?? []).some((o: string) => /^close$/i.test(o));
        if (isOpen()) return;
        await useLoc(bot, sdk, coffinRow, /^open$/i);
        // "You open the coffin." arrives before the published loc list shows the swapped
        // loc (restless_ghost_altar, ops Close/Search). Acting on the stale shut coffin makes
        // the skull hand-in fail silently, so wait for the swap to be observable.
        for (let i = 0; i < 12 && !isOpen(); i++) await sdk.waitForTicks(1).catch(() => {});
        if (!isOpen()) throw new Error('coffin did not become open (no Close option observed)');
    };

    const speakToGhost = async () => {
        if (inBasement()) await climb(bot, sdk, basementLadderUp, /climb-up/i);
        await ensureAmuletWorn();
        await openCoffin();
        const ghost = await waitForNpc(sdk, /restless ghost/i, 15);
        if (!ghost) throw new Error('opened the coffin but no Restless ghost appeared');
        const talk = await talkPath(bot, sdk, /restless ghost/i, [/^yep, now tell me what the problem is/i]);
        console.log(`[ghost] ghost dialog: taken=${JSON.stringify(talk.taken)} unmatched=${JSON.stringify(talk.unmatched)}`);
        // Already at stage 3, the ghost has no choice page ("How are you doing finding my
        // skull?"), so "no choice taken and nothing unmatched" is also a pass.
        if (!talk.ok && talk.unmatched.length > 0) throw new Error(`ghost offered an unplanned choice: ${JSON.stringify(talk.unmatched)}`);
        await step(3, talk.ok ? 'ghost: took the "tell me the problem" branch' : 'ghost: no choice page (already past it)');
    };

    const takeSkull = async (): Promise<'taken' | 'too_early'> => {
        if (!inBasement()) {
            await clearUi(bot, sdk);
            await climb(bot, sdk, towerLadderDown, /climb-down/i);
        }
        await goTo(bot, sdk, skullRow, 1);
        const ground = sdk.findGroundItem(/^skull$/i);
        if (!ground) throw new Error(`the prior puts the skull at (${skullRow.x},${skullRow.z}); the client sees no ground Skull from (${here(sdk).x},${here(sdk).z})`);
        await bot.pickupItem(ground).catch(() => null);
        await sdk
            .waitForCondition((s: any) => (s?.inventory ?? []).some((i: any) => /^skull$/i.test(i.name)) || !!s?.dialog?.isOpen, 8000)
            .catch(() => {});
        if (countItem(sdk, /^skull$/i) > 0) return 'taken';
        const said = [...recentMessages(sdk), ...(((sdk.getState()?.dialog as any)?.text ?? []) as string[])].join(' ');
        console.log(`[ghost] skull not taken; server said: ${said.slice(-200)}`);
        await clearUi(bot, sdk);
        return 'too_early';
    };

    if (countItem(sdk, /^skull$/i) === 0) {
        // Try the skull first when we're already downstairs at stage 3: the server is the
        // oracle for %prieststart (the journal only shows in_progress), and "too scary"
        // is a cheap, unambiguous answer.
        if (progress.stage < 3 || !inBasement()) await speakToGhost();
        let r = await takeSkull();
        if (r === 'too_early') {
            console.log('[ghost] server refused the skull: quest var is below spoken_ghost; talking to the ghost');
            await speakToGhost();
            r = await takeSkull();
            if (r === 'too_early') {
                blockQuest(BOT, QUEST, 'skull refused after the ghost conversation: the "Yep, now tell me" branch did not set spoken_ghost');
                throw new Error('skull still refused after speaking to the ghost');
            }
        }
        await step(4, `took the skull at (${skullRow.x},${skullRow.z}); skeleton spawned`);
        // A level-13 skeleton spawns on pickup. Do not fight it at 10 HP: the basement ladder
        // is ~16 tiles away and the skeleton does not follow up a ladder.
        await eatIfHurt();
        await climb(bot, sdk, basementLadderUp, /climb-up/i);
        await eatIfHurt();
    }

    // --- stage 4 -> 5: skull into the OPEN coffin ------------------------------------
    if (countItem(sdk, /^skull$/i) > 0) {
        await openCoffin();
        const open = liveLocAt(sdk, coffinRow, /^coffin$/i);
        console.log(`[ghost] coffin options now: ${JSON.stringify(open?.options)}`);
        const used = await useItemOnLocAt(bot, sdk, /^skull$/i, coffinRow);
        console.log(`[ghost] used skull on coffin: ${used}`);
        await sdk.waitForCondition((s: any) => !(s?.inventory ?? []).some((i: any) => /^skull$/i.test(i.name)), 8000).catch(() => {});
        await clearUi(bot, sdk);
        await sdk.waitForTicks(3).catch(() => {});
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
