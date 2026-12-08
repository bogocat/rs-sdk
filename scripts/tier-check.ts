#!/usr/bin/env bun
// Tier check: does this program's dependency graph keep it out of T1 territory?
//
//   bun scripts/tier-check.ts bots/_template/quest_cooks.ts
//   bun scripts/tier-check.ts                     # every program in bots/_template
//   bun scripts/tier-check.ts --json              # machine-readable
//
// Why a static check exists at all: `docs/DIRECTIVE.md` says a capability counts at the lowest tier
// it claims, and a claim that cannot fail is not a measurement. The leak we are guarding against is
// an *import*, not a runtime call — `scripts/world-index.ts` reads `server/content/**` and
// `sdk/collision-data.json` is this server's own collision export, so a program that imports them
// has borrowed facts a bot on someone else's client could not have.
//
// Two things this deliberately does:
//
//   - it stops at the harness (`sdk/runner.ts`) instead of expanding it, because every program goes
//     through the runner and the runner is T1 today (it calls `initPathfinding`, i.e. the collision
//     export). Reporting that once per program would hide the per-program signal.
//   - it scans for `::` chat literals. Staff commands are a *state-creating* tool in the lab; a
//     program that ships one has a T1 resolution step, which `docs/DIRECTIVE.md` §3 forbids.

import { readdirSync, readFileSync, existsSync, statSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';

const ROOT = join(import.meta.dir, '..');

/** Modules whose *knowledge* comes from this server rather than from a client. */
const PRIVILEGED: Array<{ id: string; why: string }> = [
    { id: 'scripts/lib/world-index-content.ts', why: 'reads server/content/** (loc/NPC/obj placements, configs)' },
    { id: 'scripts/lib/hostiles.ts', why: 'needs NPC huntmode/huntrange, which exist only in server content' },
    { id: 'scripts/lib/collision-export.ts', why: 'the engine collision export itself (/api/exportCollision)' },
    // `scripts/lib/route.ts` used to be privileged; it is now provider-agnostic (docs/DIRECTIVE.md),
    // and the export moved behind `collision-export.ts`, which this list flags.
    { id: 'sdk/pathfinding.ts', why: 'loads sdk/collision-data.json, exported by this engine' },
    { id: 'sdk/collision-data.json', why: 'this server\'s collision export' },
];

/** Files allowed to contain `::`: the guard builds commands, `cheat.ts` is the lab's own wrapper. */
const CHEAT_ALLOWED = new Set(['bots/_template/tier.ts', 'bots/_template/cheat.ts']);

/** The harness and the SDK surface: every program imports them, so they are boundaries, not leaks. */
const BOUNDARIES = new Set(['sdk/runner.ts', 'sdk/index.ts', 'sdk/actions.ts']);

type Program = {
    file: string;
    tier: 't1' | 't2';
    reasons: string[];
    cheats: string[];
    harness: boolean;
};

function rel(p: string): string {
    return relative(ROOT, p).replaceAll('\\', '/');
}

function resolveSpecifier(from: string, spec: string): string | null {
    if (!spec.startsWith('.') && !spec.startsWith('/')) return null; // package
    const base = spec.startsWith('/') ? join(ROOT, spec) : resolve(dirname(from), spec);
    const candidates = [base, `${base}.ts`, `${base}.json`, join(base, 'index.ts')];
    for (const c of candidates) {
        if (existsSync(c) && statSync(c).isFile()) return c;
    }
    return null;
}

function importsOf(file: string): string[] {
    const text = readFileSync(file, 'utf8');
    const specs: string[] = [];
    for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)\s+(type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]/g)) {
        if (m[1]) continue; // `import type` is erased at runtime: a type dependency is not a tier
        specs.push(m[2]!);
    }
    for (const m of text.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)) specs.push(m[1]!);
    for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1]!);
    return specs;
}

/**
 * SDK methods that route on the engine export. The SDK module itself is a boundary (every program
 * imports it), so these calls are what actually makes a program T1 — grep for them by name.
 */
