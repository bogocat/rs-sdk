// Observation layer for bot runs (docs/AGENT-DESIGN.md §3 captures, §4 status).
//
// Two independent, env-gated outputs, both off by default so upstream behaviour is
// unchanged:
//
//   RS_TRACE=1   -> runs/traces/<session>.jsonl, one record per observed bot action
//   RS_STATUS=1  -> bots/<bot>/status.json, the persisted "how is the bot doing" file
//
// The trace is a *digest*, never the full world state: one `sdk/cli.ts` dump measured
// 27,928 bytes at a quiet Lumbridge tile and scales with nearby entities. Chat is
// excluded by construction (the projection below is a whitelist), so an agent reading
// its own traces cannot be prompt-injected by another player.
//
// Effects are what matter, not dispatch: `sdk.send*` success means the packet left the
// client. Every record therefore carries the state diff (xp, inventory, tick cost) that
// the action actually produced.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';

import type { BotSDK } from './index';
import type { BotActions } from './actions';
import type { ActionResult, BotWorldState, InventoryItem } from './types';

const REPO_ROOT = join(import.meta.dir, '..');
const TRACE_DIR = join(REPO_ROOT, 'runs', 'traces');

type Digest = {
    tick: number;
    pos: [number, number] | null;
    hp: [number, number] | null;
    lifeId: number | null;
    skills: Record<string, [number, number]>; // name -> [baseLevel, experience]
    inv: [string, number][];
    invCount: number;
    dialogOpen: boolean;
    modalOpen: boolean;
    nearbyLocs: string[];
    nearbyNpcs: string[];
};

function digest(state: BotWorldState | null): Digest | null {
    if (!state) return null;
    const skills: Record<string, [number, number]> = {};
    for (const s of state.skills ?? []) {
        if (s.experience > 0) skills[s.name] = [s.baseLevel, s.experience];
    }
    const inv: [string, number][] = (state.inventory ?? []).map((i: InventoryItem) => [i.name, i.count]);
    return {
        tick: state.tick,
        // worldX/worldZ are absolute map coordinates; x/z are zone-local.
        pos: state.player ? [state.player.worldX, state.player.worldZ] : null,
        hp: state.player ? [state.player.hp, state.player.maxHp] : null,
        lifeId: state.player?.lifeId ?? null,
        skills,
        inv,
        invCount: inv.length,
        dialogOpen: !!state.dialog?.isOpen,
        modalOpen: !!state.modalOpen,
        nearbyLocs: (state.nearbyLocs ?? []).slice(0, 8).map(l => `${l.name}@${l.x},${l.z}`),
        nearbyNpcs: (state.nearbyNpcs ?? []).slice(0, 8).map(n => n.name),
    };
}

function xpDelta(before: Digest | null, after: Digest | null): Record<string, number> {
    const out: Record<string, number> = {};
    if (!before || !after) return out;
    for (const [name, [, xp]] of Object.entries(after.skills)) {
        const prev = before.skills[name]?.[1] ?? 0;
        if (xp !== prev) out[name] = xp - prev;
    }
    return out;
}

function invDelta(before: Digest | null, after: Digest | null): [string, number][] {
    if (!before || !after) return [];
    const count = (d: Digest) => {
        const m = new Map<string, number>();
        for (const [name, n] of d.inv) m.set(name, (m.get(name) ?? 0) + n);
        return m;
    };
    const b = count(before);
    const a = count(after);
    const out: [string, number][] = [];
    for (const name of new Set([...b.keys(), ...a.keys()])) {
        const diff = (a.get(name) ?? 0) - (b.get(name) ?? 0);
        if (diff !== 0) out.push([name, diff]);
    }
    return out;
}

/** Compact, bounded rendering of action arguments: big loc/npc objects become identifiers. */
function argDigest(args: unknown[]): unknown[] {
    const one = (v: unknown): unknown => {
        if (v === null || v === undefined) return v;
        if (typeof v === 'number' || typeof v === 'boolean') return v;
        if (typeof v === 'string') return v.length > 120 ? v.slice(0, 120) + '…' : v;
        if (v instanceof RegExp) return String(v);
        if (Array.isArray(v)) return v.slice(0, 12).map(one);
        const o = v as Record<string, unknown>;
        const picked: Record<string, unknown> = {};
        for (const key of ['name', 'id', 'index', 'x', 'z', 'level', 'slot', 'itemName', 'count', 'text', 'opIndex', 'option']) {
            if (o[key] !== undefined) picked[key] = o[key];
        }
        return Object.keys(picked).length > 0 ? picked : '[object]';
    };
    return args.map(one);
}

