declare const process: { env: Record<string, string | undefined> };

import type { BotActions } from '../../sdk/actions';
import type { BotSDK } from '../../sdk/index';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

// Quest runner library (docs/HERO-QUESTS.md step 1).
//
// Why a library and not just a script per quest: `BotWorldState` exposes **no quest state**
// (no journal text, no quest points, no stage), so every hero program has to carry its own
// progress and verify each step by *effect*. This module is that contract, once:
//
//   - a resumable per-quest ledger (bots/<bot>/quests.json), so a crashed run restarts at
//     the step it reached instead of replaying the whole quest;
//   - dialog navigation that survives the multi-page chat NPCs produce;
//   - item/floor primitives (milk a cow, climb a ladder, take from the ground);
//   - a reward verifier: a quest is complete when the *reward xp* moved, which is the only
//     oracle the server gives us.
//
// Steps are declared as an array, so a quest is data plus a handful of small functions.

const ROOT = join(import.meta.dir, '..', '..');

export type QuestProgress = {
    id: string;
    stage: number;
    /**
     * Set when the quest cannot proceed on this server build at all - not "my script is
     * broken" but "the content does not implement the step" (e.g. Cook's Assistant needs a
     * bucket of milk and no NPC in this content exposes a Milk option). A blocked quest must
     * not be retried by the supervisor until the reason is resolved.
     */
    blocked?: boolean;
    blockedReason?: string;
    startedAt: string;
    updatedAt: string;
    /** Human-readable evidence for the stage that was last completed. */
    evidence: string;
    complete: boolean;
    attempts: number;
};

type Ledger = { quests: Record<string, QuestProgress> };

export function ledgerPath(bot: string): string {
    return join(ROOT, 'bots', bot, 'quests.json');
}

export function loadLedger(bot: string): Ledger {
    const p = ledgerPath(bot);
    if (!existsSync(p)) return { quests: {} };
    try {
        return JSON.parse(readFileSync(p, 'utf8')) as Ledger;
    } catch {
        return { quests: {} };
    }
}

export function saveProgress(bot: string, progress: QuestProgress): void {
    const p = ledgerPath(bot);
    mkdirSync(dirname(p), { recursive: true });
    const ledger = loadLedger(bot);
    ledger.quests[progress.id] = { ...progress, updatedAt: new Date().toISOString() };
    writeFileSync(p, JSON.stringify(ledger, null, 2) + '\n');
}

/** Mark a quest as un-runnable on this build, with the evidence that proves it. */
export function blockQuest(bot: string, id: string, reason: string): QuestProgress {
    const progress = getProgress(bot, id) ?? startProgress(bot, id);
    const blocked: QuestProgress = {
        ...progress,
        blocked: true,
        blockedReason: reason,
        evidence: `blocked: ${reason}`,
        updatedAt: new Date().toISOString(),
    };
    saveProgress(bot, blocked);
    return blocked;
}

export function getProgress(bot: string, id: string): QuestProgress | null {
    return loadLedger(bot).quests[id] ?? null;
}

export function startProgress(bot: string, id: string, stage = 0): QuestProgress {
    const existing = getProgress(bot, id);
    if (existing && !existing.complete) return existing;
    const fresh: QuestProgress = {
        id,
        stage,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        evidence: 'created',
        complete: false,
        attempts: 0,
    };
    saveProgress(bot, fresh);
    return fresh;
}

// ---------------------------------------------------------------------------
// Quest state (upstream PR #74, ported 2026-11-28).
//
// Before this, a hero program had to *guess* whether a quest was started: quest varps are
// server-only and `BotWorldState` carried nothing. The quest journal tab colours every line
// red/yellow/green, and the collector now publishes that plus quest points, so progress is
// observable. The ledger stays as a resume mechanism for sub-steps (which the journal cannot
// see), but the journal is now the authority on "started / in progress / complete".
// ---------------------------------------------------------------------------
export type QuestStatus = 'not_started' | 'in_progress' | 'complete' | 'unknown';

