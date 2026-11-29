// Session supervisor (docs/ACCOUNT-PROGRESSION.md §2, milestones M0 + M3).
//
//   bun scripts/supervise.ts <bot> [--sessions N] [--dry-run] [--once] [--plan <path>]
//   bun scripts/supervise.ts <bot> --unblock <task-id|all>
//   bun scripts/supervise.ts <bot> --rebuild [--dry-run]     (one-off, issue #1)
//
// What it guarantees, and why each one is here:
//   - never logs in without a runnable task (preconditions are evaluated from the last
//     session's status.json, so a broken account gets a repair task, not a doomed
//     training task);
//   - every session is a normal scripts/batch.sh batch, which always ends in an in-game
//     logout - the supervisor never holds a session open;
//   - a session counts only when its own per-run status file (RS_STATUS_OUT) proves it moved
//     something, so an empty run cannot inherit a previous verdict;
//   - a session is classified on three independent facts (progressed / aborted / degenerate,
//     see scripts/lib/session-outcome.ts) instead of one "xp > 0" bit, so a 34k-xp session
//     that stopped on HP is recorded as ABORTED with its rate, not as a bare FAIL;
//   - only no-progress sessions count toward the 3-strike block (I7): a task that keeps
//     earning and keeps aborting is a food/HP problem, not a broken task;
//   - the ledger (bots/<bot>/progression.json) records measured xp/tick for every session
//     that spent ticks, which is what the rate policy below consumes.
//
// It is a loop, not a daemon: `--sessions` bounds it, and a cron/timer restart is fine
// because the lock file makes concurrent supervisors on one bot impossible.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';

import { scoreWithTravel, travelTicks, type Point } from './lib/travel';
import {
    applyOutcome,
    computeOutcome,
    emptyLedger,
    levelsGained,
    median,
    normalizeLedger,
    rebuildLedger,
    shouldBlock,
    type Ledger,
    type LevelsBasis,
    type Outcome,
    type RunStatus,
    type StatusFile,
    type TaskLike,
    type TaskRecord,
} from './lib/session-outcome';

const ROOT = join(import.meta.dir, '..');

type Precondition = string;

type Task = TaskLike & {
    /**
     * 'repair' pre-empts everything when its preconditions hold; 'quest' ranks against
     * training by levels-per-tick but is a one-off (see scoreTask); 'train' is the default.
     */
    priority?: 'repair' | 'quest' | 'train';
    /** Reward xp as the WIKI states it (client units); plan.xp_rate converts to server xp. */
    reward_xp?: Record<string, number>;
    preconditions?: Precondition[];
    /** Stop running this task once every skill here reaches its target. */
    target?: Record<string, number>;
    duration_ms?: number;
    env?: Record<string, string>;
    /** Rate floor, xp/tick, below which a session is degenerate. See resolveRateFloor. */
    min_xp_per_tick?: number;
    /** Where this task happens. Without it the task is scored as if it were already here. */
    area?: Point;
    /** Tiles within which the bot counts as "already at" the area (default 6). */
    radius?: number;
    /** Measured chance of dying on this task, 0..1. Defaults to 0 (unmeasured). */
    death_chance?: number;
    /** True when the bot may be carrying something the keep-3 does not cover. */
    loot_at_risk?: boolean;
};

type Plan = {
    bot: string;
    profile: 'local' | 'community';
    sessions?: number;
    session_gap_s?: number;
    playtime_budget_s?: number;
    /**
     * Server xp multiplier of this world (local world and community both run 25; stated
     * explicitly because quest reward tables are quoted in 1x units).
     */
    xp_rate?: number;
    /**
     * How old bots/<bot>/status.<profile>.json may be before its *positive* answers stop
     * selecting a task. A status file is only written by a recorded run, so an unrecorded
     * session (fleet run, manual script) makes it stale - and then "has_net: true" is a claim
     * about the past, not about the account (issue #5).
     */
    max_status_age_s?: number;
    /** Plan-wide rate floor, overridden per task. */
    default_min_xp_per_tick?: number;
    tasks: Task[];
};

