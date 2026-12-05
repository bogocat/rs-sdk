declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

// Staircase probe: why does a Climb-up dispatch report success and change nothing? (#40)
//
//   RS_BOT_ENV=bots/<bot>/bot.local.env bash scripts/batch.sh <bot> stairs_probe.ts
//
// The question `ensureFloor` could not answer is *which* of three refusals happened, and
// `success: true` cannot tell them apart:
//
//   1. the client never routed and the op still went out   -> result.routed === false
//   2. the client sent it and the server discarded the op   -> opRejectedCount moves
//   3. the client sent it, the server ran the handler, and the handler did nothing
//                                                           -> neither, no message
//
// So this walks to a specific tile, waits for the walk to actually finish (published
// position, not the dispatch's own promise), then dispatches and reads *three* oracles:
// the result (routed/warning), the opRejectedCount cursor, and the game messages. Then it
// repeats from every tile of the loc's footprint ring, because a 2x2 loc's own tiles are
// blocked and the operable side is not necessarily the one we guessed.
//
// STAIR_X/STAIR_Z select the target; defaults to the Draynor Manor spiral stairs.

const STAIR_X = Number(process.env.STAIR_X ?? 3104);
const STAIR_Z = Number(process.env.STAIR_Z ?? 3362);
const WANT_FLOOR = Number(process.env.STAIR_LEVEL ?? 1);
const OP_NAME = process.env.STAIR_OP ?? 'climb-up';

type Attempt = {
    from: { x: number; z: number; level: number };
    op: number;
    ok: boolean | undefined;
    routed: boolean | undefined;
    warning: string | undefined;
    message: string | undefined;
    rejected: number;
    level: number;
    moved: boolean;
    msgs: string[];
};

await runScript(async ({ bot, sdk }) => {
    const say = (s: string) => console.log(`[stairs] ${s}`);
    const pos = () => {
        const p = sdk.getState()?.player;
        return { x: p?.worldX ?? -1, z: p?.worldZ ?? -1, level: p?.level ?? -1 };
    };
    const rejected = () => sdk.getState()?.opFeedback?.opRejectedCount ?? -1;
    const messages = () => (sdk.getState()?.gameMessages ?? []).slice(-4).map((m: any) => m.text ?? String(m));

    await bot.dismissBlockingUI();
    const here = pos();
    say(`start at (${here.x},${here.z}) L${here.level} want L${WANT_FLOOR}`);

    // The live loc, if the client publishes it: its id and footprint are the ground truth.
    const live: any = sdk.findNearbyLoc(/stair/i);
    say('live loc ' + JSON.stringify(live
        ? { name: live.name, x: live.x, z: live.z, id: live.id, ops: (live.optionsWithIndex ?? []).map((o: any) => o.text) }
        : null));

    // Footprint: the spiral stairs are 2x2 (stairs.loc `[spiralstairs]` width=2 length=2),
    // so two of the eight tiles around the index coord are the loc itself and cannot be
    // stood on. Getting this wrong is what made the eight-neighbour retry miss.
    const width = 2;
    const length = 2;
    const opIndex = (live?.optionsWithIndex ?? []).findIndex((o: any) => new RegExp(OP_NAME, 'i').test(o.text));
    const op = opIndex >= 0 ? opIndex + 1 : 1;
    const locId = live?.id ?? 1738;
    say(`dispatch id=${locId} op=${op} (${OP_NAME})`);

    // Candidate standing tiles: the ring around the footprint, which excludes the loc's
    // own (blocked) tiles. Sorted so the west/south sides are tried first - the side the
    // loc's model faces is usually where the approach exists.
    const ring: Array<{ x: number; z: number }> = [];
    for (let dz = -1; dz <= length; dz++) {
        for (let dx = -1; dx <= width; dx++) {
            const inside = dx >= 0 && dx < width && dz >= 0 && dz < length;
            if (inside) continue;
            ring.push({ x: STAIR_X + dx, z: STAIR_Z + dz });
        }
    }

    const attempts: Attempt[] = [];
    for (const spot of ring) {
        const before = rejected();
        const jumped = await bot.walkTo(spot.x, spot.z, 0).catch((e: Error) => ({ success: false, message: e.message }));
        await sdk.waitForTicks(2).catch(() => null);
        const arrived = pos();
        const onSpot = arrived.x === spot.x && arrived.z === spot.z;
        if (!onSpot) {
            say(`(${spot.x},${spot.z}) not reachable (walk ${JSON.stringify((jumped as any)?.success)}); at (${arrived.x},${arrived.z})`);
            continue;
        }
        if (arrived.level !== WANT_FLOOR) {
            say(`(${spot.x},${spot.z}) arrived on L${arrived.level}, not L${WANT_FLOOR}`);
            continue;
        }

        const res = await sdk.sendInteractLoc(STAIR_X, STAIR_Z, locId, op).catch((e: Error) => ({ success: false, message: e.message } as any));
        await sdk.waitForTicks(4).catch(() => null);
        const after = pos();
        const attempt: Attempt = {
            from: arrived,
            op,
            ok: res?.success,
            routed: (res as any)?.routed,
            warning: (res as any)?.warning,
            message: (res as any)?.message,
            rejected: rejected() - before,
            level: after.level,
            moved: after.x !== arrived.x || after.z !== arrived.z,
            msgs: messages()
        };
        attempts.push(attempt);
        say(`(${spot.x},${spot.z}) -> ${JSON.stringify(attempt)}`);
        if (after.level !== WANT_FLOOR) break;
    }

    const worked = attempts.find(a => a.level !== WANT_FLOOR);
    say('verdict ' + JSON.stringify({
        attempts: attempts.length,
        climbedFrom: worked ? worked.from : null,
        refusalShape: worked ? null : {
            unrouted: attempts.filter(a => a.routed === false).length,
            rejected: attempts.reduce((n, a) => n + a.rejected, 0),
            withMessages: attempts.filter(a => a.msgs.length > 0).length
        },
        now: pos()
    }));

    await sdk.sendClickComponent(2458).catch(() => null);
});