export function questState(sdk: BotSDK, name: RegExp | string): { name: string | null; status: QuestStatus } {
    const quests = (sdk.getState() as any)?.quests as Array<{ name: string; status: string }> | undefined;
    if (!quests) return { name: null, status: 'unknown' };
    const re = typeof name === 'string' ? new RegExp(name, 'i') : name;
    const hit = quests.find(q => re.test(q.name));
    return { name: hit?.name ?? null, status: (hit?.status as QuestStatus) ?? 'unknown' };
}

export function questPoints(sdk: BotSDK): number | null {
    const qp = (sdk.getState() as any)?.questPoints;
    return typeof qp === 'number' ? qp : null;
}

/**
 * Inv+equipment, deliberately: quests hand you things you then *wear* (the ghostspeak amulet,
 * a ring, gloves). An inventory-only helper silently reports "missing" for a worn item, which
 * cost a whole debugging session on The Restless Ghost.
 */
export const hasItem = (sdk: BotSDK, re: RegExp): boolean => {
    const st = sdk.getState();
    return [...(st?.inventory ?? []), ...(st?.equipment ?? [])].some(i => re.test(i.name));
};

/** Inventory only — use when the distinction matters (dropping, banking, selling). */
export const hasItemCarried = (sdk: BotSDK, re: RegExp): boolean =>
    (sdk.getState()?.inventory ?? []).some(i => re.test(i.name));
export const countItem = (sdk: BotSDK, re: RegExp): number =>
    (sdk.getState()?.inventory ?? []).filter(i => re.test(i.name)).reduce((n, i) => n + i.count, 0);

/**
 * Close whatever is blocking: a dialog (click through it), a modal, a shop or bank.
 * The Cook's dialog alone is several pages, and a level-up dialog mid-quest silently eats
 * the next interaction, so this runs before every quest action.
 */
export async function clearUi(bot: BotActions, sdk: BotSDK, maxClicks = 12): Promise<void> {
    for (let i = 0; i < maxClicks; i++) {
        const st = sdk.getState();
        if (!st) return;
        if (st.dialog?.isOpen) {
            const options = st.dialog.options ?? [];
            if (options.length > 0 && !/click here to continue/i.test(options[0]!.text)) {
                // Picking a real option here would answer a question we are not asking;
                // close the dialog instead by walking away from it.
                await (sdk as any).clickDialogByText(new RegExp(`^${escapeRe(options[0]!.text)}$`)).catch(() => null);
            } else {
                await sdk.sendClickDialog(0).catch(() => {});
            }
            await sdk.waitForTicks(1).catch(() => {});
            continue;
        }
        if (st.modalOpen) {
            await bot.dismissBlockingUI().catch(() => {});
            await sdk.waitForTicks(1).catch(() => {});
            continue;
        }
        if (st.shop?.isOpen || st.bank?.isOpen || st.interface?.isOpen) {
            await sdk.sendCloseModal().catch(() => {});
            await sdk.waitForTicks(1).catch(() => {});
            continue;
        }
        return;
    }
}

/**
 * Dialog intent scoring. Quest NPCs offer branches where the wrong choice is a dead end -
 * talking to Father Urhney and picking "Well, that's friendly" yields no amulet and closes the
 * conversation. Prefer options that move a quest forward and avoid the dismissive ones, then
 * re-talk if the expected result did not materialise.
 */
