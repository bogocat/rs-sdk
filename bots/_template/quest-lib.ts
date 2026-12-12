declare const process: { env: Record<string, string | undefined> };

import type { BotActions } from '../../sdk/actions';
import type { BotSDK } from '../../sdk/index';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { findRoute, operableTiles, type Tile } from '../../scripts/lib/route';
import { eatUp } from './survival';
import { staffCommand } from './tier';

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
        // A `mesbox` is a *different* modal from a chat dialog, and quest scripts sprinkle them
        // through a conversation — "Father Urhney hands you an amulet." arrives between two chat
        // pages and the item is added after it. Breaking out on `dialog closed` therefore walks away
        // mid-conversation: w20 asked for the spare amulet, got the mesbox, and the script reported
        // "no ghostspeak amulet" while the server was still waiting for a click (2026-12-02).
        if (!st?.dialog?.isOpen) {
            const modalOpen = !!st?.modalOpen || !!st?.interface?.isOpen || !!st?.shop?.isOpen || !!st?.bank?.isOpen;
            if (modalOpen) {
                await clearUi(bot, sdk, 3);
                await sdk.waitForTicks(2).catch(() => {});
                continue;
            }
            break;
        }
        const opts = st.dialog.options ?? [];
        if (opts.length > 0) {
            const pick = (options ? opts.find(o => options.test(o.text)) : null) ?? opts[0]!;
            texts.push(`> ${pick.text}`);
            // Guarded click, never the raw index: sendClickDialog(index) is rejected for
            // option 3+ (see clickDialogText), and "Click here to continue" is a bare RESUME.
            if (opts.length === 1 && /click here to continue/i.test(pick.text)) await continueDialog(sdk);
            else await clickDialogText(sdk, pick.text);
        } else {
            await continueDialog(sdk);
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
            if (opts.length === 1 && /click here to continue/i.test(pick.text)) await continueDialog(sdk);
            else await clickDialogText(sdk, pick.text);
        } else {
            await continueDialog(sdk);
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

// ---------------------------------------------------------------------------
// World-index navigation (scripts/world-index.ts).
//
// The map places every loc, NPC spawn and ground item at a known (x, z, level). A quest step
// whose target is map-placed - a ladder, a hopper, a coffin, a skull - should be *looked up*
// and then visited, never searched for by walking waypoints: the Cook's Assistant hopper
// stood inside the box `scout.ts` had walked, two floors up, and the Restless Ghost's skull
// was 16 tiles from where the bot stood. `seek()` stays for things that move (chickens, cows).
// ---------------------------------------------------------------------------
import { requireT1 } from './tier';
import { findPlaced, type Placed } from '../../scripts/world-index';

export type Here = { x: number; z: number; level: number };

export function here(sdk: BotSDK): Here {
    const p = sdk.getState()?.player;
    return { x: p?.worldX ?? 0, z: p?.worldZ ?? 0, level: p?.level ?? 0 };
}

/**
 * The single nearest placed entity, or throw with the query in the message - a missing
 * index row is a content fact worth surfacing, not a reason to wander.
 */
export function placed(type: Placed['type'], name: RegExp, near: { x: number; z: number }, opts: { level?: number; radius?: number } = {}): Placed {
    const [hit] = findPlaced({ type, name, near, level: opts.level, radius: opts.radius ?? 64, limit: 1 });
    if (!hit) throw new Error(`world index: no ${type} ${name} within ${opts.radius ?? 64} of (${near.x},${near.z})${opts.level !== undefined ? ` L${opts.level}` : ''}`);
    return hit;
}

/** The live NearbyLoc standing on an index row's tile (same name), if the client sees it. */
export function liveLocAt(sdk: BotSDK, row: { x: number; z: number }, name: RegExp) {
    // Exact tile first; within 1 tile as a fallback, because a multi-tile loc (the 2x2 coffin)
    // may be published at a different anchor tile than the map's SW origin.
    const locs = ((sdk.getState()?.nearbyLocs ?? []) as any[]).filter(l => name.test(l.name));
    return (
        locs.find(l => l.x === row.x && l.z === row.z) ??
        locs.filter(l => Math.max(Math.abs(l.x - row.x), Math.abs(l.z - row.z)) <= 1).sort((a, b) => a.distance - b.distance)[0] ??
        null
    );
}

/** Walk next to an index row on the current floor (floor changes go through `climb`). */
export async function goTo(bot: BotActions, sdk: BotSDK, row: { x: number; z: number; level?: number }, tolerance = 2): Promise<void> {
    const at = here(sdk);
    if (row.level !== undefined && row.level !== at.level) {
        throw new Error(`goTo (${row.x},${row.z}) L${row.level}: bot is on L${at.level}; climb first`);
    }
    const r = await bot.walkTo(row.x, row.z, tolerance, { timeout: 120_000 });
    if (!r.success) throw new Error(`cannot reach (${row.x},${row.z}): ${r.message}`);
}

/**
 * Walk a route computed offline from the server's collision map (issue #29).
 *
 * `walkTo` asks the client's pathfinder, which is right for a normal walk but gives up at a
 * region boundary with "may be underground or on a different plane" — and it cannot route to a
 * loc tile at all, because a loc's own tile is blocked. This goes the other way round: the whole
 * route is planned from `sdk/collision-data.json` (the engine's own flags, direction-aware), the
 * destination is resolved to a walkable approach tile, and each leg is walked with `walkTo`.
 *
 * Re-plans from where the player actually is after every leg, so a door that opened, a pushed
 * player, or a leg that stopped short is not fatal — the remaining route is recomputed. Returns
 * the tiles it actually reached.
 */
export async function walkRoute(
    bot: BotActions,
    sdk: BotSDK,
    to: { x: number; z: number },
    opts: {
        level?: number;
        radius?: number;
        preferDir?: readonly [number, number];
        legs?: number;
        timeout?: number;
        /**
         * Price every tile inside a hostile NPC's sight radius as 25 tiles of walking (default on;
         * `ROUTE_AVOID=0` disables it). Measured on the leg that killed w19 twice — tombstone to
         * Port Sarim — this cuts danger-tile exposure from 49 to 5 for 104 extra tiles, and in
         * Glarial's tomb from 5 to 0. It cannot remove exposure where the danger field covers the
         * only corridor; it makes the cheap cases free and the expensive ones no worse.
         */
        avoidHostiles?: boolean;
        /** Tiles a content script has opened at runtime (see sdk/actions.ts walkTo). */
        openTiles?: Array<[number, number]>;
    } = {},
): Promise<{ ok: boolean; reached: { x: number; z: number }; waypoints: number; message?: string }> {
    const at = here(sdk);
    const level = opts.level ?? at.level;
    const radius = opts.radius ?? 900;
    const maxLegs = opts.legs ?? 40;
    let waypointsSeen = 0;

    // One danger field for the whole journey, built once: the box that contains both ends plus a
    // margin, with the start and the goal kept open (a dungeon landing is usually inside a spawn's
    // sight radius, which would otherwise seal the bot in).
    const wantAvoid = opts.avoidHostiles ?? process.env.ROUTE_AVOID !== '0';
    // The danger field has two sources and `hostiles.ts` picks between them, so this no longer has
    // to know which tier it is on: T1 reads NPC `huntmode` from server config, T2 reads what the
    // fleet has *observed* (`danger-observed.ts` — every unprovoked attack, with the attacker's tile
    // and the distance it hit from). Loaded lazily so importing this library does not make every
    // quest T1, and an empty store still means "walk direct" rather than an error.
    const avoid = wantAvoid
        ? await (async () => {
              const { avoidTiles } = await import('../../scripts/lib/hostiles');
              const tiles = avoidTiles(
                  { x: Math.round((at.x + to.x) / 2), z: Math.round((at.z + to.z) / 2) },
                  Math.max(Math.abs(at.x - to.x), Math.abs(at.z - to.z)) / 2 + 120,
                  { level, keepOpen: [{ ...at, r: 1 }, { ...to, r: 2 }] },
              );
              if (tiles.size === 0) console.log('[walkRoute] empty danger field (no config rows and no observations here); walking direct');
              return tiles;
          })()
        : undefined;

    for (let leg = 0; leg < maxLegs; leg++) {
        // Eat before each leg. The long walks in this world cross wolf and highwayman country
        // (measured: 20-32 hostile encounters within 2 tiles on every Draynor <-> Waterfall trip),
        // and a walk that only re-plans position re-plans a corpse: w19 died on the tombstone ->
        // Betty leg holding five cooked shrimp it never ate.
        await eatUp(bot, sdk, Number(process.env.WALK_EAT_FRAC ?? 0.7)).catch(() => {});
        const from = here(sdk);
        const route = findRoute(
            { x: from.x, z: from.z, level },
            { x: to.x, z: to.z, level },
            { radius, preferDir: opts.preferDir, avoid, openTiles: opts.openTiles },
        );
        if (route.dangerTiles !== undefined && route.dangerTiles > 0) {
            console.log(`[walkRoute] route to (${to.x},${to.z}): ${route.tiles} tiles, ` +
                `${route.dangerTiles} danger tile(s)${route.detoured ? ` (+${route.detourCost} for the detour)` : ''}`);
        }
        if (!route.ok || !route.target) {
            return { ok: false, reached: from, waypoints: waypointsSeen, message: route.reason ?? 'no route' };
        }
        const remaining = route.waypoints.slice(1);
        if (!remaining.length) {
            return { ok: true, reached: from, waypoints: waypointsSeen };
        }
        waypointsSeen += remaining.length;
        for (const wp of remaining) {
            const r = await bot.walkTo(wp.x, wp.z, 1, { timeout: opts.timeout ?? 120_000, openTiles: opts.openTiles }).catch((e: Error) => ({ success: false, message: e.message }));
            if (!r.success) {
                console.log(`[walkRoute] leg to (${wp.x},${wp.z}) failed: ${(r as any).message} — re-planning`);
                break;
            }
        }
        const now = here(sdk);
        const done = Math.max(Math.abs(now.x - to.x), Math.abs(now.z - to.z)) <= 3 ||
            Math.max(Math.abs(now.x - route.target.x), Math.abs(now.z - route.target.z)) <= 1;
        if (done) return { ok: true, reached: now, waypoints: waypointsSeen };
    }
    const now = here(sdk);
    return { ok: false, reached: now, waypoints: waypointsSeen, message: `did not arrive after ${maxLegs} legs` };
}

/**
 * Fill prayer points at the nearest altar, and say which one.
 *
 * `altar.rs2` is `@pray_at_altar(stat_base(prayer))` — a full refill, free, one interaction. The
 * detail that matters for routing is the surface/basement split: the underground offset puts
 * basement altars at `z > 6400` **on level 0**, so a naive nearest-first search from a surface bot
 * returns a chaos altar 200 tiles under the ground (measured 2026-12-01).
 *
 * Returns `{ points, base, altar }`. Throws when no altar is reachable, because a bot that wanted
 * prayer and silently did not get it will find out in the room that needs it.
 */
export async function chargePrayer(
    bot: BotActions,
    sdk: BotSDK,
    opts: { radius?: number; log?: (msg: string) => void } = {},
): Promise<{ points: number; base: number; altar: string | null }> {
    const log = opts.log ?? ((m: string) => console.log(m));
    const points = () => sdk.getPrayerState()?.prayerPoints ?? 0;
    const base = () => sdk.getSkill('Prayer')?.baseLevel ?? 1;
    if (points() >= base()) return { points: points(), base: base(), altar: null };

    const at = here(sdk);
    const underground = at.z > 6400;
    const altars = findPlaced({ type: 'loc', name: /^(chaos )?altar$/i, near: { x: at.x, z: at.z }, radius: opts.radius ?? 500 })
        .filter(a => a.level === at.level && (a.z > 6400) === underground && a.ops.some(op => /pray-at/i.test(op)))
        .sort((a, b) =>
            Math.max(Math.abs(a.x - at.x), Math.abs(a.z - at.z)) -
            Math.max(Math.abs(b.x - at.x), Math.abs(b.z - at.z)))
        .slice(0, 4);
    log(`[pray] altars in range: ${JSON.stringify(altars.map(a => `${a.name}@${a.x},${a.z}`))}`);

    for (const altar of altars) {
        const walk = await walkRoute(bot, sdk, { x: altar.x, z: altar.z }, { radius: opts.radius ?? 500 });
        if (!walk.ok) {
            log(`[pray] cannot reach ${altar.name}@${altar.x},${altar.z}: ${walk.message}`);
            continue;
        }
        await sdk.sendInteractLoc(altar.x, altar.z, altar.id, 1).catch(() => null);
        await sdk.waitForTicks(4).catch(() => null);
        if (points() > 0) {
            log(`[pray] charged at ${altar.name}@${altar.x},${altar.z}: ${points()}/${base()}`);
            return { points: points(), base: base(), altar: `${altar.name}@${altar.x},${altar.z}` };
        }
    }
    throw new Error(`could not fill prayer (${points()}/${base()}) — no altar reached`);
}

/** Interact with the loc placed at `row`, by option text. Returns the action result's success. */
export async function useLoc(bot: BotActions, sdk: BotSDK, row: Placed, option: RegExp): Promise<boolean> {
    await clearUi(bot, sdk);
    await goTo(bot, sdk, row);
    const name = new RegExp(`^${escapeRe(row.name ?? '')}$`, 'i');
    const live = liveLocAt(sdk, row, name);
    if (!live) throw new Error(`index says ${row.name}@(${row.x},${row.z}) L${row.level}, client does not see it from (${here(sdk).x},${here(sdk).z}) L${here(sdk).level}`);
    const r = await bot.interactLoc(live, option).catch((e: Error) => ({ success: false, message: e.message }));
    if (!r.success) console.log(`[useLoc] ${row.name} ${option}: ${(r as any).message}`);
    return !!r.success;
}

/** Use an inventory item on the loc placed at `row` (grain on hopper, skull on coffin). */
export async function useItemOnLocAt(bot: BotActions, sdk: BotSDK, item: RegExp, row: Placed): Promise<boolean> {
    await clearUi(bot, sdk);
    await goTo(bot, sdk, row);
    const inv = (sdk.getState()?.inventory ?? []).find(i => item.test(i.name));
    if (!inv) throw new Error(`no ${item} in inventory`);
    const live = liveLocAt(sdk, row, new RegExp(`^${escapeRe(row.name ?? '')}$`, 'i'));
    if (!live) throw new Error(`client does not see ${row.name}@(${row.x},${row.z})`);
    const r = await bot.useItemOnLoc(inv.name, live).catch((e: Error) => ({ success: false, message: e.message }));
    if (!r?.success) console.log(`[useItemOnLocAt] ${inv.name} on ${live.name}@(${live.x},${live.z}) [${(live.options ?? []).join('/')}]: ${(r as any)?.message}`);
    return !!r?.success;
}

/**
 * Climb a ladder/staircase and *prove* the floor changed. A basement is a different region,
 * not a different plane (Wizards' Tower: L0 (3104,3162) -> L0 (3104,9576)), so "moved" means
 * the level changed or the position jumped more than 1000 tiles of z.
 */
export async function climb(bot: BotActions, sdk: BotSDK, row: Placed, option: RegExp, maxTicks = 12, attempts = 3): Promise<Here> {
    const before = here(sdk);
    const moved = () => {
        const now = here(sdk);
        return now.level !== before.level || Math.abs(now.z - before.z) > 1000;
    };
    // Retried, because a click issued while a previous action's animation/arrive-delay is
    // still running is dropped without a message (seen: the mill ladder straight after
    // operating the hopper controls). Floor change is the only success signal.
    for (let attempt = 1; attempt <= attempts; attempt++) {
        const ok = await useLoc(bot, sdk, row, option);
        for (let i = 0; i < maxTicks && !moved(); i++) await sdk.waitForTicks(1).catch(() => {});
        if (moved()) {
            const now = here(sdk);
            console.log(`[climb] ${row.name} ${option}: L${before.level}(${before.x},${before.z}) -> L${now.level}(${now.x},${now.z})${attempt > 1 ? ` (attempt ${attempt})` : ''}`);
            return now;
        }
        console.log(`[climb] ${row.name}@(${row.x},${row.z}) ${option}: no floor change after attempt ${attempt} (interact ok=${ok})`);
        await sdk.waitForTicks(2).catch(() => {});
    }
    throw new Error(`climb ${row.name}@(${row.x},${row.z}) ${option} did not change floor in ${attempts} attempts; still L${before.level}`);
}

/**
 * Change floor by finding a staircase that has the op, standing where the op is *accepted*, and
 * proving the plane changed.
 *
 * Two things make this more than a loop around `climb`:
 *
 * 1. **"Adjacent" is not "operable".** A loc accepts an op only from the tiles the engine's
 *    `Player.inOperableDistance` allows, which `operableTiles()` computes with the same
 *    `rsmod.reached` call (issue #40: the Draynor spiral stairs are 2x2 and refuse the whole
 *    north side, so an eight-neighbour retry anchored on their south-west tile can never work).
 * 2. **A dispatch that changes nothing is silent.** The op is dropped, no message is written and
 *    `opRejectedCount` does not move, so the only usable signal is the floor itself.
 *
 * `fallback` is an optional staff teleport target (`{x, z, level}`), used only when
 * `ALLOW_TELEPORT=1` — the documented unstick for a staircase the client will not take.
 */
export async function changeFloor(
    bot: BotActions,
    sdk: BotSDK,
    target: number,
    opts: { name?: RegExp; radius?: number; fallback?: Tile; allowTeleport?: boolean } = {},
): Promise<Here> {
    const name = opts.name ?? /staircase|stairs|ladder/i;
    const radius = opts.radius ?? 40;
    const UP = /^(climb|walk)-up$/i;
    const DOWN = /^(climb|walk)-down$/i;

    for (let step = 0; step < 6 && here(sdk).level !== target; step++) {
        const start = here(sdk);
        if (start.level === target) return start;
        const wantUp = start.level < target;
        const opRe = wantUp ? UP : DOWN;

        const candidates = findPlaced({
            type: 'loc', name, level: start.level, near: { x: start.x, z: start.z }, radius, limit: 6,
        }).filter(r => r.ops.some(op => opRe.test(op)));

        for (const row of candidates) {
            const opIdx = row.ops.findIndex(op => opRe.test(op));
            for (const spot of operableTiles(row, 2)) {
                if (here(sdk).level !== start.level) break;
                const route = findRoute(here(sdk), { ...spot, level: start.level }, { radius: 150, approachRadius: 0 });
                if (!route.ok) continue;
                const walked = await walkRoute(bot, sdk, spot, { radius: 150 }).catch(() => null);
                if (!walked?.ok) continue;
                const res = await sdk.sendInteractLoc(row.x, row.z, row.id, opIdx + 1).catch(() => null);
                for (let t = 0; t < 12 && here(sdk).level === start.level; t++) await sdk.waitForTicks(1).catch(() => null);
                console.log(`[changeFloor] ${row.name}@(${row.x},${row.z}) ${row.ops[opIdx]} from (${spot.x},${spot.z}): ` +
                    JSON.stringify({ ok: (res as any)?.success, routed: (res as any)?.routed, level: here(sdk).level }));
                if (here(sdk).level !== start.level) break;
            }
            if (here(sdk).level !== start.level) break;
        }

        // A live loc the client publishes (script-placed stairs are absent from the map index).
        if (here(sdk).level === start.level) {
            const live: any = sdk.findNearbyLoc(name, { reachable: true });
            const opt = live ? (live.optionsWithIndex ?? []).find((o: any) => opRe.test(o.text)) : undefined;
            if (live && opt) {
                await sdk.sendInteractLoc(live.x, live.z, live.id, opt.opIndex).catch(() => null);
                for (let t = 0; t < 12 && here(sdk).level === start.level; t++) await sdk.waitForTicks(1).catch(() => null);
                console.log(`[changeFloor] live ${live.name} ${opt.text} (${live.x},${live.z}) -> L${here(sdk).level}`);
            }
        }

        if (here(sdk).level === start.level && opts.fallback && (opts.allowTeleport ?? process.env.ALLOW_TELEPORT === '1')) {
            // T1-only, and guarded rather than assumed: a T2 run must fail here instead of quietly
            // teleporting past the staircase it could not work out how to climb.
            requireT1('the ::tele staircase unstick');
            const f = opts.fallback;
            const coord = `${f.level},${Math.floor(f.x / 64)},${Math.floor(f.z / 64)},${f.x % 64},${f.z % 64}`;
            await staffCommand(sdk, 'tele', coord).catch(() => null);
            await sdk.waitForTicks(4).catch(() => null);
            console.log(`[changeFloor] tele ${coord} -> L${here(sdk).level}`);
        }

        if (here(sdk).level === start.level) {
            throw new Error(`no usable staircase to L${target} from L${start.level}`);
        }
    }

    const now = here(sdk);
    if (now.level !== target) throw new Error(`could not reach L${target} (at L${now.level})`);
    return now;
}

/**
 * A message cursor: returns only game messages published after `messagesSince()` was called.
 * Keyed on observationId/tick, not array index - the published buffer is capped, so an index
 * mark goes stale once it fills (that made a fresh "grain in the hopper" read as an answer).
 */
export function messagesSince(sdk: BotSDK): () => string[] {
    const msgs = (sdk.getState()?.gameMessages ?? []) as any[];
    const last = msgs[msgs.length - 1];
    const markObs = last?.observationId ?? -1;
    const markTick = last?.tick ?? -1;
    const seen = new Set(msgs.map(m => `${m.observationId}|${m.tick}|${m.text}`));
    return () =>
        ((sdk.getState()?.gameMessages ?? []) as any[])
            .filter(m => (m.observationId !== undefined ? m.observationId > markObs : m.tick >= markTick) && !seen.has(`${m.observationId}|${m.tick}|${m.text}`))
            .map(m => m.text);
}

/** Recent game messages, newest last - the server's own account of what an action did. */
export function recentMessages(sdk: BotSDK, n = 8): string[] {
    return ((sdk.getState()?.gameMessages ?? []) as any[]).slice(-n).map(m => m.text);
}

/**
 * Walk a dialog along an exact branch taken from the server script (`p_choiceN` option
 * text), instead of keyword scoring. Each entry matches one choice page; "click here to
 * continue" pages are advanced in between. Keyword scoring picked Aereck's lore branch and
 * would pick the ghost's "No, you sound like you're speaking nonsense" (it contains "no" and
 * is long); the rs2 is the dialog tree, so read it and name the path.
 */
export async function talkPath(
    bot: BotActions,
    sdk: BotSDK,
    npc: RegExp,
    path: RegExp[],
    opts: { maxPages?: number } = {}
): Promise<{ ok: boolean; taken: string[]; unmatched: string[][] }> {
    const { maxPages = 30 } = opts;
    await clearUi(bot, sdk);
    const target = await waitForNpc(sdk, npc);
    if (!target) return { ok: false, taken: [], unmatched: [] };
    const talkOpt = (target.optionsWithIndex ?? []).find(o => /talk/i.test(o.text));
    let opened = false;
    for (let i = 0; i < 3 && !opened; i++) {
        await bot.interactNpc(target, talkOpt?.opIndex ?? 1).catch(() => null);
        opened = await sdk.waitForCondition((s: any) => !!s?.dialog?.isOpen, 8000).then(() => true, () => false);
    }
    if (!opened) return { ok: false, taken: [], unmatched: [] };
    const taken: string[] = [];
    const unmatched: string[][] = [];
    let step = 0;
    const signature = () => {
        const d = sdk.getState()?.dialog as any;
        return d?.isOpen ? JSON.stringify([(d.options ?? []).map((o: any) => o.text), d.text ?? null]) : 'closed';
    };
    // The published dialog lags the click by a tick or more: re-reading immediately sees the
    // page just answered. Wait for the page to change before deciding what the next page is,
    // or a stale page reads as an "unplanned choice" and the conversation is abandoned
    // mid-way (which also skips the continue page that runs the server's varp update).
    const waitForNewPage = async (prev: string) => {
        for (let i = 0; i < 10 && signature() === prev; i++) await sdk.waitForTicks(1).catch(() => {});
    };
    for (let page = 0; page < maxPages; page++) {
        const st = sdk.getState();
        // A `mesbox` is a *different* modal from a chat dialog, and quest scripts sprinkle them
        // through a conversation — "Father Urhney hands you an amulet." arrives between two chat
        // pages and the item is added after it. Breaking out on `dialog closed` therefore walks away
        // mid-conversation: w20 asked for the spare amulet, got the mesbox, and the script reported
        // "no ghostspeak amulet" while the server was still waiting for a click (2026-12-02).
        if (!st?.dialog?.isOpen) {
            const modalOpen = !!st?.modalOpen || !!st?.interface?.isOpen || !!st?.shop?.isOpen || !!st?.bank?.isOpen;
            if (modalOpen) {
                await clearUi(bot, sdk, 3);
                await sdk.waitForTicks(2).catch(() => {});
                continue;
            }
            break;
        }
        const options = st.dialog.options ?? [];
        const before = signature();
        const isContinue = options.length === 0 || (options.length === 1 && /click here to continue/i.test(options[0]!.text));
        if (isContinue) {
            await continueDialog(sdk);
        } else {
            const want = path[step];
            const hit = want ? options.find(o => want.test(o.text)) : undefined;
            if (!hit) {
                unmatched.push(options.map(o => o.text));
                break; // a choice we did not plan for (or the path is done): stop rather than guess
            }
            if (await clickDialogText(sdk, hit.text)) {
                taken.push(hit.text);
                step++;
            }
        }
        await waitForNewPage(before);
    }
    return { ok: step === path.length, taken, unmatched };
}
