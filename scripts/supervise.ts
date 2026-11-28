// Session supervisor (docs/ACCOUNT-PROGRESSION.md §2, milestones M0 + M3).
//
//   bun scripts/supervise.ts <bot> [--sessions N] [--dry-run] [--once] [--plan <path>]
//
// What it guarantees, and why each one is here:
//   - never logs in without a runnable task (preconditions are evaluated from the last
//     session's status.json, so a broken account gets a repair task, not a doomed
//     training task);
//   - every session is a normal scripts/batch.sh batch, which always ends in an in-game
//     logout - the supervisor never holds a session open;
//   - a session counts only when its own per-run status file (RS_STATUS_OUT) says PASS
//     with an observed effect, so an empty run cannot inherit a previous verdict;
//   - 3 consecutive failures of one task marks it blocked and emits ESCALATE instead of
//     retrying forever;
//   - the ledger (bots/<bot>/progression.json) records measured xp/tick per task, which is
//     what the rate policy below consumes.
//
// It is a loop, not a daemon: `--sessions` bounds it, and a cron/timer restart is fine
// because the lock file makes concurrent supervisors on one bot impossible.

import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'fs';
import { dirname, join } from 'path';

const ROOT = join(import.meta.dir, '..');

type Precondition = string;

type Task = {
    id: string;
    program: string;
    /** 'repair' tasks pre-empt training whenever their preconditions hold. */
    priority?: 'repair' | 'train';
    preconditions?: Precondition[];
    /** Stop running this task once every skill here reaches its target. */
    target?: Record<string, number>;
    duration_ms?: number;
    env?: Record<string, string>;
};

type Plan = {
    bot: string;
    profile: 'local' | 'community';
    sessions?: number;
    session_gap_s?: number;
    playtime_budget_s?: number;
    tasks: Task[];
};

type StatusFile = {
    updated: string;
    levels: Record<string, number>;
    xp: Record<string, number>;
    inventory: [string, number][];
    lastBatch: { verdict: 'PASS' | 'FAIL'; script: string | null; ticks: number; xpGained: Record<string, number> };
};

type TaskRecord = {
    attempts: number;
    passes: number;
    consecutiveFails: number;
    xpPerTick: number[];
    levelsGained: number;
    blocked: boolean;
    lastError?: string | null;
};