const POSITIVE_OPTION =
    /\b(yes|yeah|ok|okay|sure|please|i'll|i will|help|what|why|who|how|tell|really|ghost|skull|amulet|job|quest|need|want|accept|agree|can i|do you)\b/i;
const NEGATIVE_OPTION = /\b(no[,.!]?$|nothing|goodbye|bye|rudely|friendly|don't care|not interested|later)\b/i;

export function scoreOption(text: string, prefer?: RegExp): number {
    let score = 0;
    if (prefer && prefer.test(text)) score += 10;
    if (POSITIVE_OPTION.test(text)) score += 2;
    if (NEGATIVE_OPTION.test(text)) score -= 3;
    // Quest responses are usually the long, specific ones; jokes are short. Father Urhney's
    // real answer ("I've been sent by Father Aereck about a ghost") is ~10x longer than
    // "I've come to repossess your house", which otherwise scores just as high.
    score += Math.min(4, Math.floor(text.length / 25));
    return score;
}

/**
 * Talk to an NPC until `want()` is satisfied, re-opening the conversation as needed and
 * picking the highest-scoring option each page. This is what turns "the NPC talked" into
 * "the NPC gave me the thing".
 */
/**
 * Wait for an NPC to appear in the published state. Walk-arrival and NPC visibility are not
 * synchronous: a bot that walks to a house and immediately looks for the occupant sees
 * nothing for a tick or two (observed with Father Urhney), which reads as "NPC missing".
 */
export async function waitForNpc(sdk: BotSDK, npc: RegExp, maxTicks = 12): Promise<ReturnType<BotSDK['findNearbyNpc']>> {
    for (let i = 0; i < maxTicks; i++) {
        const found = sdk.findNearbyNpc(npc, { reachable: true }) ?? sdk.findNearbyNpc(npc);
        if (found) return found;
        await sdk.waitForTicks(1).catch(() => {});
    }
    return null;
}

export async function talkUntil(
    bot: BotActions,
    sdk: BotSDK,
    npc: RegExp,
    want: () => boolean,
    opts: { maxTries?: number; maxPages?: number; prefer?: RegExp } = {}
): Promise<{ ok: boolean; tries: number; texts: string[] }> {
    const { maxTries = 4, maxPages = 16, prefer } = opts;
    const texts: string[] = [];
    for (let attempt = 0; attempt < maxTries; attempt++) {
        if (want()) return { ok: true, tries: attempt, texts };
        await clearUi(bot, sdk);
        // Open the dialog, retrying the interaction: a click issued immediately after a walk
        // (or on the tick a previous dialog closed) is silently rejected, which reads as
        // "the NPC has nothing to say". Observed with both Aereck and Urhney.
        let opened = false;
        for (let open = 0; open < 3 && !opened; open++) {
            const target = await waitForNpc(sdk, npc);
            if (!target) return { ok: false, tries: attempt, texts };
            const talkOpt = (target.optionsWithIndex ?? []).find(o => /talk/i.test(o.text));
            const res = await bot
                .interactNpc(target, talkOpt?.opIndex ?? 1)
                .catch((e: Error) => ({ success: false, message: e.message }));
            if (!res.success) {
                await sdk.waitForTicks(2).catch(() => {});
                continue;
            }
            opened = await sdk.waitForCondition((s: any) => !!s?.dialog?.isOpen, 5000).then(
                () => true,
                () => false
            );
            if (!opened) await sdk.waitForTicks(2).catch(() => {});
        }
        if (!opened) return { ok: want(), tries: attempt, texts };

        for (let page = 0; page < maxPages; page++) {
            const st = sdk.getState();
            if (!st?.dialog?.isOpen) break;
            const options = st.dialog.options ?? [];
            if (process.env.QUEST_DEBUG) {
                console.log(`[dialog] page ${page} open=${st.dialog.isOpen} waiting=${(st.dialog as any).isWaiting} options=${JSON.stringify(options.map(o => o.text))}`);
            }
            if (options.length === 0) {
                await continueDialog(sdk);
            } else if (options.length === 1 && /click here to continue/i.test(options[0]!.text)) {
                await continueDialog(sdk);
            } else {
                const ranked = [...options].sort((a, b) => scoreOption(b.text, prefer) - scoreOption(a.text, prefer));
                if (process.env.QUEST_DEBUG) {
                    console.log(`[dialog] ranked ${JSON.stringify(ranked.map(o => [o.text, scoreOption(o.text, prefer)]))} prefer=${prefer}`);
                }
                const pick = ranked[0]!;
                texts.push(pick.text);
                const ok = await clickDialogText(sdk, pick.text);
                if (!ok && process.env.QUEST_DEBUG) console.log(`[dialog] click failed for "${pick.text}"`);
            }
            await sdk.waitForTicks(1).catch(() => {});
        }
    }
    return { ok: want(), tries: maxTries, texts };
}

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Click a dialog option by its visible text, using the SDK's *guarded* click.
 *
 * This is not cosmetic: `sendClickDialog(index)` fails for option 3+ ("Failed to click dialog
 * option") on the lite client, while `clickDialogByText` — which binds the click to the
 * observed page id and component id — works. Every real quest branch we needed is option 3 of
 * a `p_choice3` ("I'm looking for a quest!", "I've lost the amulet"), which is why both hero
 * quests stalled at their first question.
 *
 * Guarded clicks can also fail with `stale_dialog` when the published state is one tick
 * behind, so retry on the same intent rather than advancing the conversation.
 */
export async function clickDialogText(sdk: BotSDK, text: string, attempts = 4): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
        const st = sdk.getState();
        if (!st?.dialog?.isOpen) return false;
        const options = st.dialog.options ?? [];
        const match = options.find(o => o.text === text) ?? options.find(o => new RegExp(escapeRe(text), 'i').test(o.text));
        if (!match) return false;
        const r = await (sdk as any)
            .clickDialogByText(new RegExp(`^${escapeRe(match.text)}$`))
            .catch((e: Error) => ({ success: false, message: e.message }));
        if (r?.success) return true;
        await sdk.waitForTicks(1).catch(() => {});
    }
    return false;
}

/** Advance a "Click here to continue" page (bare RESUME, the only path that needs no guard). */
export async function continueDialog(sdk: BotSDK, attempts = 3): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
        const st = sdk.getState();
        if (!st?.dialog?.isOpen) return false;
        const r = await sdk.sendClickDialog(0).catch((e: Error) => ({ success: false, message: e.message }));
        if (r?.success) return true;
        await sdk.waitForTicks(1).catch(() => {});
    }
    return false;
}

