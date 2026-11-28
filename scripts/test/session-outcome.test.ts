// Session outcome classification (issue #1).
//
// These are the guarantees the supervisor now leans on, so each test names the fact it
// proves. The message fixtures are copied verbatim from the 200 per-run status files
// recorded on 2026-11-28 (runs/*-status.json), not invented.

import { describe, expect, test } from 'bun:test';

import {
    applyOutcome,
    classifyAbort,
    computeOutcome,
    emptyLedger,
    levelsGained,
    lookupQuest,
    questCompleteIn,
    matchSessionsToRuns,
    normalizeLedger,
    rebuildLedger,
    resolveRateFloor,
    shouldBlock,
    DEFAULT_MIN_XP_PER_TICK,
    type Ledger,
    type StatusFile,
    type TaskLike,
} from '../lib/session-outcome';

function status(over: {
    verdict?: 'PASS' | 'FAIL';
    script?: string | null;
    ticks?: number;
    xpGained?: Record<string, number>;
    error?: string | null;
    updated?: string;
}): StatusFile {
    return {
        updated: over.updated ?? '2026-11-28T03:44:00.000Z',
        levels: {},
        xp: {},
        inventory: [],
        lastBatch: {
            verdict: over.verdict ?? 'FAIL',
            script: 'script' in over ? (over.script ?? null) : 'chopburn.ts',
            ticks: over.ticks ?? 0,
            xpGained: over.xpGained ?? {},
            error: over.error ?? null,
        },
    };
}

function withLevels(s: StatusFile, levels: Record<string, number>): StatusFile {
    return { ...s, levels };
}

const TRAIN: TaskLike = { id: 'chopburn', program: 'chopburn.ts', priority: 'train' };
const REPAIR: TaskLike = { id: 'repair', program: 'repair.ts', priority: 'repair' };

describe('classifyAbort', () => {
    // Every string below is a real run's own message.
    const cases: Array<[string, 'hp' | 'stall' | 'precondition' | 'error']> = [
        ['Error: hp 2/10 and no way to recover (food 0, hostiles 9)', 'hp'],
        ['Error: hp 3/10 below 70% after retreating to (3193,3226): Arrived', 'hp'],
        ['Error: hp 7/11 below 70% after eating/fighting', 'hp'],
        ['Error: died during probe', 'hp'],
        ['Error: stalled: no woodcutting xp in 300 ticks', 'stall'],
        ['Error: no xp observed', 'stall'],
        ['Error: no woodcutting xp observed (126250 -> 126250)', 'stall'],
        ['Error: no small fishing net (buy one at the general store)', 'precondition'],
        ['Error: no ghostspeak amulet after talking to Father Urhney', 'precondition'],
        ['Error: no egg on the ground at the chicken farm', 'precondition'],
        ['Error: no reachable tree after walking', 'precondition'],
        ['Error: goTo (3160,3300) L0: bot is on L2; climb first', 'precondition'],
        ['Error: hopper did not mill: You put the grain in the hopper.', 'error'],
        ['Error: quest not complete (stage 3); prayer +0', 'error'],
        ["TypeError: undefined is not an object (evaluating 'food.name')", 'error'],
    ];
    for (const [message, expected] of cases) {
        test(`${expected}: ${message.slice(0, 60)}`, () => {
            expect(classifyAbort(message)).toBe(expected);
        });
    }

    test('no message, no reason: a clean session did not abort', () => {
        expect(classifyAbort(null)).toBeNull();
        expect(classifyAbort('')).toBeNull();
    });

    test('batch rc 124 is the timeout arm (batch.sh kills a wedged script: no status file)', () => {
        expect(classifyAbort(null, 124)).toBe('timeout');
    });
});