// ---------------------------------------------------------------------------
// xp curve (server/engine/src/engine/entity/Player.ts:80-86) - the marginal cost of the
// next level is what turns xp/tick into levels/tick.
// ---------------------------------------------------------------------------
function xpForLevel(level: number): number {
    let acc = 0;
    for (let i = 1; i <= Math.min(level, 99); i++) acc += Math.floor(i + Math.pow(2.0, i / 10.0) * 300.0);
    return Math.floor(acc / 4) * 10;
}
function marginalXp(level: number): number {
    return Math.max(1, xpForLevel(level) - xpForLevel(level - 1));
}

function parseArgs(argv: string[]) {
    const positional: string[] = [];
    const flags: Record<string, string | boolean> = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        if (a.startsWith('--')) {
            const key = a.slice(2);
            const next = argv[i + 1];
            if (next && !next.startsWith('--')) {
                flags[key] = next;
                i++;
            } else flags[key] = true;
        } else positional.push(a);
    }
    return { positional, flags };
}

const log = (msg: string) => console.log(`[supervise] ${msg}`);

function loadJson<T>(path: string, fallback: T): T {
    if (!existsSync(path)) return fallback;
    try {
        return JSON.parse(readFileSync(path, 'utf8')) as T;
    } catch {
        return fallback;
    }
}

// ---------------------------------------------------------------------------
// Preconditions are evaluated against the last session's status.json. Unknown data is
// treated as "not satisfied" for training and "maybe" for repair: an account with no
// status file gets repaired/probed rather than trusted.
// ---------------------------------------------------------------------------
export type PreconditionVerdict = { ok: boolean; why: string };

const itemNames = (status: StatusFile | null) => [
    ...(status?.inventory ?? []),
    ...(status?.equipment ?? []),
];

function invCountAll(status: StatusFile | null, re: RegExp): number {
    return itemNames(status).filter(([name]) => re.test(name)).reduce((n, [, c]) => n + c, 0);
}

/** Journal state for a quest precondition. `null` = the status file could not answer. */
function journalStatus(status: StatusFile | null, name: string): string | null {
    if (!status?.quests) return null;
    const re = new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    return status.quests.find(q => re.test(q.name))?.status ?? null;
}

function evalPrecondition(p: string, status: StatusFile | null): PreconditionVerdict {
    const missing = (re: RegExp) => !status || invCountAll(status, re) === 0;
    const quest = /^quest_(not_complete|complete):(.+)$/.exec(p);
    if (quest) {
        const st = journalStatus(status, quest[2]!);
        const want = quest[1] === 'complete';
        if (st === null) return { ok: false, why: `journal unknown for "${quest[2]}"` };
        const done = st === 'complete';
        return { ok: done === want, why: `journal ${quest[2]} = ${st}` };
    }
    switch (p) {
        case 'has_axe':
            return { ok: !missing(/axe/i), why: missing(/axe/i) ? 'no axe in inventory/equipment' : 'axe held' };
        case 'missing_axe':
            return { ok: missing(/axe/i), why: missing(/axe/i) ? 'no axe held' : 'axe held' };
        case 'has_tinderbox':
            return { ok: !missing(/tinderbox/i), why: missing(/tinderbox/i) ? 'no tinderbox' : 'tinderbox held' };
        case 'missing_tinderbox':
            return { ok: missing(/tinderbox/i), why: missing(/tinderbox/i) ? 'no tinderbox' : 'tinderbox held' };
        case 'has_pickaxe':
            return { ok: !missing(/pickaxe/i), why: missing(/pickaxe/i) ? 'no pickaxe' : 'pickaxe held' };
        case 'has_knife':
            return { ok: !missing(/^knife$/i), why: missing(/^knife$/i) ? 'no knife' : 'knife held' };
        case 'has_net':
            return { ok: !missing(/fishing net/i), why: missing(/fishing net/i) ? 'no fishing net' : 'net held' };
        case 'missing_net':
            return { ok: missing(/fishing net/i), why: missing(/fishing net/i) ? 'no fishing net' : 'net held' };
        case 'no_food': {
            // Edible only: raw fish match a naive /shrimps/ test but cannot be eaten.
            const food = invCountAll(status, /^(?!raw )(?=.*(bread|shrimps|meat|trout|salmon|tuna|cake))/i);
            return { ok: food === 0, why: `edible items: ${food}` };
        }
        case 'has_food': {
            const food = invCountAll(status, /^(?!raw )(?=.*(bread|shrimps|meat|trout|salmon|tuna|cake))/i);
            return { ok: food > 0, why: `edible items: ${food}` };
        }
        default:
            break;
    }
    const lvl = /^level:(\w+)(>=|<=|<|>)(\d+)$/.exec(p);
    if (lvl) {
        const cur = status?.levels[lvl[1]!] ?? 0;
        const n = Number(lvl[3]);
        const ok =
            lvl[2] === '>='
                ? cur >= n
                : lvl[2] === '<='
                  ? cur <= n
                  : lvl[2] === '>'
                    ? cur > n
                    : cur < n;
        return { ok, why: `${lvl[1]} ${cur} ${lvl[2]} ${n}` };
    }
    const gold = /^gold>=(\d+)$/.exec(p);
    if (gold) {
        const held = invCountAll(status, /^coins$/i);
        return { ok: held >= Number(gold[1]), why: `coins ${held}` };
    }
    log(`unknown precondition "${p}" - treating as unsatisfied`);
    return { ok: false, why: 'unknown precondition' };
}