/** Click a dialog option matching `pattern` (falls back to the first option). */
export async function chooseDialog(sdk: BotSDK, pattern: RegExp): Promise<string | null> {
    for (let round = 0; round < 8; round++) {
        const st = sdk.getState();
        if (!st?.dialog?.isOpen) return null;
        const options = st.dialog.options ?? [];
        if (options.length === 0) {
            await sdk.sendClickDialog(0).catch(() => {});
            await sdk.waitForTicks(1).catch(() => {});
            continue;
        }
        const match = options.find(o => pattern.test(o.text)) ?? options[0]!;
        if (options.length === 1 && /click here to continue/i.test(match.text)) {
            await continueDialog(sdk);
        } else {
            await clickDialogText(sdk, match.text);
        }
        await sdk.waitForTicks(1).catch(() => {});
        return match.text;
    }
    return null;
}

/** Talk to an NPC: walk into range, open the dialog, and click through it. */
export async function talkTo(
    bot: BotActions,
    sdk: BotSDK,
    npc: RegExp,
    opts: { options?: RegExp; maxPages?: number } = {}
): Promise<{ ok: boolean; message: string; texts: string[] }> {
    const { options, maxPages = 12 } = opts;
    await clearUi(bot, sdk);
    const target = sdk.findNearbyNpc(npc, { reachable: true }) ?? sdk.findNearbyNpc(npc);
    if (!target) return { ok: false, message: `no ${npc} nearby`, texts: [] };

    const talkOpt = (target.optionsWithIndex ?? []).find(o => /talk/i.test(o.text));
    const res = await bot
        .interactNpc(target, talkOpt?.opIndex ?? 1)
        .catch((e: Error) => ({ success: false, message: e.message }));
    if (!res.success) return { ok: false, message: `interact failed: ${res.message}`, texts: [] };

    const texts: string[] = [];
    for (let page = 0; page < maxPages; page++) {
        const st = sdk.getState();
        if (!st?.dialog?.isOpen) break;
        const opts = st.dialog.options ?? [];
        if (opts.length > 0) {
            const pick = (options ? opts.find(o => options.test(o.text)) : null) ?? opts[0]!;
            texts.push(`> ${pick.text}`);
            await sdk.sendClickDialog(pick.index).catch(() => {});
        } else {
            await sdk.sendClickDialog(0).catch(() => {});
        }
        await sdk.waitForTicks(1).catch(() => {});
    }
    return { ok: true, message: 'dialog advanced', texts };
}