describe('computeOutcome', () => {
    // The acceptance case from the issue: w17's chopburn session, verbatim.
    test('w17 chopburn: FAIL batch, 34,125 xp in 385 ticks -> progressed + aborted on hp', () => {
        const outcome = computeOutcome({
            task: TRAIN,
            batchRc: 1,
            status: status({
                verdict: 'FAIL',
                ticks: 385,
                xpGained: { Woodcutting: 26250, Firemaking: 7875 },
                error: 'Error: hp 2/10 and no way to recover (food 0, hostiles 9)',
            }),
        });
        expect(outcome.verdict).toBe('ABORTED');
        expect(outcome.progressed).toBe(true);
        expect(outcome.aborted).toBe('hp');
        expect(outcome.xp).toBe(34125);
        expect(outcome.ticks).toBe(385);
        expect(outcome.xpPerTick).toBeCloseTo(88.636, 2);
        expect(outcome.degenerate).toBe(false);
    });

    // The other acceptance case: a PASS that does not deserve the name.
    test('w19 combat: PASS batch, 265 xp in 640 ticks -> ABORTED as degenerate', () => {
        const outcome = computeOutcome({
            task: { id: 'combat', program: 'combat.ts', priority: 'train' },
            batchRc: 0,
            status: status({ verdict: 'PASS', script: 'combat.ts', ticks: 640, xpGained: { Attack: 265 } }),
        });
        expect(outcome.verdict).toBe('ABORTED');
        expect(outcome.progressed).toBe(true);
        expect(outcome.degenerate).toBe(true);
        expect(outcome.aborted).toBeNull(); // it finished cleanly; it was just worthless
    });

    test('a stalled session made no progress: FAIL, not ABORTED', () => {
        const outcome = computeOutcome({
            task: TRAIN,
            batchRc: 1,
            status: status({ ticks: 300, xpGained: {}, error: 'Error: stalled: no woodcutting xp in 300 ticks' }),
        });
        expect(outcome.verdict).toBe('FAIL');
        expect(outcome.progressed).toBe(false);
        expect(outcome.aborted).toBe('stall');
    });

    test('a repair task proves a non-xp objective with its batch verdict (I3)', () => {
        const outcome = computeOutcome({ task: REPAIR, batchRc: 0, status: status({ verdict: 'PASS', script: 'repair.ts', ticks: 111 }) });
        expect(outcome.verdict).toBe('PASS');
        expect(outcome.progressed).toBe(true);
        expect(outcome.degenerate).toBe(false); // 0 xp/tick is the point of a repair task
    });

    test('a failed repair task is a FAIL: no effect was proven', () => {
        const outcome = computeOutcome({
            task: REPAIR,
            batchRc: 1,
            status: status({ script: 'repair.ts', ticks: 60, error: 'Error: no small fishing net (buy one at the general store)' }),
        });
        expect(outcome.verdict).toBe('FAIL');
        expect(outcome.aborted).toBe('precondition');
    });

    test('no per-run status file at all -> ERROR, with the batch output as the reason', () => {
        const outcome = computeOutcome({ task: TRAIN, batchRc: 124, status: null, outputTail: 'line one\n[batch] script rc=124' });
        expect(outcome.verdict).toBe('ERROR');
        expect(outcome.aborted).toBe('timeout');
        expect(outcome.xp).toBe(0);
    });

    test('a positive rate above the floor is a PASS', () => {
        const outcome = computeOutcome({
            task: TRAIN,
            batchRc: 0,
            status: status({ verdict: 'PASS', ticks: 488, xpGained: { Woodcutting: 30875 } }),
        });
        expect(outcome.verdict).toBe('PASS');
        expect(outcome.degenerate).toBe(false);
    });
});

describe('rate floor', () => {
    test('defaults to 1.0 xp/tick (5x below the slowest legitimate session measured)', () => {
        expect(resolveRateFloor(TRAIN)).toBe(DEFAULT_MIN_XP_PER_TICK);
        expect(DEFAULT_MIN_XP_PER_TICK).toBe(1);
    });

    test('task beats plan beats env', () => {
        const prev = process.env.SUPERVISE_MIN_XP_PER_TICK;
        try {
            process.env.SUPERVISE_MIN_XP_PER_TICK = '3';
            expect(resolveRateFloor(TRAIN, { default_min_xp_per_tick: 2 })).toBe(2);
            expect(resolveRateFloor({ ...TRAIN, min_xp_per_tick: 0.5 }, { default_min_xp_per_tick: 2 })).toBe(0.5);
            expect(resolveRateFloor(TRAIN)).toBe(3);
        } finally {
            if (prev === undefined) delete process.env.SUPERVISE_MIN_XP_PER_TICK;
            else process.env.SUPERVISE_MIN_XP_PER_TICK = prev;
        }
    });
});