function targetMet(task: Task, status: StatusFile | null): boolean {
    if (!task.target || !status) return false;
    return Object.entries(task.target).every(([skill, want]) => (status.levels[skill] ?? 0) >= want);
}

// ---------------------------------------------------------------------------
// Status-file age (issue #5).
//
// Preconditions are read from bots/<bot>/status.<profile>.json, which is only written by a
// recorded run. Fleet runs, manual scripts and crashed batches do not write it, so the file
// can be hours old - and then "has_net: true" is a claim about the past. w19 was sent on the
// `food` task with a 4.5-hour-old status that still listed a fishing net the account had lost
// when it died. Past `max_status_age_s` a state-dependent precondition is therefore *unknown*,
// not satisfied, and the supervisor probes instead of guessing.
// ---------------------------------------------------------------------------
type Freshness = { ageS: number | null; fresh: boolean; maxAgeS: number };

function freshness(status: StatusFile | null, plan: Plan): Freshness {
    const maxAgeS = Number(plan.max_status_age_s ?? 1800);
    if (!status) return { ageS: null, fresh: false, maxAgeS };
    const ms = Date.parse(status.stateAt ?? status.updated);
    if (!Number.isFinite(ms)) return { ageS: null, fresh: false, maxAgeS };
    const ageS = Math.max(0, (Date.now() - ms) / 1000);
    return { ageS, fresh: ageS <= maxAgeS, maxAgeS };
}

/** A login that only observes and records state, so the next decision has fresh evidence. */
const PROBE_TASK: Task = { id: 'probe', program: 'probe.ts', priority: 'repair', duration_ms: 20_000 };

/** The bot's current position, as this world's status file last published it. */
function positionOf(status: StatusFile | null): Point | null {
    const p = status?.pos;
    if (!p || !Array.isArray(p) || p.length < 2) return null;
    const [x, z] = p;
    return typeof x === 'number' && typeof z === 'number' ? { x, z } : null;
}

function levelFromXp(xp: number): number {
    for (let i = 98; i >= 0; i--) if (xp >= xpForLevel(i + 1)) return Math.min(i + 2, 99);
    return 1;
}

/**
 * Levels a quest is worth from here, on this server's curve.
 *
 * The reward tables (wiki/quests/*.md, scripts/quests.ts) are quoted in the units a 1x world
 * shows a player, which the engine sends as server-xp / 10 (UpdateStatEncoder.ts:12). This
 * world runs xpRate 25, so the honest conversion is `wikiXp * 10 * xpRate`; without it Cook's
 * Assistant looks like 300 xp (level 1) instead of 75,000 (Cooking 1 -> 28).
 */