/** Talk until the dialog closes, recording the click sequence (for traces/learnings). */
export async function talkThrough(bot: BotActions, sdk: BotSDK, npc: RegExp, maxPages = 20): Promise<string[]> {
    const seen: string[] = [];
    await clearUi(bot, sdk);
    const target = sdk.findNearbyNpc(npc, { reachable: true }) ?? sdk.findNearbyNpc(npc);
    if (!target) return seen;
    const talkOpt = (target.optionsWithIndex ?? []).find(o => /talk/i.test(o.text));
    await bot.interactNpc(target, talkOpt?.opIndex ?? 1).catch(() => null);
    for (let i = 0; i < maxPages; i++) {
        const st = sdk.getState();
        if (!st?.dialog?.isOpen) break;
        const opts = st.dialog.options ?? [];
        const pick = opts[0];
        if (pick) {
            seen.push(pick.text);
            await sdk.sendClickDialog(pick.index).catch(() => {});
        } else {
            await sdk.sendClickDialog(0).catch(() => {});
        }
        await sdk.waitForTicks(1).catch(() => {});
    }
    return seen;
}

/** Use an inventory item on an NPC (milk a cow, use a pot on a bin, …). */
export async function useItemOnNpc(bot: BotActions, sdk: BotSDK, item: RegExp, npc: RegExp): Promise<boolean> {
    await clearUi(bot, sdk);
    const inv = (sdk.getState()?.inventory ?? []).find(i => item.test(i.name));
    const target = sdk.findNearbyNpc(npc, { reachable: true }) ?? sdk.findNearbyNpc(npc);
    if (!inv || !target) return false;
    const res = await bot.useItemOnNpc(inv.name, target).catch(() => null);
    return !!res?.success;
}

/** Use an inventory item on a loc (hopper, bin, ladder-adjacent machinery, range, …). */
export async function useItemOnLoc(bot: BotActions, sdk: BotSDK, item: RegExp, loc: RegExp, option?: RegExp): Promise<boolean> {
    await clearUi(bot, sdk);
    const inv = (sdk.getState()?.inventory ?? []).find(i => item.test(i.name));
    const target = sdk.findNearbyLoc(loc, { reachable: true }) ?? sdk.findNearbyLoc(loc);
    if (!inv || !target) return false;
    const res = await bot.useItemOnLoc(inv.name, target).catch(() => null);
    return !!res?.success;
}

/** Interact with a loc by option text ("Climb-up", "Operate", …). */
export async function interactLoc(bot: BotActions, sdk: BotSDK, loc: RegExp, option: RegExp): Promise<boolean> {
    await clearUi(bot, sdk);
    const target = sdk.findNearbyLoc(loc, { reachable: true }) ?? sdk.findNearbyLoc(loc);
    if (!target) return false;
    const res = await bot.interactLoc(target, option).catch(() => null);
    return !!res?.success;
}

/** Take a ground item (egg, wheat, …) and verify it entered the inventory. */
export async function pickUp(bot: BotActions, sdk: BotSDK, item: RegExp): Promise<boolean> {
    await clearUi(bot, sdk);
    const before = countItem(sdk, item);
    const ground = sdk.findGroundItem(item, { reachable: true }) ?? sdk.findGroundItem(item);
    if (!ground) return false;
    await bot.pickupItem(ground).catch(() => null);
    await sdk.waitForCondition((s: any) => (s?.inventory ?? []).filter((i: any) => item.test(i.name)).reduce((n: number, i: any) => n + i.count, 0) > before, 8000).catch(() => {});
    return countItem(sdk, item) > before;
}

/**
 * Walk to the first spot where `probe` finds something, scanning a list of waypoints.
 * Quest targets move around (chickens, cows) and hardcoding one tile of a field is how a
 * script breaks on a rebuilt map: walk the area, then look.
 */
export async function seek<T>(
    bot: BotActions,
    sdk: BotSDK,
    spots: Array<{ x: number; z: number }>,
    probe: (sdk: BotSDK) => T | null
): Promise<T | null> {
    for (const spot of spots) {
        const found = probe(sdk);
        if (found) return found;
        const walk = await bot.walkTo(spot.x, spot.z, 6, { timeout: 40_000 }).catch(() => ({ success: false }));
        if (!walk.success) continue;
        await sdk.waitForTicks(2).catch(() => {});
        const now = probe(sdk);
        if (now) return now;
    }
    return null;
}

/** Complete a quest's reward step only when the rewarded skill's xp actually moved. */
export function rewardVerifier(sdk: BotSDK, skill: string): () => boolean {
    const before = sdk.getSkill(skill)?.experience ?? 0;
    return () => (sdk.getSkill(skill)?.experience ?? 0) > before;
}
