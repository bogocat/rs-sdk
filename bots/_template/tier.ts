// Tier guard (docs/DIRECTIVE.md).
//
//   RS_TIER=t2 bash scripts/batch.sh <bot> quest_cooks.ts
//
// The directive says a capability counts at the lowest tier it claims, and a claim that cannot fail
// is not a measurement. `scripts/tier-check.ts` is the static half (an import of `server/content/**`
// or the engine's collision export is a borrowed fact). This is the runtime half: the places where a
// program would *resolve* something with staff help instead of playing the game.
//
// Default is T1 — the lab — so nothing changes for existing programs. `RS_TIER=t2` (or `t3`) makes
// the privileged paths throw instead of quietly working, which is what turns "we think this is
// portable" into a test.
//
// What this deliberately does NOT do: hide state that our server publishes. Inventory, dialog, chat,
// the quest journal, positions and nearby entities are packet-derived in `lite/` and a RuneLite-shaped
// plugin can feed the same shape, so they are T2 already. The guard only covers the three things a
// client on someone else's machine cannot have: staff commands, our collision export, and our
// content files.

declare const process: { env: Record<string, string | undefined> };

export type Tier = 't1' | 't2' | 't3';

/** The tier this process is allowed to assume. Set `RS_TIER=t2` to forbid T1 shortcuts. */
export const TIER: Tier = (() => {
    const raw = (process.env.RS_TIER ?? 't1').toLowerCase();
    return raw === 't2' || raw === 't3' ? raw : 't1';
})();

export const isT1 = (): boolean => TIER === 't1';

/** True when the run may not use anything the lab provides. */
export const isPortable = (): boolean => TIER !== 't1';

/**
 * Assert a capability this program is about to use is allowed at the current tier.
 *
 * Call it at the point of the assumption, not at the top of the file: the stack trace then names
 * the line that actually needed `::tele` / the collision export / `world-index`, which is the T2
 * backlog entry.
 */
export function requireT1(what: string): void {
    if (isT1()) return;
    throw new Error(
        `[tier] ${what} is T1-only, and this run is ${TIER.toUpperCase()} ` +
            `(no staff commands, no server content files, no engine collision export). ` +
            `Either build the portable path or run it with RS_TIER=t1 as a lab session.`
    );
}

/** A `sdk.say` that refuses staff commands unless the tier allows them. Does not block ordinary chat. */
export async function say(sdk: { say(text: string): Promise<unknown> }, text: string): Promise<unknown> {
    if (text.startsWith('::')) requireT1(`the staff command "${text.split(' ')[0]}"`);
    return sdk.say(text);
}

/**
 * Wrap an SDK so `say('::...')` throws outside T1 while everything else passes through.
 *
 * Used by `runScript` callers that want the guard without threading `say()` through their code.
 * Note it wraps only the cheat channel: `sendInteractLoc` and friends are the same packets any
 * client writes, so they are not the portability problem.
 */
export function guardSdk<T extends object>(sdk: T): T {
    if (isT1()) return sdk;
    const wrapped = Object.create(sdk) as T;
    const original = (sdk as any).say;
    if (typeof original === 'function') {
        Object.defineProperty(wrapped, 'say', {
            value: async (text: string) => {
                if (typeof text === 'string' && text.startsWith('::')) requireT1(`the staff command "${text.split(' ')[0]}"`);
                return original.call(sdk, text);
            },
            enumerable: false,
            configurable: true,
        });
    }
    return wrapped;
}

/** One line for a log/trace so a session records which tier it actually ran at. */
export function tierBanner(): string {
    return `[tier] ${TIER.toUpperCase()}` + (isT1() ? ' (lab: staff + server files allowed)' : ' (portable: no staff, no server files, no exported collision)');
}

/**
 * Install the routing map this tier is allowed to use (T2 epic #43).
 *
 * T1 gets the engine export (exact, fast, this-server-only). T2/T3 build the client's map from the
 * public cache — `near` should be wherever the bot is, because a client only has collision for the
 * area it has loaded. The imports are dynamic on purpose: `tier.ts` is policy, and a static import of
 * the export would claim every program that asks "which map?" is itself T1.
 */
export async function installCollision(opts: {
    /** `http://host:port` the client would fetch from. T2/T3 only. */
    origin?: string;
    /** Tile the client map should cover. T2/T3 only. Defaults to the player's tile. */
    near?: { x: number; z: number };
    versionlistCrc?: number;
} = {}): Promise<{ id: string; tier: string }> {
    const route = (await import('../../scripts/lib/route' as string)) as any;
    if (TIER === 't1') {
        await route.selectExportCollision();
        return { id: 'export', tier: 't1' };
    }
    const { useClientCollision } = (await import('../../scripts/lib/collision-client' as string)) as any;
    if (!opts.origin) throw new Error(`[tier] ${TIER.toUpperCase()} needs an origin (the server the client fetches from)`);
    if (!opts.near) throw new Error(`[tier] ${TIER.toUpperCase()} needs the tile the client map should cover`);
    const provider = await useClientCollision({ origin: opts.origin, near: opts.near, versionlistCrc: opts.versionlistCrc, quiet: true });
    return { id: provider.id, tier: provider.tier };
}

/**
 * Send a staff command, guarded.
 *
 * The `::` prefix is built here and nowhere else in `bots/`, so `scripts/tier-check.ts` can keep
 * treating a `::` literal as "this program ships a staff command" — a file that merely *calls* this
 * one is not claiming a resolution step, it is asking for a lab tool that will throw at T2.
 */
export async function staffCommand(
    sdk: { say(text: string): Promise<unknown> },
    command: string,
    args?: string
): Promise<unknown> {
    requireT1(`the staff command ::${command}`);
    return sdk.say(`::${command}${args ? ` ${args}` : ''}`);
}