function questLevels(task: Task, status: StatusFile | null, plan: Plan): number | null {
    if (!task.reward_xp || !plan.xp_rate || !status) return null;
    let levels = 0;
    for (const [skill, wikiXp] of Object.entries(task.reward_xp)) {
        // BOTH sides must be in the same unit: the curve (`xpForLevel`/`levelFromXp`) is server
        // xp, `status.xp` is what the client published, i.e. server xp / 10 (UpdateStatEncoder).
        const curServerXp = (status.xp[skill] ?? 0) * 10;
        const gain = wikiXp * 10 * plan.xp_rate;
        levels += levelFromXp(curServerXp + gain) - levelFromXp(curServerXp);
    }
    return levels;
}

/**
 * Rate policy: explore unmeasured tasks once, then run the task with the best
 * levels-per-tick. `xpPerTick / marginal_xp(next level)` is directly comparable across
 * skills, which is why breadth falls out of it for free (low levels are cheap).
 */
function scoreTask(
    task: Task,
    record: TaskRecord | undefined,
    status: StatusFile | null,
    plan: Plan,
    ledger: Ledger,
    here: Point | null,
    tickMs: number
): number {
    if (targetMet(task, status)) return -1;
    const raw = rawScore(task, record, status, plan, ledger);
    if (raw <= 0) return raw;
    // Where the work happens decides how much of that rate survives the trip. Without an
    // `area` in the plan we cannot do better than the old behaviour, so say so once per task.
    if (!task.area) {
        if (raw !== Number.POSITIVE_INFINITY) warnOnce(`task "${task.id}" has no area - scoring it as if the bot were already there`);
        return raw;
    }
    const sessionTicks = Math.max(1, Math.round((task.duration_ms ?? 45_000) / tickMs));
    return scoreWithTravel({
        ratePerTick: raw,
        sessionTicks,
        here,
        area: task.area,
        radius: task.radius,
        deathChance: task.death_chance,
        lootAtRisk: task.loot_at_risk,
    });
}

const warned = new Set<string>();
function warnOnce(msg: string): void {
    if (warned.has(msg)) return;
    warned.add(msg);
    log(`warn: ${msg}`);
}

/** The task's rate in levels-per-tick, before travel and death are priced in. */
function rawScore(task: Task, record: TaskRecord | undefined, status: StatusFile | null, plan: Plan, ledger: Ledger): number {
    if (task.priority === 'quest') {
        // A quest is a one-off: its value is the levels it pays, its cost the ticks it took last
        // time. Unmeasured quests score highest (explore first), same as training.
        const record = ledger.tasks[task.id];
        const levels = questLevels(task, status, plan);
        if (levels === null) {
            // Cannot be ranked (no reward_xp, or the plan declares no xp_rate): say so and let
            // training win, instead of an infinity that starves everything else forever.
            log(`  warn ${task.id}: no reward_xp/xp_rate - cannot rank this quest, so it scores 0`);
            return 0;
        }
        const ticks = ledger.sessions.filter(s => s.task === task.id && s.ticks > 0).map(s => s.ticks);
        const measuredTicks = median(ticks);
        const raw = measuredTicks > 0 ? levels / measuredTicks : Number.POSITIVE_INFINITY;
        // A quest that aborts without completing (each abort is cheap, so its measured rate looks
        // great) must not outrank training forever. Halve per abort until it is retired.
        const aborts = record?.aborts ?? 0;
        return raw / (1 + aborts);
    }
    const measured = median(record?.xpPerTick ?? []);
    if (measured <= 0) return Number.POSITIVE_INFINITY; // unmeasured: explore first
    const skills = Object.keys(task.target ?? {});
    if (skills.length === 0) return measured;
    const level = Math.min(...skills.map(s => status?.levels[s] ?? 1));
    return measured / marginalXp(level + 1);
}

