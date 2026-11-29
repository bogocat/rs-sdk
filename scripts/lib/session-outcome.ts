// Session outcomes: what a supervised session actually did (issue #1).
//
// The first supervisor asked one question — "did this session earn xp?" — and recorded one
// bit. That conflated three different things and made the ledger lie in both directions:
// `w17`'s chopburn session earned 34,125 xp and was filed as a bare FAIL (so its rate never
// reached the task's `xpPerTick`, and the rate policy could not see the best session in the
// hive), while `w19`'s combat session earned 265 xp in 640 ticks (0.41 xp/tick, i.e. it spent
// the session fighting for its life) and was filed as a PASS.
//
// So a session now produces three independent facts, each one from evidence the run itself
// wrote, and the verdict is derived from them rather than from a single boolean:
//
//   progressed  — the run moved something we can name (xp > 0, or a PASS on a task whose
//                 objective is explicitly non-xp, per invariant I3). Absence of xp is only
//                 "no progress" for tasks that are supposed to earn xp.
//   aborted     — why it stopped early, classified from the message the run itself recorded
//                 (see ABORT_TABLE). An unrecognised message is `error`, never guessed into
//                 a category it might not belong to.
//   degenerate  — it progressed, but below the task's rate floor: a session that costs ticks
//                 and earns 0.4 xp/tick is not a success just because the number is positive.
//
//   PASS     progressed, the batch ended cleanly, at or above the floor
//   ABORTED  progressed, but stopped early (hp/stall/…) or below the floor  ← the split
//   FAIL     no progress: the only outcome that counts toward the 3-strike block (I7)
//   ERROR    the batch produced no per-run status file at all
//
// Pure functions only: the supervisor owns the fs, this module owns the judgement, and
// `scripts/test/session-outcome.test.ts` exercises it against the real fixtures.

export type AbortReason = 'hp' | 'stall' | 'precondition' | 'timeout' | 'incomplete' | 'error';

export type SessionVerdict = 'PASS' | 'ABORTED' | 'FAIL' | 'ERROR';

/** The subset of a per-run status file (`runs/<bot>-<stamp>-status.json`) this module reads. */
export type StatusFile = {
    updated: string;
    /** When the state was observed (see sdk/observe.ts). Falls back to `updated`. */
    stateAt?: string;
    levels: Record<string, number>;
    xp: Record<string, number>;
    inventory: [string, number][];
    equipment?: [string, number][];
    /** Last published world position, [x, z]. Used to price travel between tasks. */
    pos?: [number, number] | null;
    /** Quest journal. Absent (not empty) when the client could not publish it. */
    quests?: Array<{ name: string; status: 'not_started' | 'in_progress' | 'complete' }>;
    questPoints?: number;
    lastBatch: {
        verdict: 'PASS' | 'FAIL';
        script: string | null;
        ticks: number;
        xpGained: Record<string, number>;
        error?: string | null;
        tracePath?: string | null;
    };
};

export type TaskPriority = 'repair' | 'quest' | 'train';

export type TaskLike = {
    id: string;
    program: string;
    priority?: TaskPriority;
    /** Journal name this task exists to complete (e.g. "Cook's Assistant"). */
    quest?: string;
    /** Below this the session is flagged degenerate. Falls back to the plan, then the default. */
    min_xp_per_tick?: number;
};

export type Outcome = {
    verdict: SessionVerdict;
    progressed: boolean;
    aborted: AbortReason | null;
    degenerate: boolean;
    xp: number;
    ticks: number;
    xpPerTick: number;
    /** The run's own message, kept verbatim: it is the only evidence for `aborted`. */
    error: string | null;
    floor: number;
};

export type TaskRecord = {
    attempts: number;
    passes: number;
    aborts: number;
    /** No-progress sessions only. This is the number I7's 3-strike block counts. */
    fails: number;
    /** Consecutive no-progress sessions. Reset by PASS *and* by ABORTED (progress is progress). */
    consecutiveFails: number;
    /**
     * Consecutive degenerate sessions (progressed, but below the task's rate floor). A flag,
     * not a block: whether a slow-but-working task should be retired is a policy question
     * (docs/ACCOUNT-PROGRESSION.md §3), so the supervisor warns and leaves the call to the
     * operator. Reset by anything that is not degenerate.
     */
    consecutiveDegenerate: number;
    /** One sample per session that spent ticks — not PASS only. */
    xpPerTick: number[];
    levelsGained: number;
    blocked: boolean;
    lastError?: string | null;
    last?: { verdict: SessionVerdict; aborted: AbortReason | null; degenerate: boolean } | null;
};