export type ObserverHandle = {
    /** Bot proxy that records every action. Pass this to the script instead of the raw bot. */
    bot: BotActions;
    /** Number of actions recorded so far. */
    count: () => number;
    /** Flush and return the batch tally (also written to status.json by the runner). */
    stop: () => TraceTally;
};

export type TraceTally = {
    session: string;
    tracePath: string | null;
    actions: number;
    okActions: number;
    failedActions: number;
    xpGained: Record<string, number>;
    ticks: number;
};

export function envFlag(name: string): boolean {
    const v = (process.env[name] ?? '').toLowerCase();
    return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function sessionId(scriptPath: string): string {
    if (process.env.RS_TRACE_SESSION) return process.env.RS_TRACE_SESSION;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const script = scriptPath.split('/').pop()?.replace(/\.ts$/, '') ?? 'script';
    return `${stamp}-${script}`;
}

/**
 * Wrap a bot in a recording proxy. Recording is per action, so this works for the
 * deterministic script tier today and the agent tier later without changing either.
 */
export function createObserver(opts: { bot: BotActions; sdk: BotSDK; scriptPath?: string }): ObserverHandle {
    const { bot, sdk } = opts;
    const scriptPath = opts.scriptPath ?? process.argv[1] ?? 'script.ts';
    const session = sessionId(scriptPath);
    const tracing = envFlag('RS_TRACE');
    const tier = process.env.RS_TRACE_TIER ?? 'T0';
    const actor = process.env.RS_TRACE_ACTOR ?? 'script';
    const gateway = process.env.GATEWAY_URL ?? (process.env.SERVER ? 'derived' : 'localhost');

    let tracePath: string | null = null;
    if (tracing) {
        mkdirSync(TRACE_DIR, { recursive: true });
        tracePath = join(TRACE_DIR, `${session}.jsonl`);
        writeFileSync(tracePath, '');
    }

    const startDigest = digest(sdk.getState());
    let actions = 0;
    let okActions = 0;
    let failedActions = 0;

    const record = (kind: string, args: unknown[], result: unknown, startedTick: number, startedAt: number, before: Digest | null) => {
        const after = digest(sdk.getState());
        const res = (result && typeof result === 'object' ? (result as ActionResult) : null) ?? null;
        const ok = res ? !!res.success : false;
        if (res) {
            if (res.success) okActions++;
            else failedActions++;
        }
        const rec = {
            ts: Date.now(),
            tick: after?.tick ?? startedTick,
            session,
            tier,
            script: scriptPath.split('/').pop(),
            actor,
            gateway,
            state: before,
            action: { kind, args: argDigest(args) },
            result: {
                ok,
                phase: res?.phase ?? null,
                reason: res?.reason ?? null,
                message: res?.message ? String(res.message).slice(0, 200) : null,
                ms: Date.now() - startedAt,
            },
            effect: {
                xpDelta: xpDelta(before, after),
                invDelta: invDelta(before, after),
                tickCost: before && after ? after.tick - before.tick : null,
            },
        };
        if (tracePath) appendFileSync(tracePath, JSON.stringify(rec) + '\n');
    };

    const wrapped = new Proxy(bot, {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            if (typeof value !== 'function' || typeof prop !== 'string' || prop.startsWith('_')) return value;
            // Only record action-shaped calls: the BotActions surface is all actions, but
            // skip anything that is clearly a helper/accessor returning plain data.
            return (...args: unknown[]) => {
                const before = digest(sdk.getState());
                const startedTick = before?.tick ?? 0;
                const startedAt = Date.now();
                actions++;
                let out: unknown;
                try {
                    out = (value as (...a: unknown[]) => unknown).apply(target, args);
                } catch (err) {
                    record(prop, args, { success: false, message: String((err as Error)?.message ?? err), phase: 'validation' }, startedTick, startedAt, before);
                    throw err;
                }
                if (out && typeof (out as Promise<unknown>).then === 'function') {
                    return (out as Promise<unknown>).then(
                        resolved => {
                            record(prop, args, resolved, startedTick, startedAt, before);
                            return resolved;
                        },
                        (err: unknown) => {
                            record(prop, args, { success: false, message: String((err as Error)?.message ?? err) }, startedTick, startedAt, before);
                            throw err;
                        }
                    );
                }
                record(prop, args, out, startedTick, startedAt, before);
                return out;
            };
        },
    });

    return {
        bot: wrapped,
        count: () => actions,
        stop: () => {
            const end = digest(sdk.getState());
            return {
                session,
                tracePath,
                actions,
                okActions,
                failedActions,
                xpGained: xpDelta(startDigest, end),
                ticks: startDigest && end ? end.tick - startDigest.tick : 0,
            };
        },
    };
}