function selectTask(plan: Plan, ledger: Ledger, status: StatusFile | null, fresh: Freshness): Task | null {
    const blocked = (t: Task) => !!ledger.tasks[t.id]?.blocked;
    // A quest whose journal already reads complete never reruns, whatever the plan says.
    const alreadyDone = (t: Task) => t.quest !== undefined && journalStatus(status, t.quest) === 'complete';
    const staleSkipped: string[] = [];

    const unknownSkipped: string[] = [];
    const runnable = plan.tasks.filter(t => {
        if (blocked(t) || alreadyDone(t)) return false;
        const pre = t.preconditions ?? [];
        if (pre.length === 0) return true;
        if (!fresh.fresh) {
            // State-dependent preconditions cannot be answered by a stale file (#5).
            staleSkipped.push(`${t.id} (needs ${pre.join(', ')})`);
            return false;
        }
        const verdicts = pre.map(p => ({ p, v: evalPrecondition(p, status) }));
        const failed = verdicts.filter(x => !x.v.ok);
        if (failed.length > 0) log(`  skip ${t.id}: ${failed.map(f => `${f.p}: ${f.v.why}`).join('; ')}`);
        // A *fresh* file that still cannot answer (no journal in this run's status) is the same
        // situation as staleness: the only way to learn is to look.
        if (failed.some(f => f.v.why.startsWith('journal unknown'))) unknownSkipped.push(t.id);
        return failed.length === 0;
    });

    if (staleSkipped.length > 0) {
        const age = fresh.ageS === null ? 'no status file' : `${Math.round(fresh.ageS)}s old (max ${fresh.maxAgeS}s)`;
        log(`status is ${age}: cannot evaluate ${staleSkipped.join(', ')}`);
    }

    const repairs = runnable.filter(t => t.priority === 'repair');
    if (repairs.length > 0) return repairs[0]!;

    const here = positionOf(status);
    const tickMs = plan.profile === 'community' ? 400 : 100;
    const ranked = runnable
        .filter(t => t.priority !== 'repair')
        .map(t => {
            const score = scoreTask(t, ledger.tasks[t.id], status, plan, ledger, here, tickMs);
            // Ties among unmeasured tasks ("explore") are broken by the walk: trying the nearest
            // unknown beats walking 63 tiles to be surprised.
            const walk = t.area && here ? travelTicks(here, t.area) : Number.MAX_SAFE_INTEGER;
            return { task: t, score, walk };
        })
        .filter(x => x.score >= 0)
        .sort((a, b) => (b.score === a.score ? a.walk - b.walk : b.score - a.score));
    if (ranked[0]) {
        // The policy is only auditable if it says what it compared: SUPERVISE_SCORES=1 logs the
        // ranked rates (already discounted for travel/death) before the pick.
        if (process.env.SUPERVISE_SCORES) {
            for (const r of ranked) {
                log(
                    `  cmp ${r.task.id.padEnd(12)} score=${r.score === Number.POSITIVE_INFINITY ? 'explore' : r.score.toFixed(4)}` +
                        `${r.walk !== Number.MAX_SAFE_INTEGER ? ` walk=${r.walk}t` : ''}`
                );
            }
        }
        return ranked[0].task;
    }

    // Nothing runnable and the evidence is stale: one cheap session buys fresh evidence for
    // every precondition, instead of a login spent on a task that cannot work.
    if ((staleSkipped.length > 0 || unknownSkipped.length > 0) && !blocked(PROBE_TASK)) return PROBE_TASK;
    return null;
}