export type LedgerSession = {
    at: string;
    task: string;
    program: string;
    verdict: SessionVerdict;
    progressed: boolean;
    aborted: AbortReason | null;
    degenerate: boolean;
    ticks: number;
    xp: number;
    xpPerTick: number;
    levelsGained: number;
    error?: string | null;
};

export type Totals = {
    sessions: number;
    passes: number;
    aborts: number;
    fails: number;
    ticks: number;
    xp: number;
    levelsGained: number;
};

export type Ledger = {
    bot: string;
    updated: string;
    sessions: LedgerSession[];
    tasks: Record<string, TaskRecord>;
    totals: Totals;
};

export const LEDGER_SESSION_LIMIT = 50;

// ---------------------------------------------------------------------------
// Rate floor.
//
// Measured rates in the 2026-11-28 ledgers (28 sessions), as xp/tick:
//   chopburn 37.3 / 46.9 / 54.7 / 80.5 / 88.6   woodcut 14.5 / 42.9 / 43.2 / 48.1 / 50.7
//   combat    6.2 /  8.1 / 14.1                 food     5.1
// and the one outlier: combat 0.41 (265 xp in 640 ticks — the session was a fight for its
// life, not training). A floor of 1.0 sits 5x below the slowest legitimate session measured
// yet still catches that one, which is the whole point: the number must be positive *and*
// worth the ticks. Override per task (`min_xp_per_tick`), per plan
// (`default_min_xp_per_tick`), or globally (`SUPERVISE_MIN_XP_PER_TICK`).
// ---------------------------------------------------------------------------
export const DEFAULT_MIN_XP_PER_TICK = 1.0;

export function resolveRateFloor(task: TaskLike, plan?: { default_min_xp_per_tick?: number }): number {
    // `Number('')` is 0, so an empty or unset env var must be treated as absent rather than as
    // a floor of zero (which would silently switch the degenerate arm off).
    const raw = process.env.SUPERVISE_MIN_XP_PER_TICK;
    const env = raw === undefined || raw.trim() === '' ? undefined : Number(raw);
    const candidates = [task.min_xp_per_tick, plan?.default_min_xp_per_tick, Number.isFinite(env) ? env : undefined];
    for (const c of candidates) if (typeof c === 'number' && Number.isFinite(c)) return c;
    return DEFAULT_MIN_XP_PER_TICK;
}