// ---------------------------------------------------------------------------
// status.json — one answer to "is the bot working" (AGENT-DESIGN.md §4)
// ---------------------------------------------------------------------------

export type BotStatus = {
    bot: string;
    updated: string;
    server: string;
    levels: Record<string, number>;
    xp: Record<string, number>;
    pos: [number, number] | null;
    /** Inventory at the end of the session: the supervisor's precondition input. */
    inventory: [string, number][];
    /** Equipment at the end of the session: quests hand you things you then wear. */
    equipment: [string, number][];
    /**
     * The quest journal as the server published it. Absent (not empty) when the connected
     * client predates quest telemetry - an empty array would claim "no quests started",
     * which is a different fact from "this run could not see the journal".
     */
    quests?: Array<{ name: string; status: 'not_started' | 'in_progress' | 'complete' }>;
    questPoints?: number;
    /** When the state above was read from the client. Freshness is measured from this, not `updated`. */
    stateAt: string;
    hiscores: { playtime: string | null; overallLevel: number | null; overallRank: number | null; readAt: string | null; error?: string } | null;
    lastBatch: {
        script: string | null;
        verdict: 'PASS' | 'FAIL';
        error: string | null;
        durationMs: number;
        actions: number;
        ticks: number;
        xpGained: Record<string, number>;
        tracePath: string | null;
    };
    history: Array<{
        updated: string;
        verdict: 'PASS' | 'FAIL';
        script: string | null;
        server: string;
        ticks: number;
        xpPerTick: number;
        xpGained: Record<string, number>;
    }>;
    anomalies: string[];
};

const HISTORY_LIMIT = 20;

/** Which world a run belonged to. Local and community state must never be confused. */
export type WorldKind = 'local' | 'community';

export function worldKind(server = process.env.SERVER ?? ''): WorldKind {
    return !server || server === 'localhost' || server.startsWith('localhost:') ? 'local' : 'community';
}

function statusPath(botName: string, kind?: WorldKind): string {
    return join(REPO_ROOT, 'bots', botName, kind ? `status.${kind}.json` : 'status.json');
}

function readStatus(botName: string, kind?: WorldKind): BotStatus | null {
    const p = statusPath(botName, kind);
    if (!existsSync(p)) return null;
    try {
        return JSON.parse(readFileSync(p, 'utf8')) as BotStatus;
    } catch {
        return null;
    }
}

/** Live hiscores oracle. Local worlds have none; failure is recorded, never fatal. */
async function readHiscores(server: string, botName: string): Promise<BotStatus['hiscores']> {
    if (!server || server === 'localhost' || server.startsWith('localhost:')) return null;
    const url = `https://${server}/hiscores/player/${encodeURIComponent(botName)}?profile=main`;
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok)
            return { playtime: null, overallLevel: null, overallRank: null, readAt: new Date().toISOString(), error: `HTTP ${res.status}` };
        const html = await res.text();
        const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
        // The player page row is: Overall | <rank> | <level> | <playtime>. There is no XP
        // column — hiscores.ts renders rank, level, playtime only. Rank is the leaderboard
        // position under ORDER BY level DESC, playtime ASC.
        const overall = /Overall\s+([0-9,]+|-)\s+([0-9,]+)/.exec(text);
        const playtime = /([0-9]+m [0-9]+s|[0-9]+s)/.exec(text);
        return {
            playtime: playtime?.[1] ?? null,
            overallRank: overall?.[1] && overall[1] !== '-' ? Number(overall[1].replace(/,/g, '')) : null,
            overallLevel: overall?.[2] ? Number(overall[2].replace(/,/g, '')) : null,
            readAt: new Date().toISOString(),
        };
    } catch (err) {
        return {
            playtime: null,
            overallLevel: null,
            overallRank: null,
            readAt: new Date().toISOString(),
            error: String((err as Error)?.message ?? err),
        };
    }
}