// ---------------------------------------------------------------------------
async function runBatch(bot: string, task: Task, profilePath: string): Promise<{ rc: number; statusPath: string | null; output: string }> {
    const env: Record<string, string> = {
        ...process.env as Record<string, string>,
        RS_BOT_ENV: profilePath,
        ...(task.env ?? {}),
    };
    if (task.duration_ms) {
        env.DURATION_MS = String(task.duration_ms);
        env.WOODCUT_MS = String(task.duration_ms);
        env.SCRIPT_TIMEOUT = String(Math.ceil(task.duration_ms / 1000) + 90);
    }
    const proc = Bun.spawn(['bash', join(ROOT, 'scripts/batch.sh'), bot, task.program], {
        cwd: ROOT,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    const rc = await proc.exited;
    const output = out + err;
    const statusPath = /status=(\S+)/.exec(output)?.[1] ?? null;
    return { rc, statusPath: statusPath && existsSync(statusPath) ? statusPath : null, output };
}

/**
 * Levels the session started with, read from the trace's first record: the observer takes a
 * state digest before the first action, so this cannot be stale (see levelsGained).
 */
function traceStartLevels(tracePath: string | null | undefined): Record<string, number> | null {
    if (!tracePath || !existsSync(tracePath)) return null;
    try {
        const first = readFileSync(tracePath, 'utf8').split('\n', 1)[0];
        if (!first) return null;
        const rec = JSON.parse(first) as { state?: { skills?: Record<string, [number, number]> } | null };
        const skills = rec.state?.skills;
        if (!skills) return null;
        const out: Record<string, number> = {};
        for (const [name, pair] of Object.entries(skills)) out[name] = pair[0];
        return out;
    } catch {
        return null;
    }
}

function describe(task: Task, outcome: Outcome, levelsGained: number): string {
    const rate = outcome.ticks > 0 ? `${outcome.xpPerTick.toFixed(1)} xp/tick` : 'no ticks';
    const why = outcome.aborted ? `, ${outcome.aborted}` : outcome.degenerate ? `, below the ${outcome.floor} xp/tick floor` : '';
    return `  ${outcome.verdict} ${task.id}: ${outcome.xp} xp over ${outcome.ticks} ticks (${rate}), +${levelsGained} levels${why}`;
}

// ---------------------------------------------------------------------------
// One-off rebuild of an existing ledger from the per-run status files (issue #1). The
// sessions stay where they are; every derived field is re-derived from the run that produced
// it. Task `blocked` flags are operator state and are preserved.
// ---------------------------------------------------------------------------
function runStatusFiles(bot: string): RunStatus[] {
    const dir = join(ROOT, 'runs');
    if (!existsSync(dir)) return [];
    const out: RunStatus[] = [];
    for (const name of readdirSync(dir)) {
        if (!name.startsWith(`${bot}-`) || !name.endsWith('-status.json')) continue;
        const path = join(dir, name);
        const status = loadJson<StatusFile | null>(path, null);
        if (!status?.lastBatch) continue;
        out.push({ path, updated: status.updated, status, startLevels: traceStartLevels(status.lastBatch.tracePath) });
    }
    return out;
}

function doRebuild(bot: string, plan: Plan, ledgerPath: string, ledger: Ledger, dryRun: boolean) {
    const runs = runStatusFiles(bot);
    // The probe is synthetic (not in the plan) but its recorded sessions must keep their kind or
    // a rebuild re-derives a PASSing probe as a no-progress FAIL.
    const { ledger: rebuilt, changes, unmatched } = rebuildLedger({ ledger, tasks: [PROBE_TASK, ...plan.tasks], runs, plan });
    log(`rebuild: ${rebuilt.sessions.length} session(s), ${runs.length} run status file(s), ${changes.length} changed, ${unmatched.length} unmatched`);
    for (const c of unmatched) log(`  UNMATCHED ${c.at} ${c.task} (${c.program}) - kept as recorded, no run file to re-derive from`);
    for (const c of changes) {
        const before = `${c.before.verdict} ${c.before.xp} xp/${c.before.ticks} ticks${c.before.progressed === undefined ? '' : ` progressed=${c.before.progressed}`}`;
        const after = `${c.after.verdict} ${c.after.xp} xp/${c.after.ticks} ticks progressed=${c.after.progressed} aborted=${c.after.aborted ?? 'null'}${c.after.degenerate ? ' degenerate' : ''} (${c.after.xpPerTick.toFixed(2)} xp/tick)`;
        log(`  ${c.task.padEnd(12)} ${before}\n      -> ${after}`);
    }
    for (const [id, rec] of Object.entries(rebuilt.tasks)) {
        log(
            `  task ${id.padEnd(12)} attempts=${rec.attempts} pass=${rec.passes} abort=${rec.aborts} fail=${rec.fails} ` +
                `median=${median(rec.xpPerTick).toFixed(2)} xp/tick blocked=${rec.blocked}`
        );
    }
    if (dryRun) {
        log('dry run: ledger not written');
        return;
    }
    writeFileSync(ledgerPath, JSON.stringify(rebuilt, null, 2) + '\n');
    log(`ledger rewritten: bots/${bot}/progression.json`);
}

async function main() {
    const { positional, flags } = parseArgs(process.argv.slice(2));
    const bot = positional[0] ?? 'bogocat';

    const ledgerPath = join(ROOT, 'bots', bot, 'progression.json');
    const ledger = normalizeLedger(loadJson<Ledger>(ledgerPath, emptyLedger(bot)));

    // Clearing a block is an explicit operator act, never automatic: the whole point of
    // blocking is that a human looks at why it failed.
    if (flags.unblock) {
        const target = String(flags.unblock);
        for (const [id, rec] of Object.entries(ledger.tasks)) {
            if (target === 'all' || target === id) {
                rec.blocked = false;
                rec.consecutiveFails = 0;
                log(`unblocked ${id}`);
            }
        }
        ledger.updated = new Date().toISOString();
        writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
        rmSync(join(ROOT, 'bots', bot, 'NEEDS-OPERATOR.md'), { force: true });
        return;
    }

    const planPath = String(flags.plan ?? join(ROOT, 'bots', bot, 'plan.json'));
    if (!existsSync(planPath)) throw new Error(`no plan at ${planPath} - see docs/ACCOUNT-PROGRESSION.md §2`);

    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as Plan;

    if (flags.rebuild) {
        doRebuild(bot, plan, ledgerPath, ledger, !!flags['dry-run']);
        return;
    }

    const sessions = Number(flags.sessions ?? plan.sessions ?? 1);
    const gapS = Number(plan.session_gap_s ?? 15);
    const dryRun = !!flags['dry-run'];

    // Read the status for THIS world only: a local batch must not satisfy a community
    // precondition, or the supervisor would train a dead account instead of repairing it.
    const statusPath = join(ROOT, 'bots', bot, `status.${plan.profile}.json`);

    const profileName = plan.profile === 'community' ? 'bot.env' : 'bot.local.env';
    const profilePath = join(ROOT, 'bots', bot, profileName);
    if (!existsSync(profilePath)) throw new Error(`no env profile for ${bot}: ${profilePath}`);


    // One supervisor per bot, ever. A stale lock (dead pid) is reclaimed.
    const lockDir = join(ROOT, 'runs', 'local');
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, `supervise-${bot}.lock`);
    if (existsSync(lockPath)) {
        const pid = Number(readFileSync(lockPath, 'utf8').trim());
        const alive = pid > 0 && (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
        if (alive) throw new Error(`another supervisor holds ${lockPath} (pid ${pid})`);
        log(`reclaiming stale lock (pid ${pid} gone)`);
    }
    writeFileSync(lockPath, String(process.pid));

    let ran = 0;
    try {
        for (let i = 0; i < sessions; i++) {
            const status = loadJson<StatusFile | null>(statusPath, null);

            // Playtime budget (the board rewards not playing, so this is a spend control).
            if (plan.playtime_budget_s) {
                const tickMs = plan.profile === 'community' ? 400 : 100;
                const spentS = (ledger.totals.ticks * tickMs) / 1000;
                if (spentS >= plan.playtime_budget_s) {
                    log(`playtime budget spent (${Math.round(spentS)}s of ${plan.playtime_budget_s}s) - stopping`);
                    break;
                }
            }

            const fresh = freshness(status, plan);
            const task = selectTask(plan, ledger, status, fresh);
            if (!task) {
                log('no runnable task - every target is met, every task is blocked, or the evidence is stale');
                break;
            }

            const ageText = fresh.ageS === null ? 'no status file' : `${Math.round(fresh.ageS)}s old`;
            log(`session ${i + 1}/${sessions}: ${task.id} (${task.program})  [status ${ageText}${fresh.fresh ? '' : ` - STALE, max ${fresh.maxAgeS}s`}]`);
            if (dryRun) {
                log(` dry run: would run ${task.program} with ${JSON.stringify(task.env ?? {})}`);
                continue;
            }

            const { rc, statusPath: runStatus, output } = await runBatch(bot, task, profilePath);
            const run = runStatus ? loadJson<StatusFile | null>(runStatus, null) : null;
            // Session-local level delta: the trace's pre-session digest, never a status file
            // that an unrecorded run may have left behind.
            const traceStart = traceStartLevels(run?.lastBatch.tracePath);
            const levelsBasis: LevelsBasis = traceStart ? 'trace' : (run?.lastBatch.ticks ?? 0) > 0 ? 'status' : 'none';
            const levelsThisSession = levelsGained(
                traceStart ?? (levelsBasis === 'status' ? (status?.levels ?? null) : null),
                run?.levels ?? null
            );
            const outcome = computeOutcome({ task, status: run, batchRc: rc, plan, outputTail: output });
            const record = applyOutcome(ledger, task, outcome, levelsThisSession);
            writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');

            log(describe(task, outcome, levelsThisSession));
            if (levelsBasis === 'status') log('  note: no trace, so the level delta is measured against the last recorded status (it may include unrecorded runs)');
            if (outcome.verdict === 'FAIL' || outcome.verdict === 'ERROR') log(`  reason: ${outcome.error}`);
            if (outcome.degenerate) {
                log(`  degenerate: ${outcome.xpPerTick.toFixed(2)} xp/tick is below the ${outcome.floor} floor - progress, but not a session worth repeating`);
                if (record.consecutiveDegenerate >= 3) {
                    // A warning, not a block: whether a slow-but-working task is worth its ticks
                    // is a rate-policy question (§3), and blocking on it would hide the task from
                    // the very measurement that answers it.
                    log(
                        `  WARN ${task.id}: ${record.consecutiveDegenerate} degenerate sessions in a row ` +
                            `(${median(record.xpPerTick).toFixed(2)} xp/tick median vs a ${outcome.floor} floor) - ` +
                            `lower the floor, fix the program, or drop the task`
                    );
                }
            }

            if (shouldBlock(record)) {
                record.blocked = true;
                writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
                log(`ESCALATE ${bot}: task "${task.id}" has ${record.consecutiveFails} consecutive no-progress sessions - blocked. last error: ${record.lastError}`);
                writeFileSync(
                    join(ROOT, 'bots', bot, 'NEEDS-OPERATOR.md'),
                    `# ${bot}: task "${task.id}" blocked\n\n` +
                        `${record.consecutiveFails} consecutive sessions with no measurable progress.\n\n` +
                        `Last error: ${record.lastError}\n\n` +
                        `Program: ${task.program}\nLedger: bots/${bot}/progression.json\n`
                );
            }
            ran++;
            if (record.blocked) break;
            if (i < sessions - 1) await Bun.sleep(gapS * 1000);
        }
    } finally {
        rmSync(lockPath, { force: true });
    }

    const totals = ledger.totals;
    log(
        `done: ${ran} session(s) this run, ${totals.sessions} total ` +
            `(${totals.passes} pass / ${totals.aborts} aborted-with-progress / ${totals.fails} no-progress), ` +
            `${totals.levelsGained} levels, ${totals.xp} xp`
    );
    log(`ledger: bots/${bot}/progression.json`);
    if (totals.fails > 0 && totals.passes === 0) process.exitCode = 1;
}

await main();
