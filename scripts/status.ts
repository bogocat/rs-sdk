// One answer to "is the bot working" (docs/AGENT-DESIGN.md §4).
//
//   bun scripts/status.ts [bot]
//
// Reads the persisted bots/<bot>/status.json and re-reads the hiscores row, then says
// whether they agree. A PASS whose hiscores row did not move is a bug in our
// verification, so the mismatch is reported as a FAIL, not a footnote.

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import { readStatusFor } from '../sdk/observe';
import { median, normalizeLedger, type Ledger } from './lib/session-outcome';

const bot = process.argv[2] ?? 'bogocat';
const ROOT = join(import.meta.dir, '..');

const pad = (s: string | number, n: number) => (String(s).length >= n ? String(s) : String(s) + ' '.repeat(n - String(s).length));

const status = readStatusFor(bot);
if (!status) {
    throw new Error(`No status.json for "${bot}". Run a batch with RS_STATUS=1 (scripts/batch.sh does).`);
}

const order = ['Overall', 'Attack', 'Strength', 'Defence', 'Hitpoints', 'Ranged', 'Prayer', 'Magic', 'Cooking', 'Woodcutting', 'Fletching', 'Fishing', 'Firemaking', 'Crafting', 'Smithing', 'Mining', 'Herblore', 'Agility', 'Thieving', 'Runecraft'];
const names = Object.keys(status.levels)
    .filter(n => !/^Stat\d+$/i.test(n))
    .sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
});

const totalLevel = names.reduce((sum, n) => sum + (status.levels[n] ?? 0), 0);
console.log(`bot ${bot}  ·  server ${status.server}  ·  updated ${status.updated}`);
console.log(`levels  total ${totalLevel}${status.pos ? `  ·  pos (${status.pos[0]}, ${status.pos[1]})` : ''}`);
console.log(
    names
        .map(n => `${pad(n, 12)}${String(status.levels[n]).padStart(3)}  ${String(status.xp[n] ?? 0).padStart(9)}xp`)
        .join('\n')
);

const b = status.lastBatch;
console.log('');
console.log(
    `last batch  ${b.verdict}  ${b.script ?? '?'}  ·  ${(b.durationMs / 1000).toFixed(1)}s  ·  ${b.actions} actions  ·  ${b.ticks} ticks`
);
const gained = Object.entries(b.xpGained)
    .filter(([, v]) => v !== 0)
    .map(([k, v]) => `${k} +${v}`)
    .join(', ');
console.log(`            ${gained || 'no xp gained'}${b.error ? `  ·  error: ${b.error}` : ''}`);
if (b.tracePath) console.log(`            trace: ${b.tracePath}`);

// Cross-check against the hiscores oracle. Tournament ranking is
// ORDER BY level DESC, playtime ASC, so playtime is the number to watch.
const live = await (async () => {
    // Use the server the batch actually ran against, not whatever bot.env currently says:
    // a local profile run must not report the community character's hiscores row.
    const server = status.server;
    if (!server || server.startsWith('localhost')) return null;
    try {
        const res = await fetch(`https://${server}/hiscores/player/${encodeURIComponent(bot)}?profile=main`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return { error: `HTTP ${res.status}` };
        const text = (await res.text()).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
        const playtime = /([0-9]+m [0-9]+s|[0-9]+s)/.exec(text)?.[1] ?? null;
        // Row is: Overall | <rank> | <level> | <playtime> (no XP column on this page).
        const row = /Overall\s+([0-9,]+|-)\s+([0-9,]+)/.exec(text);
        return {
            playtime,
            overallRank: row?.[1] && row[1] !== '-' ? Number(row[1].replace(/,/g, '')) : null,
            overallLevel: row?.[2] ? Number(row[2].replace(/,/g, '')) : null,
        };
    } catch (err) {
        return { error: String((err as Error)?.message ?? err) };
    }
})();

console.log('');
if (!live) {
    console.log('hiscores    n/a (local world)');
} else if ('error' in live) {
    console.log(`hiscores    unreadable: ${live.error}`);
} else {
    console.log(`hiscores    rank ${live.overallRank ?? '?'}  ·  overall level ${live.overallLevel ?? '?'}  ·  playtime ${live.playtime ?? '?'}`);
    if (live.overallLevel !== null && live.overallLevel !== totalLevel) {
        console.log(`            level mismatch: local state sums ${totalLevel}, hiscores says ${live.overallLevel}`);
        process.exitCode = 2;
    }
    const recorded = status.hiscores;
    if (recorded?.playtime && live.playtime && recorded.playtime !== live.playtime) {
        console.log(`            moved since last batch (recorded ${recorded.playtime})`);
    } else if (recorded?.playtime && live.playtime === recorded.playtime) {
        console.log('            UNCHANGED since the last batch — a PASS that does not move this row is not verified');
        process.exitCode = 2;
    }
}

// The supervisor's own ledger: the session split the batch verdict cannot express
// (issue #1). A task can be productive and still abort every session on HP; only the
// ledger knows the difference between that and a task that makes no progress at all.
const ledgerPath = join(ROOT, 'bots', bot, 'progression.json');
if (existsSync(ledgerPath)) {
    let ledger: Ledger | null = null;
    try {
        ledger = normalizeLedger(JSON.parse(readFileSync(ledgerPath, 'utf8')) as Ledger);
    } catch {
        ledger = null;
    }
    if (ledger && Object.keys(ledger.tasks).length > 0) {
        const t = ledger.totals;
        console.log('');
        console.log(
            `supervisor  ${t.sessions} sessions: ${t.passes} pass / ${t.aborts} aborted-with-progress / ${t.fails} no-progress`
        );
        console.log(`            ${pad('task', 14)}${pad('pass', 6)}${pad('abort', 7)}${pad('fail', 6)}${pad('median xp/tick', 17)}last`);
        for (const [id, rec] of Object.entries(ledger.tasks)) {
            const last = rec.last ? `${rec.last.verdict}${rec.last.aborted ? ` (${rec.last.aborted})` : ''}` : '-';
            console.log(
                `            ${pad(id, 14)}${pad(rec.passes, 6)}${pad(rec.aborts, 7)}${pad(rec.fails, 6)}${pad(median(rec.xpPerTick).toFixed(2), 17)}${last}${rec.blocked ? '  BLOCKED' : ''}`
            );
        }
    }
}

if (status.anomalies.length > 0) {
    console.log('');
    console.log('anomalies');
    for (const a of status.anomalies) console.log(`  - ${a}`);
}

const history = status.history.slice(-5);
if (history.length > 1) {
    console.log('');
    console.log('recent batches');
    for (const h of history) {
        const xp = Object.entries(h.xpGained)
            .filter(([, v]) => v !== 0)
            .map(([k, v]) => `${k}+${v}`)
            .join(' ');
        const rate = h.xpPerTick ? `${h.xpPerTick.toFixed(1)} xp/tick` : '';
        console.log(`  ${h.updated}  ${pad(h.verdict, 5)}${pad(h.script ?? '?', 14)}${pad(h.server ?? '?', 26)}${String(h.ticks).padStart(5)} ticks  ${pad(rate, 14)}${xp}`);
    }
}