describe('ledger accounting', () => {
    const hpAbort = () =>
        computeOutcome({
            task: TRAIN,
            batchRc: 1,
            status: status({ ticks: 385, xpGained: { Woodcutting: 34125 }, error: 'Error: hp 2/10 and no way to recover (food 0, hostiles 9)' }),
        });
    const stall = () =>
        computeOutcome({
            task: TRAIN,
            batchRc: 1,
            status: status({ ticks: 300, xpGained: {}, error: 'Error: stalled: no woodcutting xp in 300 ticks' }),
        });

    test('xp/tick is recorded for an ABORTED session, not only for PASS', () => {
        const ledger = emptyLedger('t');
        applyOutcome(ledger, TRAIN, hpAbort(), 19);
        expect(ledger.tasks.chopburn!.xpPerTick).toEqual([34125 / 385]);
        expect(ledger.tasks.chopburn!.levelsGained).toBe(19);
        expect(ledger.tasks.chopburn!.aborts).toBe(1);
        expect(ledger.sessions[0]!.progressed).toBe(true);
        expect(ledger.sessions[0]!.aborted).toBe('hp');
    });

    test('a no-progress session is still a rate sample: it cost the ticks', () => {
        const ledger = emptyLedger('t');
        applyOutcome(ledger, TRAIN, stall(), 0);
        expect(ledger.tasks.chopburn!.xpPerTick).toEqual([0]);
    });

    // The I7 acceptance case: a deliberately stalled task must still block.
    test('3 consecutive no-progress sessions block the task', () => {
        const ledger = emptyLedger('t');
        let rec = applyOutcome(ledger, TRAIN, stall(), 0);
        expect(shouldBlock(rec)).toBe(false);
        applyOutcome(ledger, TRAIN, stall(), 0);
        rec = applyOutcome(ledger, TRAIN, stall(), 0);
        expect(shouldBlock(rec)).toBe(true);
        expect(rec.consecutiveFails).toBe(3);
        expect(ledger.totals.fails).toBe(3);
        expect(ledger.totals.aborts).toBe(0);
    });

    test('3 productive HP aborts do NOT block: the task works, the account is starving', () => {
        const ledger = emptyLedger('t');
        let rec = applyOutcome(ledger, TRAIN, hpAbort(), 5);
        for (let i = 0; i < 2; i++) rec = applyOutcome(ledger, TRAIN, hpAbort(), 5);
        expect(rec.consecutiveFails).toBe(0);
        expect(shouldBlock(rec)).toBe(false);
        expect(rec.aborts).toBe(3);
        expect(rec.xpPerTick).toHaveLength(3);
        expect(ledger.totals.aborts).toBe(3);
    });

    test('degenerate sessions are counted as a streak but do not block', () => {
        const degenerate = () =>
            computeOutcome({
                task: TRAIN,
                batchRc: 0,
                status: status({ verdict: 'PASS', ticks: 640, xpGained: { Attack: 265 } }),
            });
        const ledger = emptyLedger('t');
        let rec = applyOutcome(ledger, TRAIN, degenerate(), 0);
        applyOutcome(ledger, TRAIN, degenerate(), 0);
        rec = applyOutcome(ledger, TRAIN, degenerate(), 0);
        expect(rec.consecutiveDegenerate).toBe(3);
        expect(rec.consecutiveFails).toBe(0);
        expect(shouldBlock(rec)).toBe(false); // a flag, not a block
        // ... and anything that is not degenerate resets the streak.
        rec = applyOutcome(ledger, TRAIN, hpAbort(), 2);
        expect(rec.consecutiveDegenerate).toBe(0);
    });

    test('a productive abort between stalls resets the no-progress streak', () => {
        const ledger = emptyLedger('t');
        applyOutcome(ledger, TRAIN, stall(), 0);
        applyOutcome(ledger, TRAIN, stall(), 0);
        applyOutcome(ledger, TRAIN, hpAbort(), 3);
        const rec = applyOutcome(ledger, TRAIN, stall(), 0);
        expect(rec.consecutiveFails).toBe(1);
        expect(shouldBlock(rec)).toBe(false);
    });

    test('legacy ledgers normalise: PASS keeps PASS, an unreasoned FAIL reads as unclassified', () => {
        const legacy = {
            bot: 't',
            updated: '2026-11-28T03:00:00.000Z',
            sessions: [
                { at: '2026-11-28T02:00:00.000Z', task: 'woodcut', program: 'woodcut.ts', verdict: 'PASS' as const, ticks: 304, xp: 13125, xpPerTick: 43.17, levelsGained: 3 },
                { at: '2026-11-28T02:30:00.000Z', task: 'woodcut', program: 'woodcut.ts', verdict: 'FAIL' as const, ticks: 300, xp: 0, xpPerTick: 0, levelsGained: 0 },
            ],
            tasks: { woodcut: { attempts: 2, passes: 1, consecutiveFails: 1, xpPerTick: [43.17], levelsGained: 3, blocked: false } },
            totals: { sessions: 2, passes: 1, fails: 1, ticks: 604, xp: 13125, levelsGained: 3 },
        } as unknown as Ledger;
        const l = normalizeLedger(legacy);
        expect(l.totals.aborts).toBe(0);
        expect(l.tasks.woodcut!.fails).toBe(0); // never recorded, so not invented
        expect(l.tasks.woodcut!.aborts).toBe(0);
        expect(l.sessions[0]!.progressed).toBe(true);
        expect(l.sessions[0]!.aborted).toBeNull();
        expect(l.sessions[1]!.progressed).toBe(false);
        expect(l.sessions[1]!.aborted).toBe('error');
    });
});

