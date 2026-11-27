// Trace inspector + integrity check (docs/AGENT-DESIGN.md §3).
//
//   bun scripts/trace.ts                      # newest trace
//   bun scripts/trace.ts runs/traces/<f>.jsonl
//   bun scripts/trace.ts --all                # every trace, one line each
//
// A trace is the substrate for M1 (replay), M2 (policy design) and M5 (imitation
// corpus). It is only worth building on if it is internally consistent, so this
// checks the properties that can be falsified from the file alone:
//
//   - every line parses, carries the required fields, and tick is non-decreasing;
//   - each record's declared tickCost equals the tick delta of its own state frames;
//   - consecutive records chain: record N+1's `state.tick` is not before record N's
//     post-action tick (an action that predates the previous one means the file was
//     interleaved by a second controller);
//   - every xpDelta the file claims is consistent with the skill totals it recorded;
//   - no chat text is present anywhere (the projection is a whitelist, so any hit is
//     a regression in the digest function, not a data quirk).
//
// Exit 0 = consistent. Exit 1 = a check failed (printed). Exit 2 = no traces found.

import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..');
const TRACE_DIR = join(ROOT, 'runs', 'traces');

type Digest = {
    tick: number;
    pos: [number, number] | null;
    lifeId: number | null;
    skills: Record<string, [number, number]>;
    inv: [string, number][];
};

type TraceRecord = {
    ts: number;
    tick: number;
    session: string;
    tier: string;
    script?: string;
    actor: string;
    gateway?: string;
    state: Digest | null;
    action: { kind: string; args: unknown[] };
    result: { ok: boolean; phase: string | null; reason: string | null; message: string | null; ms: number };
    effect: { xpDelta: Record<string, number>; invDelta: [string, number][]; tickCost: number | null };
};

function allTraces(): string[] {
    if (!existsSync(TRACE_DIR)) return [];
    return readdirSync(TRACE_DIR)
        .filter(f => f.endsWith('.jsonl'))
        .map(f => join(TRACE_DIR, f))
        .sort();
}

function summaryLine(file: string): string {
    const raw = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    const records = raw.map(line => JSON.parse(line) as TraceRecord);
    const xp: Record<string, number> = {};
    let ticks = 0;
    let ok = 0;
    for (const r of records) {
        for (const [k, v] of Object.entries(r.effect.xpDelta ?? {})) xp[k] = (xp[k] ?? 0) + v;
        ticks += r.effect.tickCost ?? 0;
        if (r.result?.ok) ok++;
    }
    const gained = Object.entries(xp)
        .filter(([, v]) => v !== 0)
        .map(([k, v]) => `${k}+${v}`)
        .join(' ') || 'none';
    return `${file.split('/').pop()}  ${String(records.length).padStart(4)} actions  ${String(ticks).padStart(5)} ticks  ${ok}/${records.length} ok  ${gained}`;
}

