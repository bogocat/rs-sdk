// Supervisor precondition freshness (issue #5) and quest task selection (issue #2).
//
// These drive the real CLI with `--dry-run`, because that is the surface the operator uses and
// the decision is what matters: *which* task the supervisor would start. `--dry-run` never logs
// in, so the whole file runs offline against a throwaway bot directory.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..', '..');
const BOT = '__test_stale__';
const BOT_DIR = join(ROOT, 'bots', BOT);

function statusFile(opts: { ageS: number; inventory: [string, number][]; quests?: Array<{ name: string; status: string }> }): string {
    const at = new Date(Date.now() - opts.ageS * 1000).toISOString();
    return JSON.stringify(
        {
            bot: BOT,
            updated: at,
            stateAt: at,
            server: 'localhost:8888',
            levels: { Hitpoints: 10, Fishing: 1 },
            xp: {},
            pos: [3222, 3218],
            inventory: opts.inventory,
            equipment: [],
            ...(opts.quests ? { quests: opts.quests } : {}),
            hiscores: null,
            lastBatch: { script: 'probe.ts', verdict: 'PASS', error: null, durationMs: 1, actions: 0, ticks: 0, xpGained: {}, tracePath: null },
            history: [],
            anomalies: [],
        },
        null,
        2
    );
}

const PLAN = {
    bot: BOT,
    profile: 'local',
    sessions: 1,
    xp_rate: 25,
    max_status_age_s: 1800,
    tasks: [
        { id: 'food', program: 'food.ts', priority: 'repair', preconditions: ['no_food', 'has_net'], duration_ms: 1000 },
        { id: 'quest:cooks_assistant', program: 'quest_cooks.ts', priority: 'quest', quest: "Cook's Assistant", reward_xp: { Cooking: 300 }, preconditions: ["quest_not_complete:Cook's Assistant"] },
        { id: 'chopburn', program: 'chopburn.ts', priority: 'train', preconditions: ['has_axe', 'has_tinderbox'], target: { Firemaking: 30 } },
    ],
};

function ledgerFile(opts: { questAborts: number; questTicks: number; trainRate: number }) {
    const at = new Date(Date.now() - 60_000).toISOString();
    const sessions = [
        ...Array.from({ length: opts.questAborts }, () => ({
            at,
            task: 'quest:cooks_assistant',
            program: 'quest_cooks.ts',
            verdict: 'ABORTED',
            progressed: true,
            aborted: 'hp',
            degenerate: false,
            ticks: opts.questTicks,
            xp: 0,
            xpPerTick: 0,
            levelsGained: 0,
        })),
        { at, task: 'chopburn', program: 'chopburn.ts', verdict: 'PASS', progressed: true, aborted: null, degenerate: false, ticks: 300, xp: 40 * 300, xpPerTick: opts.trainRate, levelsGained: 3 },
    ];
    return JSON.stringify({
        bot: BOT,
        updated: at,
        sessions,
        tasks: {
            'quest:cooks_assistant': { attempts: opts.questAborts, passes: 0, aborts: opts.questAborts, fails: 0, consecutiveFails: 0, consecutiveDegenerate: 0, xpPerTick: [], levelsGained: 0, blocked: false, lastError: null, last: null },
            chopburn: { attempts: 1, passes: 1, aborts: 0, fails: 0, consecutiveFails: 0, consecutiveDegenerate: 0, xpPerTick: [opts.trainRate], levelsGained: 3, blocked: false, lastError: null, last: null },
        },
        totals: { sessions: sessions.length, passes: 1, aborts: opts.questAborts, fails: 0, ticks: 300, xp: 12000, levelsGained: 3 },
    });
}

function setup(status: string, plan: unknown = PLAN, ledger?: string) {
    mkdirSync(BOT_DIR, { recursive: true });
    writeFileSync(join(BOT_DIR, 'bot.local.env'), 'BOT_USERNAME=__test_stale__\nPASSWORD=x\nSERVER=localhost:8888\n');
    writeFileSync(join(BOT_DIR, 'plan.json'), JSON.stringify(plan, null, 2));
    writeFileSync(join(BOT_DIR, 'status.local.json'), status);
    if (ledger) writeFileSync(join(BOT_DIR, 'progression.json'), ledger);
    else rmSync(join(BOT_DIR, 'progression.json'), { force: true });
}