const legacyLedger = (): Ledger =>
    ({
        bot: 'w17',
        updated: '2026-11-28T03:50:00.000Z',
        sessions: [
            { at: '2026-11-28T03:43:24.938Z', task: 'repair', program: 'repair.ts', verdict: 'PASS', ticks: 111, xp: 0, xpPerTick: 0, levelsGained: 0, error: null },
            {
                at: '2026-11-28T03:44:46.722Z',
                task: 'chopburn',
                program: 'chopburn.ts',
                verdict: 'FAIL',
                ticks: 385,
                xp: 34125,
                xpPerTick: 88.63636363636364,
                levelsGained: 19,
                error: 'Error: hp 2/10 and no way to recover (food 0, hostiles 9)',
            },
        ],
        tasks: {
            repair: { attempts: 1, passes: 1, consecutiveFails: 0, xpPerTick: [0], levelsGained: 0, blocked: false },
            chopburn: { attempts: 1, passes: 0, consecutiveFails: 1, xpPerTick: [], levelsGained: 0, blocked: false },
        },
        totals: { sessions: 2, passes: 1, fails: 1, ticks: 496, xp: 34125, levelsGained: 19 },
    }) as unknown as Ledger;

const w17Runs = [
    {
        path: 'runs/w17-repair.json',
        updated: '2026-11-28T03:43:20.000Z',
        status: status({ verdict: 'PASS', script: 'repair.ts', ticks: 111 }),
    },
    {
        path: 'runs/w17-chopburn.json',
        updated: '2026-11-28T03:44:20.000Z',
        status: status({
            ticks: 385,
            xpGained: { Woodcutting: 26250, Firemaking: 7875 },
            error: 'Error: hp 2/10 and no way to recover (food 0, hostiles 9)',
        }),
    },
];