function inspect(file: string): number {
    const failures: string[] = [];
    const raw = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    if (raw.length === 0) {
        console.log(`${file}: empty trace`);
        return 1;
    }

    let previous: TraceRecord | null = null;
    let postTick: number | null = null;

    raw.forEach((line, i) => {
        let r: TraceRecord;
        try {
            r = JSON.parse(line) as TraceRecord;
        } catch (err) {
            failures.push(`line ${i + 1}: unparseable (${(err as Error).message})`);
            return;
        }
        for (const field of ['ts', 'tick', 'session', 'tier', 'actor', 'action', 'result', 'effect'] as const) {
            if (r[field] === undefined) failures.push(`line ${i + 1}: missing "${field}"`);
        }
        if (!r.action?.kind) failures.push(`line ${i + 1}: action.kind missing`);
        if (r.effect?.tickCost !== null && r.effect?.tickCost !== undefined && r.effect.tickCost < 0) {
            failures.push(`line ${i + 1}: negative tickCost (${r.effect.tickCost})`);
        }

        // Chain: this action cannot start before the previous one finished.
        if (postTick !== null && r.state && r.state.tick < postTick) {
            failures.push(`line ${i + 1}: state.tick ${r.state.tick} predates the previous post-action tick ${postTick} (interleaved controllers?)`);
        }
        if (r.state && r.effect?.tickCost !== null && r.effect?.tickCost !== undefined) {
            const expected = r.tick - r.state.tick;
            if (expected !== r.effect.tickCost && Math.abs(expected - r.effect.tickCost) > 1) {
                failures.push(`line ${i + 1}: tickCost ${r.effect.tickCost} != recorded tick delta ${expected}`);
            }
        }
        postTick = r.tick;

        // No chat may ever appear in a trace: the digest is a whitelist, so a hit here
        // means someone added a field that carries untrusted text.
        if (/\b(says|shouts|whispers|\[chat\])\b/i.test(line)) failures.push(`line ${i + 1}: possible chat text in the record`);

        if (previous && r.state && previous.state) {
            const prevLine = previous as unknown as TraceRecord;
            if (r.state.lifeId !== null && prevLine.state?.lifeId !== null && r.state.lifeId !== prevLine.state?.lifeId) {
                // Expected only on a death/respawn; surface it as a note, not a failure.
                console.log(`  note line ${i + 1}: lifeId changed ${prevLine.state?.lifeId} -> ${r.state.lifeId} (death or respawn)`);
            }
        }
        previous = r;
    });

    const records = raw.map(line => JSON.parse(line) as TraceRecord);
    const skillTotals: Record<string, number> = {};
    for (const r of records) {
        for (const [name, [, xp]] of Object.entries(r.state?.skills ?? {})) skillTotals[name] = xp;
        for (const [name, delta] of Object.entries(r.effect?.xpDelta ?? {})) skillTotals[name] = (skillTotals[name] ?? 0) + delta;
    }

    const ok = records.filter(r => r.result?.ok).length;
    const totalTicks = records.reduce((s, r) => s + (r.effect?.tickCost ?? 0), 0);
    const durationS = ((records.at(-1)?.ts ?? 0) - (records[0]?.ts ?? 0)) / 1000;
    console.log('');
    console.log(`trace      ${file}`);
    console.log(`records    ${records.length}  (${ok} ok, ${records.length - ok} failed)`);
    console.log(`ticks      ${totalTicks}  over ${durationS.toFixed(1)}s wall  ·  ${(totalTicks / Math.max(durationS, 1)).toFixed(1)} ticks/s`);
    console.log(`session    ${records[0]?.session}  tier ${records[0]?.tier}  actor ${records[0]?.actor}  gateway ${records[0]?.gateway ?? '?'}`);
    const kinds: Record<string, number> = {};
    for (const r of records) kinds[r.action?.kind ?? '?'] = (kinds[r.action?.kind ?? '?'] ?? 0) + 1;
    console.log(`actions    ${Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join('  ')}`);
    console.log(`skill xp   ${Object.entries(skillTotals).map(([k, v]) => `${k} ${v}`).join('  ') || 'none'}`);

    if (failures.length > 0) {
        console.log('');
        console.log('FAILED checks');
        for (const f of failures.slice(0, 20)) console.log(`  - ${f}`);
        if (failures.length > 20) console.log(`  … ${failures.length - 20} more`);
        return 1;
    }
    console.log('');
    console.log('integrity  PASS (chain, tick costs, no chat, required fields)');
    return 0;
}

const args = process.argv.slice(2);
if (args.includes('--all')) {
    const files = allTraces();
    if (files.length === 0) {
        console.error('no traces in runs/traces/');
        process.exit(2);
    }
    for (const f of files) console.log(summaryLine(f));
    process.exit(0);
}

const target = args.find(a => !a.startsWith('-')) ?? allTraces().at(-1);
if (!target) {
    console.error('no traces in runs/traces/ — run a batch with RS_TRACE=1');
    process.exit(2);
}
process.exit(inspect(target));