async function dryRun(): Promise<string> {
    const proc = Bun.spawn(['bun', join(ROOT, 'scripts', 'supervise.ts'), BOT, '--dry-run'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
    const out = await new Response(proc.stdout).text();
    const err = await new Response(proc.stderr).text();
    await proc.exited;
    return out + err;
}

afterAll(() => rmSync(BOT_DIR, { recursive: true, force: true }));

describe('stale status file (issue #5)', () => {
    test('a 4-hour-old status cannot select a task that depends on it: probe instead', async () => {
        // Exactly the w19 case: the file says the net is held, but the file is 4.5 hours old.
        setup(statusFile({ ageS: 4.5 * 3600, inventory: [['Small fishing net', 1]] }));
        const out = await dryRun();
        expect(out).toContain('STALE');
        expect(out).toContain('would run probe.ts');
        expect(out).not.toContain('would run food.ts');
    });

    test('fresh evidence selects the task the preconditions describe', async () => {
        setup(statusFile({ ageS: 5, inventory: [['Small fishing net', 1]] }));
        const out = await dryRun();
        expect(out).toContain('would run food.ts');
    });

    test('--dry-run reports the age of the status it decided on', async () => {
        setup(statusFile({ ageS: 42, inventory: [['Small fishing net', 1]] }));
        expect(await dryRun()).toMatch(/status 4\ds old/);
    });

    test('a fresh file that refutes the precondition picks the next task instead', async () => {
        setup(statusFile({ ageS: 5, inventory: [] }));
        const out = await dryRun();
        expect(out).toContain('skip food');
        expect(out).not.toContain('would run food.ts');
    });
});

describe('quests in the plan (issue #2)', () => {
    test('a completed quest is never selected again, precondition or not', async () => {
        // No preconditions here on purpose: the journal alone must prevent the rerun.
        const plan = {
            ...PLAN,
            tasks: [{ id: 'quest:cooks_assistant', program: 'quest_cooks.ts', priority: 'quest', quest: "Cook's Assistant" }, PLAN.tasks[2]],
        };
        setup(
            statusFile({ ageS: 5, inventory: [['Bronze axe', 1], ['Tinderbox', 1]], quests: [{ name: "Cook's Assistant", status: 'complete' }] }),
            plan
        );
        const out = await dryRun();
        expect(out).toContain('would run chopburn.ts');
        expect(out).not.toContain('quest_cooks.ts');
    });

    test('a fresh status with no journal probes instead of dead-ending', async () => {
        // Only journal-gated tasks are runnable, and this status cannot answer the journal.
        const plan = { ...PLAN, tasks: [PLAN.tasks[1]] };
        setup(statusFile({ ageS: 5, inventory: [['Bronze axe', 1]] }), plan);
        const out = await dryRun();
        expect(out).toContain('journal unknown');
        expect(out).toContain('would run probe.ts');
    });

    test('a quest that keeps aborting loses to training (no permanent starvation)', async () => {
        // 3 cheap aborts at 600 ticks each look like a great rate; the penalty must still let
        // a measured training task win.
        setup(
            statusFile({ ageS: 5, inventory: [['Bronze axe', 1], ['Tinderbox', 1]], quests: [{ name: "Cook's Assistant", status: 'not_started' }] }),
            PLAN,
            ledgerFile({ questAborts: 3, questTicks: 600, trainRate: 40 })
        );
        const out = await dryRun();
        expect(out).toContain('would run chopburn.ts');
        expect(out).not.toContain('would run quest_cooks.ts');
    });

    test('an undone quest is selected ahead of grinding (it pays in levels)', async () => {
        setup(statusFile({ ageS: 5, inventory: [['Bronze axe', 1], ['Tinderbox', 1]], quests: [{ name: "Cook's Assistant", status: 'not_started' }] }));
        const out = await dryRun();
        // Unmeasured quest = explore first; chopburn is also unmeasured, so the plan order decides.
        expect(out).toContain('would run quest_cooks.ts');
    });
});