describe('quests as supervised tasks', () => {
    const QUEST: TaskLike = {
        id: 'quest:cooks_assistant',
        program: 'quest_cooks.ts',
        priority: 'quest',
        quest: "Cook's Assistant",
    };
    const JOURNAL = [
        { name: "Cook's Assistant", status: 'complete' as const },
        { name: 'The Restless Ghost', status: 'not_started' as const },
    ];

    test('the journal name match is a substring, case-insensitive, and literal', () => {
        expect(questCompleteIn(JOURNAL, "Cook's Assistant")).toBe(true);
        expect(questCompleteIn(JOURNAL, 'Restless Ghost')).toBe(false); // matches "The Restless Ghost"
        // A journal that IS present and does not list the name refutes it: that is a plan typo
        // (the journal lists every quest), not "unknown".
        expect(questCompleteIn(JOURNAL, 'cooks assistant')).toBe(false); // the apostrophe is literal
        expect(lookupQuest(JOURNAL, 'cooks assistant')).toBe('unlisted');
        expect(lookupQuest(JOURNAL, 'Restless Ghost')).toBe('incomplete');
    });

    test('the shortest substring match wins, so "X" never shadows "X II"', () => {
        const journal = [
            { name: 'Dragon Slayer II', status: 'not_started' as const },
            { name: 'Dragon Slayer', status: 'complete' as const },
        ];
        expect(lookupQuest(journal, 'Dragon Slayer')).toBe('complete');
    });

    test('an unlisted quest refutes and carries a reason instead of a reasonless abort', () => {
        const outcome = computeOutcome({
            task: { ...QUEST, quest: 'Cooks Assistant' }, // typo: no apostrophe
            batchRc: 0,
            status: { ...status({ verdict: 'PASS', script: 'quest_cooks.ts', ticks: 596, xpGained: { Cooking: 7500 } }), quests: JOURNAL },
        });
        expect(outcome.verdict).toBe('ABORTED');
        expect(outcome.aborted).toBe('incomplete');
    });

    test('a run without journal telemetry is unknown, not "not complete"', () => {
        expect(questCompleteIn(undefined, "Cook's Assistant")).toBeNull();
        expect(questCompleteIn([], "Cook's Assistant")).toBeNull();
    });

    test('without journal telemetry the reward xp is the fallback evidence', () => {
        // Absence of the journal may not select a negative claim, so a run that earned the
        // reward xp and exited cleanly is a PASS; only a journal that says otherwise refutes it.
        const outcome = computeOutcome({
            task: QUEST,
            batchRc: 0,
            status: status({ verdict: 'PASS', script: 'quest_cooks.ts', ticks: 596, xpGained: { Cooking: 7500 } }),
        });
        expect(outcome.progressed).toBe(true);
        expect(outcome.verdict).toBe('PASS');
    });

    test('a completed quest is a PASS even with no xp delta in the batch', () => {
        const outcome = computeOutcome({
            task: QUEST,
            batchRc: 0,
            status: { ...status({ verdict: 'PASS', script: 'quest_cooks.ts', ticks: 596 }), quests: JOURNAL },
        });
        expect(outcome.verdict).toBe('PASS');
        expect(outcome.progressed).toBe(true);
        expect(outcome.degenerate).toBe(false); // a one-off is not degenerate for being slow
    });

    test('the journal overrides a green batch: quest not complete is not a PASS', () => {
        const outcome = computeOutcome({
            task: { ...QUEST, quest: 'Restless Ghost' },
            batchRc: 0,
            status: {
                ...status({ verdict: 'PASS', script: 'quest_ghost.ts', ticks: 1053, xpGained: { Prayer: 28125 } }),
                quests: JOURNAL,
            },
        });
        expect(outcome.verdict).toBe('ABORTED');
        expect(outcome.progressed).toBe(true);
    });

    test('a stale rate floor does not block a quest: quests skip the degenerate arm', () => {
        const outcome = computeOutcome({
            task: QUEST,
            batchRc: 0,
            status: { ...status({ verdict: 'PASS', script: 'quest_cooks.ts', ticks: 5000 }), quests: JOURNAL },
        });
        expect(outcome.verdict).toBe('PASS');
        expect(outcome.xpPerTick).toBe(0);
    });
});

