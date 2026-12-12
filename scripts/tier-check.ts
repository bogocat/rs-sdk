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
//   - it scans for the two *placement* shapes that work at T1 and silently do nothing at T2
//     (`docs/DIRECTIVE.md` §4b, rules 1 and 2). An import graph can be clean while the program
//     still asks the index for a row the portable source cannot have, so this needs its own pass:
//     `placed('obj'|'npc', ...)` (a client cache has no spawn table) and a case-sensitive or
//     debug-name pattern (`/^shutghostcoffin$/` matches the server's `pack/*.pack`, not the
//     client's "Coffin").

import { readdirSync, readFileSync, existsSync, statSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';

const ROOT = join(import.meta.dir, '..');

/** Modules whose *knowledge* comes from this server rather than from a client. */
const PRIVILEGED: Array<{ id: string; why: string }> = [
    { id: 'scripts/lib/world-index-content.ts', why: 'reads server/content/** (loc/NPC/obj placements, configs)' },
    { id: 'scripts/lib/hostiles.ts', why: 'prefers NPC huntmode/huntrange from server content (T2 falls back to observed attacks, so this stays flagged until a T2 program has run on the observation path)' },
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
    /** Findings from the portable-placement pass (§4b rules 1 and 2). Each makes a program T1. */
    placements: string[];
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

const RULE_SPAWN_TABLE =
    'a client cache has no ground-item or NPC spawn table — take the coordinate from a prior and the entity from observation';
const RULE_DEBUG_NAME =
    'debug-name shape, which exists only in the server\'s pack/*.pack — the client index carries display names ("Coffin", "Ladder")';
const RULE_CASE =
    'case-sensitive pattern — display names are Capitalised ("Coffin") and a server debug name ("shutghostcoffin") is not in a client index at all';

function lineOf(text: string, index: number): number {
    let line = 1;
    for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line++;
    return line;
}

/**
 * The placement shapes that pass the import check and still cannot run at T2.
 *
 * Both were found by running programs at T2 (issue #45): `placed('obj', /^ghostskull$/)` has no row
 * to match, and `/^shutghostcoffin$/` is a server-side debug name. A pattern passed as a variable
 * (`placed('loc', lever.name, ...)`) is not inspectable here and is deliberately not flagged —
 * `quest_ernest.ts` passes display-name RegExps that way and is portable.
 */
function placementsOf(file: string): string[] {
    const text = stripComments(readFileSync(file, 'utf8'));
    const hits = new Set<string>();

    // 1. `placed('obj', ...)` / `findPlaced({ type: 'npc', ... })`
    for (const m of text.matchAll(/\b(?:placed|findPlaced)\s*\(\s*(?:['"](loc|npc|obj)['"]|\{[^}]*?\btype\s*:\s*['"](loc|npc|obj)['"])/g)) {
        const type = m[1] ?? m[2]!;
        if (type === 'loc') continue;
        hits.add(`line ${lineOf(text, m.index!)}: ${m[0].replace(/\s+/g, ' ')}…) — ${type}: ${RULE_SPAWN_TABLE}`);
    }

    // 2. a literal pattern: debug name, or case-sensitive against a Capitalised display name.
    for (const m of text.matchAll(/\bplaced\s*\(\s*['"](?:loc|npc|obj)['"]\s*,\s*(\/(?:\\\/|[^\/\n])*\/[a-z]*)/g)) {
        const literal = m[1]!;
        const end = literal.lastIndexOf('/');
        const source = literal.slice(1, end);
        const flags = literal.slice(end + 1);
        const at = `line ${lineOf(text, m.index!)}: placed(…, ${literal})`;
        if (source.includes('_')) hits.add(`${at} — ${RULE_DEBUG_NAME}`);
        else if (!flags.includes('i')) hits.add(`${at} — ${RULE_CASE}`);
    }

    return [...hits];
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
    const placements = new Set<string>();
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
        for (const p of placementsOf(file)) placements.add(`${p}  (${id})`);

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
        tier: reasons.size || cheats.size || placements.size ? 't1' : 't2',
        reasons: [...reasons],
        cheats: [...cheats],
        placements: [...placements],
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
        for (const s of p.placements) console.log(`      breaks: ${s}`);
    }
    const placed = programs.filter(p => p.placements.length > 0);
    console.log(`\n${t2.length} program(s) at T2, ${t1.length} at T1` +
        `, ${placed.length} blocked on a placement (obj/npc row or a debug-name/case-sensitive pattern)` +
        (programs.some(p => p.harness) ? ' (all of them run through the T1 harness, sdk/runner.ts)' : ''));
}