const T1_SDK_CALLS = [/\bsdk\.findPath\(/g, /\bsdk\.findRoute\(/g, /\bsdk\.getCollision\(/g];

function t1SdkCalls(file: string): string[] {
    const text = stripComments(readFileSync(file, 'utf8'));
    const hits: string[] = [];
    for (const re of T1_SDK_CALLS) for (const m of text.matchAll(re)) hits.push(m[0].replace(/[\s(]/g, ''));
    return [...new Set(hits)];
}

/** Remove comments without touching string contents, so doc examples are not read as code. */
function stripComments(text: string): string {
    let out = '';
    let i = 0;
    let quote: string | null = null;
    while (i < text.length) {
        const ch = text[i]!;
        const next = text[i + 1];
        if (quote) {
            out += ch;
            if (ch === '\\') {
                out += next ?? '';
                i += 2;
                continue;
            }
            if (ch === quote) quote = null;
            i++;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < text.length && text[i] !== '\n') i++;
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
            i += 2;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') quote = ch;
        out += ch;
        i++;
    }
    return out;
}

function cheatsOf(file: string): string[] {
    const text = stripComments(readFileSync(file, 'utf8'));
    const hits: string[] = [];
    for (const m of text.matchAll(/['"`](::[a-z]+[^'"`]*)['"`]/g)) hits.push(m[1]!);
    return [...new Set(hits)];
}

function check(entry: string): Program {
    const reasons = new Set<string>();
    const cheats = new Set<string>();
    let usesHarness = false;
    const seen = new Set<string>();
    const queue = [resolve(entry)];

    while (queue.length) {
        const file = queue.pop()!;
        const id = rel(file);
        if (seen.has(id)) continue;
        seen.add(id);

        const priv = PRIVILEGED.find(p => p.id === id);
        if (priv && id !== rel(resolve(entry))) reasons.add(`${priv.id} — ${priv.why}`);

        if (!CHEAT_ALLOWED.has(id)) for (const c of cheatsOf(file)) cheats.add(`${c}  (${id})`);
        for (const c of t1SdkCalls(file)) cheats.add(`${c}()  (${id}) — routes on the engine export`);

        if (BOUNDARIES.has(id)) {
            usesHarness = true;
            continue; // boundary: see the header
        }
        for (const spec of importsOf(file)) {
            const target = resolveSpecifier(file, spec);
            if (target) queue.push(target);
        }
    }

    return {
        file: rel(resolve(entry)),
        tier: reasons.size || cheats.size ? 't1' : 't2',
        reasons: [...reasons],
        cheats: [...cheats],
        harness: usesHarness,
    };
}

if (import.meta.main) {
    const args = process.argv.slice(2);
    const json = args.includes('--json');
    const explicit = args.filter(a => !a.startsWith('--'));

    const entries = explicit.length
        ? explicit
        : readdirSync(join(ROOT, 'bots', '_template'))
              .filter(f => f.endsWith('.ts') && !f.startsWith('quest-lib') && f !== 'tier-guard.ts')
              .map(f => join(ROOT, 'bots', '_template', f));

    const programs = entries.map(e => check(e));
    const t2 = programs.filter(p => p.tier === 't2');
    const t1 = programs.filter(p => p.tier === 't1');

    if (json) {
        console.log(JSON.stringify({ programs, summary: { t2: t2.length, t1: t1.length } }, null, 2));
        process.exit(0);
    }

    for (const p of programs.sort((a, b) => a.tier.localeCompare(b.tier) || a.file.localeCompare(b.file))) {
        const badge = p.tier.toUpperCase();
        console.log(`${badge}  ${p.file}`);
        for (const r of p.reasons) console.log(`      needs: ${r}`);
        for (const c of p.cheats) console.log(`      cheat: ${c}`);
    }
    console.log(`\n${t2.length} program(s) at T2, ${t1.length} at T1` +
        (programs.some(p => p.harness) ? ' (all of them run through the T1 harness, sdk/runner.ts)' : ''));
}
