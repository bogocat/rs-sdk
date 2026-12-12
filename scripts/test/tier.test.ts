// The tier guard (docs/DIRECTIVE.md §6.2).
//
// The directive's claim is only a measurement if it can fail, so these tests pin the two ways it
// must bite: a staff command at T2 throws instead of teleporting, and ordinary chat and ordinary
// packets still work. The static half — an import of `server/content/**` or the engine's collision
// export — is `scripts/tier-check.ts`, which is checked against real programs below.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..', '..');

/**
 * Load the module with a given RS_TIER, since TIER is read at import time.
 *
 * The env var is restored in a `finally`: bun runs every test file in one process, so leaving
 * `RS_TIER=t2` behind makes every later *child process* (e.g. `runner-lifecycle`'s fixtures, which
 * inherit `process.env`) take the portable path and fail with no origin. Caught the hard way.
 */
async function withTier<T>(tier: string, fn: (m: typeof import('../../bots/_template/tier')) => Promise<T>): Promise<T> {
    const previous = process.env.RS_TIER;
    process.env.RS_TIER = tier;
    try {
        const mod = await import(`../../bots/_template/tier?tier=${tier}`);
        return await fn(mod as typeof import('../../bots/_template/tier'));
    } finally {
        if (previous === undefined) delete process.env.RS_TIER;
        else process.env.RS_TIER = previous;
    }
}

describe('tier guard', () => {
    test('T1 is the default, so existing lab programs are unchanged', async () => {
        delete process.env.RS_TIER;
        const mod = await import('../../bots/_template/tier');
        expect(mod.TIER).toBe('t1');
        expect(() => mod.requireT1('anything')).not.toThrow();
    });

    test('a staff command throws at T2, and says which command and how to run it as a lab session', async () => {
        await withTier('t2', async (mod) => {
            expect(mod.isPortable()).toBe(true);
            expect(() => mod.requireT1('the ::tele unstick')).toThrow(/T1-only.*T2/s);
        });
    });

    test('saying a cheat at T2 throws; ordinary chat passes through', async () => {
        await withTier('t2', async (mod) => {
            const sent: string[] = [];
            const sdk = { say: async (t: string) => { sent.push(t); return { success: true }; } };
            await expect(mod.say(sdk, '::tele 0,39,54,15,7')).rejects.toThrow(/T1-only/);
            await mod.say(sdk, 'hello there');
            expect(sent).toEqual(['hello there']);
        });
    });

    test('guardSdk blocks the cheat channel only', async () => {
        await withTier('t2', async (mod) => {
            const sent: string[] = [];
            const inner = {
                say: async (t: string) => { sent.push(t); return true; },
                sendInteractLoc: async () => ({ success: true }),
            };
            const guarded = mod.guardSdk(inner);
            await expect(guarded.say('::getvar prieststart')).rejects.toThrow(/T1-only/);
            expect(await (guarded.sendInteractLoc as any)(2511, 3464, 2010, 1)).toEqual({ success: true });
            expect(sent).toEqual([]);
        });
    });
});