// ---------------------------------------------------------------------------
// Abort classification.
//
// Every arm below is a message our own programs actually write; the counts are from the 200
// per-run status files recorded on 2026-11-28 (39 distinct messages, all of them classified
// by these four patterns or left as `error`). Arms are ordered: `stall` is checked before
// `precondition` because "no xp observed" starts with "no " but names an absence of *effect*,
// not an absence of *input*.
//
//   hp           12 files  "hp 2/10 and no way to recover (food 0, hostiles 9)"
//                          "hp 3/10 below 70% after retreating to (3193,3226): Arrived"
//                          "died during probe" / "died (lifeId 5 -> 0)"
//   stall         8 files  "stalled: no woodcutting xp in 300 ticks" / "no xp observed"
//   precondition ~12 files "no small fishing net (buy one at the general store)" / "no egg on
//                          the ground at the chicken farm" / "no reachable tree after walking"
//                          / "goTo (3160,3300) L0: bot is on L2; climb first" (an input the
//                          run needed — the right floor — was not where it stood)
//   timeout       —        batch.sh's `timeout` killed the script (rc 124 → no status file)
//   error        ~7 files  everything else, including quest-step failures
//                          ("hopper did not mill: …", "quest not complete (stage 3)") and
//                          crashes ("TypeError: …"). Not forced into a category.
//
// `hp` is first on purpose: a message that mentions HP is a session that stopped on health,
// whatever else it also names ("no reachable tree … (hp 3/10)" is still an HP abort).
// ---------------------------------------------------------------------------
const ABORT_TABLE: Array<{ reason: AbortReason; test: RegExp }> = [
    { reason: 'hp', test: /\bhp \d+\/\d+\b|\bdied\b|\bdeath\b/i },
    { reason: 'stall', test: /\bstalled\b|no (?:[a-z]+ )?xp (?:observed|gained|delta)|no xp delta/i },
    { reason: 'precondition', test: /^(\w+: )?no \b|\bcannot reach\b|\bcan't reach\b|\bnot found\b|\bdid not change floor\b|\bclimb first\b|\bnothing (?:to|found)\b/i },
];

export function classifyAbort(error: string | null | undefined, batchRc?: number): AbortReason | null {
    if (batchRc === 124) return 'timeout'; // `timeout` in batch.sh: the script never logged out
    if (!error) return null;
    for (const arm of ABORT_TABLE) if (arm.test.test(error)) return arm.reason;
    return 'error';
}

/**
 * Quest journal lookup. `null` means the run could not see the journal (an older client, or a
 * state that never arrived) - which is not the same fact as "this quest is not complete", and
 * must not be read as one.
 */
export type QuestLookup =
    /** The journal says it is complete. */
    | 'complete'
    /** The journal lists it and it is not complete. */
    | 'incomplete'
    /** The journal is present but does not list this name: a plan typo, not a state. */
    | 'unlisted'
    /** No journal in this run at all: the question cannot be answered. */
    | 'unavailable';

export function lookupQuest(quests: StatusFile['quests'] | undefined, name: string): QuestLookup {
    // An empty journal is indistinguishable from absent telemetry, and a real journal always
    // lists every quest, so treat it as "could not answer" rather than "nothing is done".
    if (!quests || quests.length === 0) return 'unavailable';
    const norm = (v: string) => v.trim().toLowerCase();
    const want = norm(name);
    const exact = quests.find(q => norm(q.name) === want);
    const pick = exact ?? (() => {
        // Fall back to a literal substring match (plans say "Restless Ghost", the journal says
        // "The Restless Ghost"), and take the shortest match so "X" never beats "X II".
        const hits = quests.filter(q => norm(q.name).includes(want)).sort((a, b) => a.name.length - b.name.length);
        return hits[0];
    })();
    if (!pick) return 'unlisted';
    return pick.status === 'complete' ? 'complete' : 'incomplete';
}

/** Convenience for effects: `true` completed, `false` refuted, `null` unanswerable. */
export function questCompleteIn(quests: StatusFile['quests'] | undefined, name: string): boolean | null {
    const found = lookupQuest(quests, name);
    if (found === 'complete') return true;
    if (found === 'unavailable') return null;
    return false;
}

// ---------------------------------------------------------------------------
// One session → one outcome.
// ---------------------------------------------------------------------------
export function computeOutcome(opts: {
    task: TaskLike;
    /** null = the batch wrote no per-run status file */
    status: StatusFile | null;
    /** batch.sh exit code: 0 only when the script exited 0 AND the session ended logged-out */
    batchRc: number;
    plan?: { default_min_xp_per_tick?: number };
    /** last lines of batch output, used only as the timeout/error evidence when there is no status */
    outputTail?: string;
}): Outcome {
    const { task, status, batchRc } = opts;
    const floor = resolveRateFloor(task, opts.plan);
    if (!status) {
        const error = (opts.outputTail ?? '').trim().split('\n').filter(Boolean).at(-1) ?? null;
        return {
            verdict: 'ERROR',
            progressed: false,
            aborted: classifyAbort(error, batchRc),
            degenerate: false,
            xp: 0,
            ticks: 0,
            xpPerTick: 0,
            error,
            floor,
        };
    }

    const xp = Object.values(status.lastBatch.xpGained ?? {}).reduce((a, b) => a + Math.max(0, b), 0);
    const ticks = status.lastBatch.ticks ?? 0;
    const xpPerTick = ticks > 0 ? xp / ticks : 0;
    const batchPassed = status.lastBatch.verdict === 'PASS' && batchRc === 0;
    // A quest's effect is the journal, not the xp: the reward can land in a skill that was
    // already trained, and a stage-completing session can earn nothing at all.
    const questFound = task.quest ? lookupQuest(status.quests, task.quest) : null;
    // 'unavailable' is a string, not null: it must map to "could not answer", not to "no".
    const questDone = questFound === null || questFound === 'unavailable' ? null : questFound === 'complete';
    // I3: xp is the effect for a training task; a repair task's objective is explicitly
    // non-xp (buy the axe, cook the shrimp), so its evidence is the batch's own verdict.
    const progressed = xp > 0 || questDone === true || (task.priority === 'repair' && batchPassed);
    // Unknown rate (no ticks) is not evidence of a bad rate. One-off objectives (repair, quest)
    // are legitimately slow - a quest is paid for once, so a low rate is not degeneracy.
    const degenerate =
        progressed && ticks > 0 && task.priority !== 'repair' && task.priority !== 'quest' && xpPerTick < floor;
    const error = status.lastBatch.error ?? null;

    let verdict: SessionVerdict;
    if (task.quest && questDone === false) {
        // The journal is the authority and it says the quest is not done, whatever the xp says.
        verdict = progressed ? 'ABORTED' : 'FAIL';
    } else if (!progressed) verdict = 'FAIL';
    else if (batchPassed && !degenerate) verdict = 'PASS';
    else verdict = 'ABORTED';

    // A clean exit whose journal still says the quest is not done is an abort with a name: it
    // is not a reasonless ABORTED, and the ledger must say why.
    const questIncomplete = questFound === 'incomplete' || questFound === 'unlisted';
    const aborted = batchPassed
        ? questIncomplete
            ? ('incomplete' as AbortReason)
            : null
        : (classifyAbort(error, batchRc) ?? (questIncomplete ? ('incomplete' as AbortReason) : null));
    return {
        verdict,
        progressed,
        aborted,
        degenerate,
        xp,
        ticks,
        xpPerTick,
        error,
        floor,
    };
}

// ---------------------------------------------------------------------------
// Ledger (de)serialisation. Legacy ledgers are read, not rewritten in place: `normalizeLedger`
// fills the fields a pre-#1 ledger never had so the arithmetic is defined, and `rebuildLedger`
// is the explicit one-off that re-derives every session from its own status file.
// ---------------------------------------------------------------------------
export function emptyLedger(bot: string): Ledger {
    return {
        bot,
        updated: new Date().toISOString(),
        sessions: [],
        tasks: {},
        totals: { sessions: 0, passes: 0, aborts: 0, fails: 0, ticks: 0, xp: 0, levelsGained: 0 },
    };
}

export function normalizeLedger(ledger: Ledger): Ledger {
    const totals = ledger.totals as Partial<Totals>;
    ledger.totals = {
        sessions: totals.sessions ?? 0,
        passes: totals.passes ?? 0,
        aborts: totals.aborts ?? 0,
        fails: totals.fails ?? 0,
        ticks: totals.ticks ?? 0,
        xp: totals.xp ?? 0,
        levelsGained: totals.levelsGained ?? 0,
    };
    for (const [id, raw] of Object.entries(ledger.tasks)) {
        const rec = raw as Partial<TaskRecord>;
        ledger.tasks[id] = {
            attempts: rec.attempts ?? 0,
            passes: rec.passes ?? 0,
            aborts: rec.aborts ?? 0,
            // A pre-#1 record never counted no-progress sessions separately: its
            // `consecutiveFails` is the only trace of them, and inventing a `fails` number
            // from it would overstate it, so it starts at 0 and `--rebuild` restores the truth.
            fails: rec.fails ?? 0,
            consecutiveFails: rec.consecutiveFails ?? 0,
            consecutiveDegenerate: rec.consecutiveDegenerate ?? 0,
            xpPerTick: Array.isArray(rec.xpPerTick) ? rec.xpPerTick : [],
            levelsGained: rec.levelsGained ?? 0,
            blocked: rec.blocked ?? false,
            lastError: rec.lastError ?? null,
            last: rec.last ?? null,
        };
    }
    ledger.sessions = ledger.sessions.map(raw => {
        const s = raw as Partial<LedgerSession>;
        const verdict = (s.verdict ?? 'FAIL') as SessionVerdict;
        return {
            at: s.at ?? '',
            task: s.task ?? '',
            program: s.program ?? '',
            verdict,
            progressed: s.progressed ?? verdict === 'PASS',
            // A pre-#1 FAIL recorded no reason at all; 'error' says "unclassified", which is
            // the only honest reading of a field that was never written.
            aborted: s.aborted ?? (verdict === 'PASS' ? null : 'error'),
            degenerate: s.degenerate ?? false,
            ticks: s.ticks ?? 0,
            xp: s.xp ?? 0,
            xpPerTick: s.xpPerTick ?? 0,
            levelsGained: s.levelsGained ?? 0,
            error: s.error ?? null,
        };
    });
    return ledger;
}

export function median(values: number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/**
 * Levels a session earned, from its own two observations rather than from a comparison with
 * whatever status file happened to be on disk.
 *
 * The status file on disk is the worst available basis: it is only written by recorded runs,
 * so any unrecorded session makes it stale and the next comparison attributes those levels to
 * a session that never earned them (observed 2026-11-28: a 0-tick `food` failure "gained" 2
 * levels an unrecorded run had earned hours earlier). The trace's first record carries the
 * digest taken before the session's first action, which cannot be stale.
 */
export type LevelsBasis = 'trace' | 'status' | 'none';

export function levelsGained(startLevels: Record<string, number> | null, endLevels: Record<string, number> | null): number {
    if (!startLevels || !endLevels) return 0;
    let gained = 0;
    for (const [skill, end] of Object.entries(endLevels)) {
        // A skill absent from the start digest has no xp yet, i.e. level 1 - but only assume
        // that when the start digest exists at all (checked above).
        gained += Math.max(0, end - (startLevels[skill] ?? 1));
    }
    return gained;
}

function newTaskRecord(): TaskRecord {
    return {
        attempts: 0,
        passes: 0,
        aborts: 0,
        fails: 0,
        consecutiveFails: 0,
        consecutiveDegenerate: 0,
        xpPerTick: [],
        levelsGained: 0,
        blocked: false,
        lastError: null,
        last: null,
    };
}

/** Record one session. Returns the updated record (the ledger is mutated in place). */
export function applyOutcome(ledger: Ledger, task: TaskLike, outcome: Outcome, levelsGained: number, at = new Date().toISOString()): TaskRecord {
    const rec: TaskRecord = { ...newTaskRecord(), ...(ledger.tasks[task.id] ?? {}) };
    rec.attempts++;
    // The rate sample is the input to the policy, so it must include every session that
    // spent ticks: a session that earned 0 xp at a real cost is a real measurement.
    if (outcome.ticks > 0) rec.xpPerTick = [...rec.xpPerTick, outcome.xpPerTick].slice(-10);

    if (outcome.verdict === 'PASS') {
        rec.passes++;
        rec.consecutiveFails = 0;
        rec.levelsGained += levelsGained;
    } else if (outcome.verdict === 'ABORTED') {
        rec.aborts++;
        // Progress is progress: an ABORTED session resets the 3-strike counter, because the
        // task demonstrably works and blocking it would throw away the productive arm.
        rec.consecutiveFails = 0;
        rec.levelsGained += levelsGained;
    } else {
        rec.fails++;
        rec.consecutiveFails++;
        rec.lastError = outcome.error;
    }
    rec.consecutiveDegenerate = outcome.degenerate ? rec.consecutiveDegenerate + 1 : 0;
    rec.last = { verdict: outcome.verdict, aborted: outcome.aborted, degenerate: outcome.degenerate };
    ledger.tasks[task.id] = rec;

    ledger.sessions = [
        ...ledger.sessions,
        {
            at,
            task: task.id,
            program: task.program,
            verdict: outcome.verdict,
            progressed: outcome.progressed,
            aborted: outcome.aborted,
            degenerate: outcome.degenerate,
            ticks: outcome.ticks,
            xp: outcome.xp,
            xpPerTick: outcome.xpPerTick,
            levelsGained,
            error: outcome.error,
        },
    ].slice(-LEDGER_SESSION_LIMIT);

    ledger.totals.sessions++;
    if (outcome.verdict === 'PASS') ledger.totals.passes++;
    else if (outcome.verdict === 'ABORTED') ledger.totals.aborts++;
    else ledger.totals.fails++;
    ledger.totals.ticks += outcome.ticks;
    ledger.totals.xp += outcome.xp;
    ledger.totals.levelsGained += levelsGained;
    ledger.updated = at;
    return rec;
}

/**
 * True when this outcome is the Nth consecutive no-progress session for the task. Only
 * FAIL counts: 3 HP-aborts with 30k xp each are a food problem to fix, not a broken task.
 */
export function shouldBlock(rec: TaskRecord, threshold = 3): boolean {
    return !rec.blocked && rec.consecutiveFails >= threshold;
}

// ---------------------------------------------------------------------------
// One-off rebuild: re-derive every recorded session from the per-run status file it came
// from. The task ids live only in the ledger (`at` + `program`), so sessions are matched to
// runs by bot + script + `status.updated <= session.at`, latest first. Returns what changed
// so the operator sees the correction instead of trusting it.
// ---------------------------------------------------------------------------
/** Synthetic tasks the supervisor can run that never appear in a plan. */
export const SYNTHETIC_TASKS: TaskLike[] = [{ id: 'probe', program: 'probe.ts', priority: 'repair' }];

export type RunStatus = {
    path: string;
    updated: string;
    status: StatusFile;
    /** Levels at session start, from the run's trace digest. Absent = no trace recorded. */
    startLevels?: Record<string, number> | null;
};

/**
 * How long after a run ends its session is recorded. The supervisor writes the ledger entry
 * immediately, so the gap is seconds; the window exists so a session whose own run file is
 * gone cannot be re-derived from an unrelated older run of the same program (runs/ holds many
 * runs that belong to no ledger entry).
 */
export const MAX_RUN_MATCH_LAG_MS = 180_000;

export function matchSessionsToRuns(
    sessions: Array<{ at: string; program: string }>,
    runs: RunStatus[]
): Array<RunStatus | null> {
    const used = new Set<string>();
    return sessions.map(s => {
        const atMs = Date.parse(s.at);
        let best: RunStatus | null = null;
        let bestMs = -Infinity;
        for (const run of runs) {
            if (used.has(run.path)) continue;
            if ((run.status.lastBatch?.script ?? '') !== s.program) continue;
            const ms = Date.parse(run.updated);
            if (!Number.isFinite(ms) || !Number.isFinite(atMs) || ms > atMs) continue;
            if (atMs - ms > MAX_RUN_MATCH_LAG_MS) continue;
            if (ms > bestMs) {
                best = run;
                bestMs = ms;
            }
        }
        if (best) used.add(best.path);
        return best;
    });
}

export type RebuildChange = {
    at: string;
    task: string;
    before: { verdict: SessionVerdict; xp: number; ticks: number; progressed?: boolean; aborted?: AbortReason | null };
    after: { verdict: SessionVerdict; xp: number; ticks: number; progressed: boolean; aborted: AbortReason | null; degenerate: boolean; xpPerTick: number };
};

export type RebuildResult = {
    ledger: Ledger;
    changes: RebuildChange[];
    unmatched: Array<{ at: string; task: string; program: string }>;
};

/**
 * Re-derive sessions, task records and totals from the run status files. The task's
 * `blocked` flag is operator state (cleared with `--unblock`), so it is preserved as-is;
 * everything else is recomputed in chronological order.
 */
export function rebuildLedger(opts: {
    ledger: Ledger;
    tasks: TaskLike[];
    runs: RunStatus[];
    plan?: { default_min_xp_per_tick?: number };
}): RebuildResult {
    // Synthetic tasks (the probe) never appear in plan.json but must keep their kind, or a
    // rebuild re-derives a PASSing probe as a no-progress FAIL and inflates the fail count.
    const byId = new Map([...SYNTHETIC_TASKS, ...opts.tasks].map(t => [t.id, t]));
    const matched = matchSessionsToRuns(opts.ledger.sessions, opts.runs);
    const changes: RebuildChange[] = [];
    const unmatched: RebuildResult['unmatched'] = [];

    const rebuilt: Ledger = { ...emptyLedger(opts.ledger.bot), updated: opts.ledger.updated };
    // A task with any session we cannot re-derive keeps its record untouched: recomputing it
    // from the subset of sessions that did match would quietly discard the rest.
    const untouched = new Set<string>();
    opts.ledger.sessions.forEach((s, i) => {
        if (!matched[i]) untouched.add(s.task);
    });
    for (const [id, rec] of Object.entries(opts.ledger.tasks)) {
        // `blocked` is operator state (cleared with `--unblock`); every derived counter is
        // recomputed from the sessions, which is what makes a second pass a no-op.
        rebuilt.tasks[id] = untouched.has(id) ? { ...rec, xpPerTick: [...rec.xpPerTick] } : { ...newTaskRecord(), blocked: rec.blocked };
    }

    const ordered = opts.ledger.sessions
        .map((s, i) => ({ s, run: matched[i] ?? null }))
        .sort((a, b) => Date.parse(a.s.at) - Date.parse(b.s.at));

    for (const { s, run } of ordered) {
        const task = byId.get(s.task) ?? { id: s.task, program: s.program, priority: 'train' as TaskPriority };
        if (!run) {
            unmatched.push({ at: s.at, task: s.task, program: s.program });
            // Keep the session and its record as recorded: re-deriving a session whose run file
            // is gone would be inventing evidence. It is still counted in the totals, or the
            // ledger would disagree with itself (totals.sessions < sessions.length, xp/ticks
            // understated) and every reader of totals - status.ts, cost.ts, the playtime budget -
            // would report the wrong number.
            rebuilt.sessions.push(s);
            rebuilt.totals.sessions++;
            if (s.verdict === 'PASS') rebuilt.totals.passes++;
            else if (s.verdict === 'ABORTED') rebuilt.totals.aborts++;
            else rebuilt.totals.fails++;
            rebuilt.totals.ticks += s.ticks;
            rebuilt.totals.xp += s.xp;
            rebuilt.totals.levelsGained += s.levelsGained;
            continue;
        }
        const outcome = computeOutcome({ task, status: run.status, batchRc: run.status.lastBatch.verdict === 'PASS' ? 0 : 1, plan: opts.plan });
        // Prefer the trace's own pre-session levels; fall back to the number already recorded
        // (a status-file comparison, which a stale status can inflate) - but only for a run
        // that spent ticks, since a session that did no work proved no work.
        const levels = run.startLevels
            ? levelsGained(run.startLevels, run.status.levels)
            : run.status.lastBatch.ticks > 0
              ? s.levelsGained
              : 0;
        if (!untouched.has(s.task)) {
            const rec: TaskRecord = { ...newTaskRecord(), ...(rebuilt.tasks[task.id] ?? {}) };
            rec.attempts++;
            if (outcome.ticks > 0) rec.xpPerTick = [...rec.xpPerTick, outcome.xpPerTick].slice(-10);
            if (outcome.verdict === 'PASS') {
                rec.passes++;
                rec.consecutiveFails = 0;
                rec.levelsGained += levels;
            } else if (outcome.verdict === 'ABORTED') {
                rec.aborts++;
                rec.consecutiveFails = 0;
                rec.levelsGained += levels;
            } else {
                rec.fails++;
                rec.consecutiveFails++;
                rec.lastError = outcome.error;
            }
            rec.consecutiveDegenerate = outcome.degenerate ? rec.consecutiveDegenerate + 1 : 0;
            rec.last = { verdict: outcome.verdict, aborted: outcome.aborted, degenerate: outcome.degenerate };
            rebuilt.tasks[task.id] = rec;
        }

        const after: LedgerSession = {
            at: s.at,
            task: s.task,
            program: s.program,
            verdict: outcome.verdict,
            progressed: outcome.progressed,
            aborted: outcome.aborted,
            degenerate: outcome.degenerate,
            ticks: outcome.ticks,
            xp: outcome.xp,
            xpPerTick: outcome.xpPerTick,
            levelsGained: levels,
            error: outcome.error,
        };
        rebuilt.sessions.push(after);
        rebuilt.totals.sessions++;
        if (outcome.verdict === 'PASS') rebuilt.totals.passes++;
        else if (outcome.verdict === 'ABORTED') rebuilt.totals.aborts++;
        else rebuilt.totals.fails++;
        rebuilt.totals.ticks += outcome.ticks;
        rebuilt.totals.xp += outcome.xp;
        rebuilt.totals.levelsGained += levels;

        if (s.verdict !== outcome.verdict || s.xp !== outcome.xp || s.ticks !== outcome.ticks || s.levelsGained !== levels || !('progressed' in s)) {
            changes.push({
                at: s.at,
                task: s.task,
                before: { verdict: s.verdict, xp: s.xp, ticks: s.ticks, progressed: s.progressed, aborted: s.aborted },
                after,
            });
        }
    }
    rebuilt.sessions = rebuilt.sessions.slice(-LEDGER_SESSION_LIMIT);
    return { ledger: rebuilt, changes, unmatched };
}
