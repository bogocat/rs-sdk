// The tier guard (docs/DIRECTIVE.md §6.2).
//
// The directive's claim is only a measurement if it can fail, so these tests pin the two ways it
// must bite: a staff command at T2 throws instead of teleporting, and ordinary chat and ordinary
// packets still work. The static half — an import of `server/content/**` or the engine's collision
// export — is `scripts/tier-check.ts`, which is checked against real programs below.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..', '..');

/** Load the module with a given RS_TIER, since TIER is read at import time. */
async function withTier<T>(tier: string, fn: (m: typeof import('../../bots/_template/tier')) => Promise<T>): Promise<T> {
    process.env.RS_TIER = tier;
    const mod = await import(`../../bots/_template/tier?tier=${tier}`);
    return fn(mod as typeof import('../../bots/_template/tier'));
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

        // `waterfall.ts` places things by the content-derived index.
        const waterfall = run('bots/_template/waterfall.ts');
        expect(waterfall.tier).toBe('t1');
        expect(waterfall.reasons.join('\n')).toMatch(/world-index/);
        // …but not for the router's sake any more: the collision seam (docs/DIRECTIVE.md) took
        // `scripts/lib/route.ts` off the privileged list, and the export moved behind its own module.
        expect(waterfall.reasons.join('\n')).not.toMatch(/lib\/route|collision-data|pathfinding/);
    }, 30_000);

    test('quest programs are T1 today, and only for the world index — that is the remaining backlog', async () => {
        const { execFileSync } = await import('child_process');
        const out = JSON.parse(execFileSync('bun', ['scripts/tier-check.ts', '--json'], { cwd: ROOT, encoding: 'utf8' }));
        const quests = out.programs.filter((p: any) => /quest_/.test(p.file));
        expect(quests.length).toBeGreaterThan(0);
        for (const q of quests) expect(q.tier).toBe('t1');

        const why = new Set<string>();
        for (const q of quests) for (const r of q.reasons) why.add(r.split(' — ')[0]!);
        // Exactly two modules, and they are the same one twice: `hostiles.ts` reads `world-index.ts`.
        expect([...why].sort()).toEqual(['scripts/lib/hostiles.ts', 'scripts/world-index.ts']);
    }, 30_000);
});
