declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

// Harness throughput probe: how much action+state traffic one bot can push, and how that
// degrades as bots are added. This measures the stack (script -> gateway -> lite client ->
// engine -> fanout back), NOT game progress: it walks two adjacent tiles back and forth,
// which no monster interrupts and no other bot competes for.
//
//   DURATION_MS=20000 bash scripts/batch.sh <bot> throughput.ts
//
// Why this exists: a woodcutting fleet conflates three things - the box's capacity, tree
// contention, and combat. This isolates the first: if actions/sec per bot stays flat as N
// grows, the limit is elsewhere (the game, not the harness).

const DURATION_MS = Number(process.env.DURATION_MS ?? process.env.WOODCUT_MS ?? 20_000);
const SPOT = { x: Number(process.env.PROBE_X ?? 3193), z: Number(process.env.PROBE_Z ?? 3226) };
// Paced (default) waits a tick between actions, which measures the turn-around a real
// decision loop gets. PACE=0 dispatches as fast as the stack accepts them, which measures
// the ceiling rather than the useful rate.
const PACE = process.env.PACE !== '0';

await runScript(async ({ bot, sdk }) => {
    const start = Date.now();
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');
    const lifeId0 = s0.player?.lifeId;
    const tick0 = s0.tick;

    // Get into position first; the probe timing starts after we are there.
    const walk = await bot.walkTo(SPOT.x, SPOT.z, 1, { timeout: 30_000 });
    if (!walk.success) throw new Error(`cannot reach probe spot (${SPOT.x},${SPOT.z}): ${walk.message}`);

    let dispatched = 0;
    let observed = 0;
    let flips = 0;
    const t0 = Date.now();

    while (Date.now() - t0 < DURATION_MS) {
        const s = sdk.getState();
        if (!s?.inGame) throw new Error('lost game session');
        if (s.player?.lifeId !== lifeId0) throw new Error('died during probe');

        const target = flips % 2 === 0 ? { x: SPOT.x + 1, z: SPOT.z } : { x: SPOT.x, z: SPOT.z };
        const res = await sdk.sendWalk(target.x, target.z);
        dispatched++;
        if (res.success) observed++;
        flips++;
        if (PACE) await sdk.waitForTicks(1);
    }

    const elapsed = Date.now() - t0;
    const end = sdk.getState();
    const summary = {
        elapsedMs: elapsed,
        dispatched,
        accepted: observed,
        perSecond: Number((dispatched / (elapsed / 1000)).toFixed(2)),
        ticksObserved: (end?.tick ?? tick0) - tick0,
        ticksPerSecond: Number((((end?.tick ?? tick0) - tick0) / (elapsed / 1000)).toFixed(2)),
        pos: [end?.player?.worldX, end?.player?.worldZ],
        hp: end?.player ? `${end.player.hp}/${end.player.maxHp}` : null,
        gateway: process.env.GATEWAY_URL ?? 'local',
    };
    console.log('[throughput] ' + JSON.stringify(summary));

    const logout = await sdk.sendClickComponent(2458);
    console.log('[throughput] logout: ' + JSON.stringify(logout));
    if (!(dispatched > 0)) throw new Error('no actions dispatched');
    return summary;
}, { timeout: DURATION_MS + 120_000 });