export async function writeStatus(opts: {
    sdk: BotSDK;
    botName: string;
    scriptPath?: string;
    error?: Error | null;
    durationMs: number;
    tally: TraceTally;
}): Promise<BotStatus | null> {
    const { sdk, botName, error, durationMs, tally } = opts;
    const state = sdk.getState();
    // Stamp where the evidence came from: this is the freshness anchor the supervisor reads.
    const stateAt = new Date().toISOString();
    const d = digest(state);
    const server = process.env.SERVER ?? '';
    const kind = worldKind(server);
    // History/anomaly comparisons stay within one world: a local-world 20-second batch and
    // a community 120-second batch are not comparable runs.
    const previous = readStatus(botName, kind);
    const verdict: 'PASS' | 'FAIL' = error ? 'FAIL' : 'PASS';
    const script = (opts.scriptPath ?? process.argv[1] ?? '').split('/').pop() ?? null;

    const levels: Record<string, number> = {};
    const xp: Record<string, number> = {};
    for (const s of state?.skills ?? []) {
        // Unused client skill slots surface as Stat18/Stat19; the hiscores "Overall" level
        // is the sum of real skills, so including them would always overcount by 2.
        if (/^Stat\d+$/i.test(s.name)) continue;
        if (s.baseLevel > 0) levels[s.name] = s.baseLevel;
        if (s.experience > 0) xp[s.name] = s.experience;
    }

    const hiscores = await readHiscores(server, botName);

    // Anomaly rules are falsifiable checks, not vibes: each names the fact that sets it.
    const anomalies: string[] = [];
    const xpTick = tally.ticks > 0 ? Object.values(tally.xpGained).reduce((a, b) => a + b, 0) / tally.ticks : 0;
    if (Object.values(tally.xpGained).every(v => v <= 0)) anomalies.push('no xp delta in batch');
    if (tally.actions > 0 && tally.failedActions === tally.actions) anomalies.push('every action failed (dispatch never applied)');
    // Rate regression, compared only against runs on the same server with the same script:
    // a 20s local-world batch and a 120s community batch are not comparable runs.
    const comparable = (previous?.history ?? [])
        .filter(h => h.server === (server || 'localhost') && h.script === script && h.ticks > 0)
        .map(h => h.xpPerTick)
        .sort((a, b) => a - b);
    if (comparable.length >= 2 && xpTick > 0) {
        const median = comparable[Math.floor(comparable.length / 2)] ?? 0;
        if (median > 0 && xpTick < median * 0.5) anomalies.push(`xp/tick below half the trailing median (${xpTick.toFixed(1)} vs ${median.toFixed(1)})`);
    }
    if (previous?.hiscores?.playtime && hiscores?.playtime) {
        const seconds = (s: string) => {
            const m = /(?:(\d+)m )?(\d+)s/.exec(s);
            return m ? Number(m[1] ?? 0) * 60 + Number(m[2]) : null;
        };
        const before = seconds(previous.hiscores.playtime);
        const now = seconds(hiscores.playtime);
        if (before !== null && now !== null && now < before) anomalies.push(`hiscores playtime regressed (${before}s -> ${now}s)`);
    }

    const status: BotStatus = {
        bot: botName,
        updated: new Date().toISOString(),
        stateAt,
        server: server || 'localhost',
        levels,
        xp,
        pos: d?.pos ?? null,
        inventory: (state?.inventory ?? []).map((i: InventoryItem) => [i.name, i.count] as [string, number]),
        equipment: (state?.equipment ?? []).map((i: InventoryItem) => [i.name, i.count] as [string, number]),
        // Journal telemetry: the authority on "started / complete", which a quest task's
        // precondition and its effect check both need. Omitted, not emptied, when unknown.
        ...(state?.quests ? { quests: state.quests.map(q => ({ name: q.name, status: q.status })) } : {}),
        ...(typeof state?.questPoints === 'number' ? { questPoints: state.questPoints } : {}),
        hiscores,
        lastBatch: {
            script,
            verdict,
            error: error ? `${error.name}: ${error.message}`.slice(0, 300) : null,
            durationMs,
            actions: tally.actions,
            ticks: tally.ticks,
            xpGained: tally.xpGained,
            tracePath: tally.tracePath,
        },
        history: [
            ...(previous?.history ?? []),
            {
                updated: new Date().toISOString(),
                verdict,
                script,
                server: server || 'localhost',
                ticks: tally.ticks,
                xpPerTick: xpTick,
                xpGained: tally.xpGained,
            },
        ].slice(-HISTORY_LIMIT),
        anomalies,
    };

    const p = statusPath(botName);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(status, null, 2) + '\n');
    // Per-world copy: a local run must never become the preconditions a supervisor reads
    // before a community session (or the reverse). status.json stays "the latest run".
    writeFileSync(statusPath(botName, kind), JSON.stringify(status, null, 2) + '\n');
    // Per-run copy: a supervisor must attribute a verdict to the run that produced it.
    // Reading bots/<bot>/status.json alone shows the *latest* run, which is how a 4-bot
    // test reported PASS for a bot whose script never wrote anything.
    const out = process.env.RS_STATUS_OUT;
    if (out) {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, JSON.stringify(status, null, 2) + '\n');
    }
    return status;
}

export function readStatusFor(botName: string, kind?: WorldKind): BotStatus | null {
    return readStatus(botName, kind);
}