describe('tier-check (static): the leak is an import, so the check reads imports', () => {
    test('the same program reads differently depending on what it imports', async () => {
        const { execFileSync } = await import('child_process');
        const run = (file: string) =>
            JSON.parse(
                execFileSync('bun', ['scripts/tier-check.ts', '--json', file], { cwd: ROOT, encoding: 'utf8' })
            ).programs[0];

        // `probe.ts` is packets and journal only.
        const probe = run('bots/_template/probe.ts');
        expect(probe.tier).toBe('t2');

        // `waterfall.ts` used to be T1 through `world-index.ts` and `hostiles.ts`; the two seams
        // (collision, world index) plus the lazy danger field took both out of its import graph.
        const waterfall = run('bots/_template/waterfall.ts');
        expect(waterfall.reasons).toEqual([]);
        // A lab instrument still reads as T1, which is how the check stays falsifiable.
        const instrument = run('bots/_template/ledge_probe.ts');
        expect(instrument.tier).toBe('t1');
    }, 30_000);

    test('quest programs are T2 by import graph, and the four T1 programs are lab instruments', async () => {
        const { execFileSync } = await import('child_process');
        const out = JSON.parse(execFileSync('bun', ['scripts/tier-check.ts', '--json'], { cwd: ROOT, encoding: 'utf8' }));
        const quests = out.programs.filter((p: any) => /quest_/.test(p.file));
        expect(quests.length).toBeGreaterThan(0);
        // The router seam and the world-index seam took `server/content/**` and the collision export
        // out of the quest programs' import graphs; the danger field is now loaded lazily and skipped
        // at T2 (documented in quest-lib.walkRoute).
        for (const q of quests) expect(q.tier).toBe('t2');

        // Whatever is still T1 should be a lab instrument: a staff command, or the danger field.
        const t1 = out.programs.filter((p: any) => p.tier === 't1');
        expect(t1.map((p: any) => p.file.split('/').pop()).sort()).toEqual([
            'getvar_probe.ts',
            'ledge_probe.ts',
            'prayertest.ts',
            'urhney_probe.ts',
        ]);
    }, 30_000);

    test('waterfall.ts is T2 now too: nothing in it touches server content', async () => {
        const { execFileSync } = await import('child_process');
        const wf = JSON.parse(
            execFileSync('bun', ['scripts/tier-check.ts', '--json', 'bots/_template/waterfall.ts'], { cwd: ROOT, encoding: 'utf8' })
        ).programs[0];
        // It used to be T1 through world-index + hostiles; both are provider- or lazily-loaded now.
        expect(wf.tier).toBe('t2');
        expect(wf.reasons).toEqual([]);
    }, 30_000);

    test('no program is blocked on a placement the client cache cannot answer (issue #45)', async () => {
        const { execFileSync } = await import('child_process');
        const out = JSON.parse(execFileSync('bun', ['scripts/tier-check.ts', '--json'], { cwd: ROOT, encoding: 'utf8' }));
        // `placed('obj'|'npc')` and debug-name / case-sensitive patterns import cleanly and then do
        // nothing at T2, so the import pass alone cannot see them. This is the fleet-wide claim.
        expect(out.programs.flatMap((p: any) => p.placements)).toEqual([]);
    }, 30_000);
});

describe('tier-check (static): the placement pass fails a program that would be silent at T2', () => {
    // A fixture rather than a program, so the check stays falsifiable after #45 is fixed: if the
    // detectors stop firing, these tests go red even though every real program is clean.
    const fixture = (body: string) => {
        const dir = mkdtempSync(join(tmpdir(), 'rs-tier-'));
        const file = join(dir, 'program.ts');
        writeFileSync(file, body);
        return file;
    };

    test('an obj lookup and a debug-name pattern both make a program T1, with the line', async () => {
        const { execFileSync } = await import('child_process');
        const file = fixture(
            [
                "import { placed } from './quest-lib';",
                "const skull = placed('obj', /^ghostskull$/, { x: 3104, z: 9576 });",
                "const coffin = placed('loc', /^shutghostcoffin$/, { x: 3244, z: 3206 });",
            ].join('\n')
        );
        const p = JSON.parse(
            execFileSync('bun', ['scripts/tier-check.ts', '--json', file], { cwd: ROOT, encoding: 'utf8' })
        ).programs[0];
        expect(p.tier).toBe('t1');
        // The obj row and the pattern are two findings, and neither hides the other.
        expect(p.placements.join('\n')).toMatch(/line 2: placed\('obj'…\).*no ground-item or NPC spawn table/);
        expect(p.placements.join('\n')).toMatch(/line 3: placed\(…, \/\^shutghostcoffin\$\/\).*case-sensitive|debug-name/);
    }, 30_000);

    test('a display-name loc pattern with the i flag passes, which is the portable shape', async () => {
        const { execFileSync } = await import('child_process');
        const file = fixture(
            [
                "import { placed } from './quest-lib';",
                "const ladder = placed('loc', /^ladder$/i, { x: 3104, z: 3162 }, { level: 0, radius: 8 });",
                "const coffin = placed('loc', /^coffin$/i, { x: 3244, z: 3206 }, { level: 0 });",
            ].join('\n')
        );
        const p = JSON.parse(
            execFileSync('bun', ['scripts/tier-check.ts', '--json', file], { cwd: ROOT, encoding: 'utf8' })
        ).programs[0];
        expect(p.placements).toEqual([]);
    }, 30_000);
});