describe('levels gained (session-local, never a stale status file)', () => {
    test('counts only increases across the skills present', () => {
        expect(levelsGained({ Attack: 10, Woodcutting: 30 }, { Attack: 12, Woodcutting: 30 })).toBe(2);
    });

    test('a skill absent from the start digest starts at level 1', () => {
        expect(levelsGained({ Attack: 10 }, { Attack: 10, Cooking: 4 })).toBe(3);
    });

    test('a skill that went down (death, drain) is not a negative level', () => {
        expect(levelsGained({ Attack: 10 }, { Attack: 9 })).toBe(0);
    });

    test('no start digest means no basis, not a guess', () => {
        expect(levelsGained(null, { Attack: 10 })).toBe(0);
    });

    // The stale-status case from 2026-11-28: a 0-tick failure "gained" 2 levels that an
    // unrecorded run had earned hours earlier.
    test('a session that spent no ticks is credited no levels by the rebuild', () => {
        const ledger = legacyLedger();
        ledger.sessions.push({
            at: '2026-11-28T03:50:00.000Z',
            task: 'repair',
            program: 'repair.ts',
            verdict: 'FAIL',
            ticks: 0,
            xp: 0,
            xpPerTick: 0,
            levelsGained: 2,
            error: 'Error: no small fishing net (buy one at the general store)',
        } as never);
        const runs2 = [...w17Runs, { path: 'runs/w17-repair2.json', updated: '2026-11-28T03:49:00.000Z', status: status({ script: 'repair.ts', ticks: 0 }) }];
        const { ledger: rebuilt } = rebuildLedger({ ledger, tasks: [TRAIN, REPAIR], runs: runs2 });
        expect(rebuilt.sessions.at(-1)!.levelsGained).toBe(0);
    });

    test('the trace digest is preferred over the recorded status delta', () => {
        const { ledger: rebuilt } = rebuildLedger({
            ledger: legacyLedger(),
            tasks: [TRAIN, REPAIR],
            runs: w17Runs.map(r =>
                r.path.includes('chopburn')
                    ? { ...r, startLevels: { Woodcutting: 40, Firemaking: 40 }, status: withLevels(r.status, { Woodcutting: 47, Firemaking: 52 }) }
                    : { ...r, startLevels: { Woodcutting: 44, Firemaking: 49 } }
            ),
        });
        // 44 -> 47 Woodcutting, 49 -> 52 Firemaking is what the old ledger said (6); the
        // trace says 40 -> 47 and 40 -> 52, i.e. 19. The trace wins.
        expect(rebuilt.sessions[1]!.levelsGained).toBe(19);
    });
});