type Ledger = {
    bot: string;
    updated: string;
    sessions: Array<{
        at: string;
        task: string;
        program: string;
        verdict: 'PASS' | 'FAIL' | 'ERROR';
        ticks: number;
        xp: number;
        xpPerTick: number;
        levelsGained: number;
        error?: string | null;
    }>;
    tasks: Record<string, TaskRecord>;
    totals: { sessions: number; passes: number; fails: number; ticks: number; xp: number; levelsGained: number };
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

function emptyLedger(bot: string): Ledger {
    return {
        bot,
        updated: new Date().toISOString(),
        sessions: [],
        tasks: {},
        totals: { sessions: 0, passes: 0, fails: 0, ticks: 0, xp: 0, levelsGained: 0 },
    };
}

// ---------------------------------------------------------------------------
// Preconditions are evaluated against the last session's status.json. Unknown data is
// treated as "not satisfied" for training and "maybe" for repair: an account with no
// status file gets repaired/probed rather than trusted.
// ---------------------------------------------------------------------------
function invCount(status: StatusFile | null, re: RegExp): number {
    return (status?.inventory ?? []).filter(([name]) => re.test(name)).reduce((n, [, c]) => n + c, 0);
}

function evalPrecondition(p: string, status: StatusFile | null): boolean {
    const missing = (re: RegExp) => !status || invCount(status, re) === 0;
    switch (p) {
        case 'has_axe':
            return !missing(/axe/i);
        case 'missing_axe':
            return missing(/axe/i);
        case 'has_tinderbox':
            return !missing(/tinderbox/i);
        case 'missing_tinderbox':
            return missing(/tinderbox/i);
        case 'has_net':
            return !missing(/fishing net/i);
        case 'missing_net':
            return missing(/fishing net/i);
        case 'no_food':
            // Edible only: raw fish match a naive /shrimps/ test but cannot be eaten.
            return !status || invCount(status, /^(?!raw )(?=.*(bread|shrimps|meat|trout|salmon|tuna|cake))/i) === 0;
        case 'has_food':
            return !!status && invCount(status, /^(?!raw )(?=.*(bread|shrimps|meat|trout|salmon|tuna|cake))/i) > 0;
        default:
            break;
    }
    const lvl = /^level:(\w+)(>=|<=|<|>)(\d+)$/.exec(p);
    if (lvl) {
        const cur = status?.levels[lvl[1]!] ?? 0;
        const n = Number(lvl[3]);
        switch (lvl[2]) {
            case '>=':
                return cur >= n;
            case '<=':
                return cur <= n;
            case '>':
                return cur > n;
            case '<':
                return cur < n;
        }
    }
    const gold = /^gold>=(\d+)$/.exec(p);
    if (gold) return invCount(status, /^coins$/i) >= Number(gold[1]);
    log(`unknown precondition "${p}" - treating as unsatisfied`);
    return false;
}

function targetMet(task: Task, status: StatusFile | null): boolean {
    if (!task.target || !status) return false;
    return Object.entries(task.target).every(([skill, want]) => (status.levels[skill] ?? 0) >= want);
}

function median(values: number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/**
 * Rate policy: explore unmeasured tasks once, then run the task with the best
 * levels-per-tick. `xpPerTick / marginal_xp(next level)` is directly comparable across
 * skills, which is why breadth falls out of it for free (low levels are cheap).
 */
function scoreTask(task: Task, record: TaskRecord | undefined, status: StatusFile | null): number {
    if (targetMet(task, status)) return -1;
    const measured = median(record?.xpPerTick ?? []);
    if (measured <= 0) return Number.POSITIVE_INFINITY; // unmeasured: explore first
    const skills = Object.keys(task.target ?? {});
    if (skills.length === 0) return measured;
    const level = Math.min(...skills.map(s => status?.levels[s] ?? 1));
    return measured / marginalXp(level + 1);
}

function selectTask(plan: Plan, ledger: Ledger, status: StatusFile | null): Task | null {
    const runnable = plan.tasks.filter(
        t => !ledger.tasks[t.id]?.blocked && (t.preconditions ?? []).every(p => evalPrecondition(p, status))
    );
    const repairs = runnable.filter(t => t.priority === 'repair');
    if (repairs.length > 0) return repairs[0]!;

    const trains = runnable
        .filter(t => t.priority !== 'repair')
        .map(t => ({ task: t, score: scoreTask(t, ledger.tasks[t.id], status) }))
        .filter(x => x.score >= 0)
        .sort((a, b) => b.score - a.score);
    return trains[0]?.task ?? null;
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

async function main() {
    const { positional, flags } = parseArgs(process.argv.slice(2));
    const bot = positional[0] ?? 'bogocat';

    const ledgerPath = join(ROOT, 'bots', bot, 'progression.json');
    const ledger = loadJson<Ledger>(ledgerPath, emptyLedger(bot));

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

            const task = selectTask(plan, ledger, status);
            if (!task) {
                log('no runnable task - every target is met or every task is blocked');
                break;
            }

            log(`session ${i + 1}/${sessions}: ${task.id} (${task.program})`);
            if (dryRun) {
                log(`dry run: would run ${task.program} with ${JSON.stringify(task.env ?? {})}`);
                continue;
            }

            const { rc, statusPath: runStatus, output } = await runBatch(bot, task, profilePath);
            const run = runStatus ? loadJson<StatusFile | null>(runStatus, null) : null;
            const levelsBefore = status?.levels ?? {};
            const levelsAfter = run?.levels ?? {};
            const levelsGained = Object.entries(levelsAfter).reduce(
                (n, [skill, lvl]) => n + Math.max(0, lvl - (levelsBefore[skill] ?? lvl)),
                0
            );
            const xp = run ? Object.values(run.lastBatch.xpGained).reduce((a, b) => a + Math.max(0, b), 0) : 0;
            const ticks = run?.lastBatch.ticks ?? 0;
            const xpPerTick = ticks > 0 ? xp / ticks : 0;
            // Repair tasks are legitimately xp-free ("nothing to repair" is a valid
            // outcome), so the xp requirement applies to training tasks only.
            const effectProven = xp > 0 || task.priority === 'repair';
            const verdict: 'PASS' | 'FAIL' | 'ERROR' = !run
                ? 'ERROR'
                : run.lastBatch.verdict === 'PASS' && effectProven
                  ? 'PASS'
                  : 'FAIL';
            const error = run?.lastBatch ? (run.lastBatch as any).error ?? null : (output.trim().split('\n').at(-1) ?? null);

            const record: TaskRecord = ledger.tasks[task.id] ?? {
                attempts: 0,
                passes: 0,
                consecutiveFails: 0,
                xpPerTick: [],
                levelsGained: 0,
                blocked: false,
            };
            record.attempts++;
            if (verdict === 'PASS') {
                record.passes++;
                record.consecutiveFails = 0;
                record.xpPerTick = [...record.xpPerTick, xpPerTick].slice(-10);
                record.levelsGained += levelsGained;
            } else {
                record.consecutiveFails++;
                record.lastError = error;
                if (record.consecutiveFails >= 3) {
                    record.blocked = true;
                    log(`ESCALATE ${bot}: task "${task.id}" failed ${record.consecutiveFails}x - blocked. last error: ${error}`);
                    writeFileSync(
                        join(ROOT, 'bots', bot, 'NEEDS-OPERATOR.md'),
                        `# ${bot}: task "${task.id}" blocked\n\n` +
                            `Failed ${record.consecutiveFails} consecutive times.\n\n` +
                            `Last error: ${error}\n\n` +
                            `Program: ${task.program}\nLedger: bots/${bot}/progression.json\n`
                    );
                }
            }
            ledger.tasks[task.id] = record;
            ledger.sessions = [
                ...ledger.sessions,
                { at: new Date().toISOString(), task: task.id, program: task.program, verdict, ticks, xp, xpPerTick, levelsGained, error },
            ].slice(-50);
            ledger.totals.sessions++;
            if (verdict === 'PASS') ledger.totals.passes++;
            else ledger.totals.fails++;
            ledger.totals.ticks += ticks;
            ledger.totals.xp += xp;
            ledger.totals.levelsGained += levelsGained;
            ledger.updated = new Date().toISOString();
            writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');

            log(`  ${verdict} ${task.id}: ${xp} xp over ${ticks} ticks (${xpPerTick.toFixed(1)} xp/tick), +${levelsGained} levels`);
            if (verdict !== 'PASS') log(`  reason: ${error}`);
            ran++;
            if (record.blocked) break;
            if (i < sessions - 1) await Bun.sleep(gapS * 1000);
        }
    } finally {
        rmSync(lockPath, { force: true });
    }

    const totals = ledger.totals;
    log(`done: ${ran} session(s) this run, ${totals.sessions} total (${totals.passes} pass / ${totals.fails} fail), ${totals.levelsGained} levels, ${totals.xp} xp`);
    log(`ledger: bots/${bot}/progression.json`);
    if (totals.fails > 0 && totals.passes === 0) process.exitCode = 1;
}

await main();
