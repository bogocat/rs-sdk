// Cost accounting for bot work: what did this account cost to run, and what did the
// authoring cost to write?
//
//   bun scripts/cost.ts <bot> [--session <pi-session.jsonl>]
//
// Two different costs, and conflating them is how "cheap" becomes folklore:
//
//   runtime   — $0 per session. The supervisor runs deterministic TypeScript through the
//               gateway; no model is in the loop. This is the whole point of the T0/T1
//               tiers in docs/AGENT-DESIGN.md.
//   authoring — real money, paid once per program, measurable from the pi session logs
//               (`usage.cost.total` per call). Pass --session to attribute a specific
//               session, or record it in plan.json under "authoring".
//
// $ per level and $ per 1k xp are the comparable units: they let a scripted program be
// compared against an LLM-in-the-loop agent, which pays per decision forever.

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..');

type Ledger = {
    totals: { sessions: number; passes: number; aborts?: number; fails: number; ticks: number; xp: number; levelsGained: number };
    tasks: Record<string, { attempts: number; passes: number; aborts?: number; fails?: number; xpPerTick: number[] }>;
    sessions: Array<{ at: string; task: string; verdict: string; ticks: number; xp: number; levelsGained: number }>;
};

type Plan = {
    bot: string;
    profile: string;
    authoring?: { model?: string; usd?: number; minutes?: number; note?: string };
};

// Reference points measured from runebench's published result files (results/skills-30m/*.json,
// fetched 2026-11-28): cost and xp for 30-minute LLM-in-the-loop tasks on the same emulator.
// Caveat: xp is the final skill xp in the task report, so these are whole-task costs.
const LLM_IN_LOOP = [
    { model: 'deepseek-flash', costUsd: 5.74, xp: 3582186, peakXpMin: 218 },
    { model: 'glm-5.3', costUsd: 13.72, xp: 3785413, peakXpMin: 380 },
    { model: 'gemini-3.5-flash-lite', costUsd: 18.1, xp: 2942939, peakXpMin: 141 },
    { model: 'fable-5 (Opus-class)', costUsd: 128.94, xp: 4774407, peakXpMin: 611 },
];

function arg(flag: string): string | undefined {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Sum of usage.cost.total across a pi session log (one entry per model call). */
function sessionCost(path: string): { usd: number; calls: number } {
    let usd = 0;
    let calls = 0;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line.includes('"cost"')) continue;
        let rec: unknown;
        try {
            rec = JSON.parse(line);
        } catch {
            continue;
        }
        const stack: unknown[] = [rec];
        while (stack.length) {
            const o = stack.pop();
            if (Array.isArray(o)) {
                stack.push(...o);
            } else if (o && typeof o === 'object') {
                const cost = (o as Record<string, unknown>).cost;
                if (cost && typeof cost === 'object' && 'total' in (cost as Record<string, unknown>)) {
                    const total = (cost as Record<string, number>).total;
                    if (typeof total === 'number') {
                        usd += total;
                        calls++;
                    }
                } else {
                    stack.push(...Object.values(o as Record<string, unknown>));
                }
            }
        }
    }
    return { usd, calls };
}

const bot = process.argv[2] ?? 'bogocat';
const ledgerPath = join(ROOT, 'bots', bot, 'progression.json');
const planPath = join(ROOT, 'bots', bot, 'plan.json');
if (!existsSync(ledgerPath)) {
    console.error(`no ledger at ${ledgerPath} — run the supervisor first (bun scripts/supervise.ts ${bot})`);
    process.exit(1);
}
const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Ledger;
const plan = existsSync(planPath) ? (JSON.parse(readFileSync(planPath, 'utf8')) as Plan) : null;

const sessionPath = arg('--session');
let authoringUsd = plan?.authoring?.usd ?? 0;
let authoringSource = plan?.authoring ? `plan.json (${plan.authoring.model ?? 'model unrecorded'})` : 'not recorded';
if (sessionPath) {
    if (!existsSync(sessionPath)) {
        console.error(`no session log at ${sessionPath}`);
        process.exit(1);
    }
    const { usd, calls } = sessionCost(sessionPath);
    authoringUsd = usd;
    authoringSource = `${calls} model calls in ${sessionPath.split('/').pop()}`;
}

const t = ledger.totals;
const pad = (s: string | number, n: number) => String(s).padEnd(n);
const num = (n: number, d = 0) => n.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });

console.log(`bot ${bot}  ·  profile ${plan?.profile ?? '?'}`);
console.log('');
console.log('runs');
console.log(`  sessions          ${t.sessions} (${t.passes} pass / ${t.aborts ?? 0} aborted-with-progress / ${t.fails} no-progress)`);
console.log(`  productive ticks  ${num(t.ticks)}`);
console.log(`  xp earned         ${num(t.xp)}`);
console.log(`  levels gained     ${num(t.levelsGained)}`);
console.log('');

console.log('cost');
console.log(`  runtime           $0.00  (deterministic scripts; no model in the loop)`);
console.log(`  authoring         $${authoringUsd.toFixed(2)}  (${authoringSource})`);
const perLevel = t.levelsGained > 0 ? authoringUsd / t.levelsGained : null;
const perKxp = t.xp > 0 ? authoringUsd / (t.xp / 1000) : null;
console.log(`  $ per level       ${perLevel === null ? 'n/a' : '$' + perLevel.toFixed(4)}`);
console.log(`  $ per 1k xp       ${perKxp === null ? 'n/a' : '$' + perKxp.toFixed(4)}`);
console.log('');

if (ledger.tasks && Object.keys(ledger.tasks).length > 0) {
    console.log('per task (measured xp/tick, median of last runs)');
    for (const [id, rec] of Object.entries(ledger.tasks)) {
        const rates = [...rec.xpPerTick].sort((a, b) => a - b);
        const median = rates.length ? rates[Math.floor(rates.length / 2)] ?? 0 : 0;
        console.log(`  ${pad(id, 12)}${pad(`${rec.attempts} runs`, 10)}${pad(`${rec.passes}p/${rec.aborts ?? 0}a/${rec.fails ?? 0}f`, 10)}${median.toFixed(2)} xp/tick`);
    }
    console.log('');
}

// The benchmark reports xp normalised to 400 ms ticks, so xp/tick = rate / 150 ticks-per-min.
// That is the unit our own ledger records, which makes the two directly comparable.
const REF_TICKS_PER_MIN = 60_000 / 400;

console.log('reference: LLM-in-the-loop on the same emulator (runebench 30-min tasks)');
console.log(`  ${pad('model', 26)}${pad('cost', 10)}${pad('$/1k xp', 11)}${pad('peak xp/min', 13)}xp/tick`);
for (const r of LLM_IN_LOOP) {
    console.log(
        `  ${pad(r.model, 26)}${pad('$' + r.costUsd.toFixed(2), 10)}${pad('$' + (r.costUsd / (r.xp / 1000)).toFixed(3), 11)}${pad(r.peakXpMin, 13)}${(r.peakXpMin / REF_TICKS_PER_MIN).toFixed(1)}`
    );
}
console.log('');
console.log('Read it as: those numbers are *per 30-minute task, every time* — the model is in the');
console.log('loop, paying per decision. This bot pays authoring once and then runs at $0, which is');
console.log('why the promotion rule in docs/AGENT-DESIGN.md (LLM explores, script ships) is also');
console.log('the cheap option.');

// Break-even: authoring is an investment. How much xp must the scripts earn before the
// one-off authoring cost is cheaper than the cheapest per-decision agent?
const cheapest = LLM_IN_LOOP.reduce((a, b) => (a.costUsd / a.xp <= b.costUsd / b.xp ? a : b));
const cheapestPerKxp = cheapest.costUsd / (cheapest.xp / 1000);
const breakEvenXp = authoringUsd > 0 ? (authoringUsd / cheapestPerKxp) * 1000 : 0;
const perSessionXp = t.sessions > 0 ? t.xp / t.sessions : 0;
if (breakEvenXp > 0) {
    console.log('');
    console.log('break-even vs the cheapest per-decision agent (' + cheapest.model + ')');
    console.log(`  authoring         $${authoringUsd.toFixed(2)}`);
    console.log(`  its rate          $${cheapestPerKxp.toFixed(4)} per 1k xp`);
    console.log(`  break-even at     ${num(breakEvenXp)} xp  ≈ ${perSessionXp > 0 ? Math.ceil(breakEvenXp / perSessionXp) : '?'} sessions at this bot's mean ${num(perSessionXp)} xp/session`);
    console.log(`  earned so far     ${num(t.xp)} xp (${breakEvenXp > 0 ? ((t.xp / breakEvenXp) * 100).toFixed(0) : 0}% of break-even)`);
}