describe('rebuild from per-run status files', () => {
    test('w17 becomes ABORTED with its rate, and the repair keeps its PASS', () => {
        const { ledger: rebuilt, changes, unmatched } = rebuildLedger({ ledger: legacyLedger(), tasks: [TRAIN, REPAIR], runs: w17Runs });
        expect(unmatched).toHaveLength(0);
        expect(rebuilt.sessions.map(s => s.verdict)).toEqual(['PASS', 'ABORTED']);
        expect(rebuilt.sessions[1]!.progressed).toBe(true);
        expect(rebuilt.sessions[1]!.aborted).toBe('hp');
        expect(rebuilt.tasks.chopburn!.xpPerTick).toEqual([34125 / 385]);
        expect(rebuilt.tasks.chopburn!.aborts).toBe(1);
        expect(rebuilt.totals).toMatchObject({ sessions: 2, passes: 1, aborts: 1, fails: 0, xp: 34125 });
        const changed = changes.find(c => c.task === 'chopburn')!;
        expect(changed.before.verdict).toBe('FAIL');
        expect(changed.after.verdict).toBe('ABORTED');
    });

    test("a task's blocked flag is operator state and survives the rebuild", () => {
        const l = legacyLedger();
        l.tasks.chopburn!.blocked = true;
        const { ledger: rebuilt } = rebuildLedger({ ledger: l, tasks: [TRAIN, REPAIR], runs: w17Runs });
        expect(rebuilt.tasks.chopburn!.blocked).toBe(true);
    });

    test('a session with no matching run file is reported, never re-derived', () => {
        const { ledger: rebuilt, unmatched } = rebuildLedger({ ledger: legacyLedger(), tasks: [TRAIN, REPAIR], runs: [] });
        expect(unmatched).toHaveLength(2);
        expect(rebuilt.sessions.map(s => s.verdict)).toEqual(['PASS', 'FAIL']); // kept as recorded
    });

    test('the matched session is counted in the totals too (the ledger must not disagree with itself)', () => {
        const { ledger: rebuilt } = rebuildLedger({ ledger: legacyLedger(), tasks: [TRAIN, REPAIR], runs: [] });
        expect(rebuilt.totals.sessions).toBe(rebuilt.sessions.length);
        expect(rebuilt.totals.xp).toBe(34125);
        expect(rebuilt.totals.ticks).toBe(496);
        expect(rebuilt.totals.passes).toBe(1);
        expect(rebuilt.totals.fails).toBe(1);
    });

    test('a run far older than the session is not used to re-derive it', () => {
        // The session's own run file is gone; a same-program run from 10 minutes earlier is not
        // a substitute (runs/ holds plenty of runs that belong to no ledger entry).
        const matched = matchSessionsToRuns(
            [{ at: '2026-11-28T04:00:00.000Z', program: 'chopburn.ts' }],
            [{ path: 'a', updated: '2026-11-28T03:50:00.000Z', status: status({ script: 'chopburn.ts' }) }]
        );
        expect(matched).toEqual([null]);
    });

    test('matching is per-script and never uses a run from the future', () => {
        const matched = matchSessionsToRuns(
            [{ at: '2026-11-28T03:00:00.000Z', program: 'chopburn.ts' }],
            [{ path: 'a', updated: '2026-11-28T03:30:00.000Z', status: status({ script: 'chopburn.ts' }) }]
        );
        expect(matched).toEqual([null]);
    });

    test('a probe session keeps its repair kind and stays a PASS on rebuild', () => {
        // The probe is synthetic (never in plan.json): if the rebuild forgot that, a PASSing
        // probe would be re-derived as a no-progress FAIL and inflate the fail count.
        const l = legacyLedger();
        l.sessions.push({
            at: '2026-11-28T03:55:00.000Z',
            task: 'probe',
            program: 'probe.ts',
            verdict: 'PASS',
            progressed: true,
            aborted: null,
            degenerate: false,
            ticks: 0,
            xp: 0,
            xpPerTick: 0,
            levelsGained: 0,
            error: null,
        });
        const probeRun = { path: 'runs/w17-probe.json', updated: '2026-11-28T03:54:30.000Z', status: status({ verdict: 'PASS', script: 'probe.ts', ticks: 0 }) };
        const { ledger: rebuilt } = rebuildLedger({ ledger: l, tasks: [TRAIN, REPAIR], runs: [...w17Runs, probeRun] });
        const probe = rebuilt.sessions.find(s => s.task === 'probe')!;
        expect(probe.verdict).toBe('PASS');
        expect(rebuilt.tasks.probe!.fails).toBe(0);
        expect(rebuilt.tasks.probe!.passes).toBe(1);
    });

    test('rebuild is idempotent: a second pass changes nothing', () => {
        const first = rebuildLedger({ ledger: legacyLedger(), tasks: [TRAIN, REPAIR], runs: w17Runs }).ledger;
        const second = rebuildLedger({ ledger: first, tasks: [TRAIN, REPAIR], runs: w17Runs }).ledger;
        expect(second.sessions).toEqual(first.sessions);
        expect(second.totals).toEqual(first.totals);
        expect(second.tasks.chopburn!.xpPerTick).toEqual(first.tasks.chopburn!.xpPerTick);
    });
});
