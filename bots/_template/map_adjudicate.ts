declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { here, recentMessages } from './quest-lib';

// Which map is right — the client's or the engine's? (T2 epic #43, item 1)
//
//   bash scripts/batch.sh <bot> map_adjudicate.ts
//   ADJ_FROM=3205,3201 ADJ_TO=3205,3202 bash scripts/batch.sh <bot> map_adjudicate.ts
//
// `scripts/cache-collision.ts` measures that the client-built collision and the engine's
// `/api/exportCollision` disagree in and around Lumbridge. That comparison cannot say which side is
// wrong, because both are just decodes of the same content. This asks the only authority there is:
// the game server.
//
// The trick is `openTiles` (built for #39/#40): declaring the two tiles open zeroes their flags in
// the client's *own* collision, so the client's BFS will plan a step it would otherwise refuse. The
// MOVE packet then goes to the server, and the server validates it against its collision — the same
// export we route on. So:
//
//   player crosses  -> the server agrees the edge is open -> the EXPORT is right, the client map
//                      under-reports (bots could be refusing reachable ground)
//   player stops    -> the server also blocks it -> the CLIENT is right, the export over-reports
//                      (bots plan routes the client refuses: the "can't reach that!" family)
//
// Note this only adjudicates *walk* bits; the same question about locs (can I interact) is separate.

const FROM = (process.env.ADJ_FROM ?? '3205,3201').split(',').map(Number) as [number, number];
const TO = (process.env.ADJ_TO ?? '3205,3202').split(',').map(Number) as [number, number];

await runScript(async ({ bot, sdk }) => {
    const say = (s: string) => console.log('[adj] ' + s);
    const pos = () => here(sdk);

    say('start ' + JSON.stringify({ pos: pos(), from: FROM, to: TO }));

    // Stand on the near tile, normally. If the client refuses this, the pair is not a clean test
    // (the from tile itself is contested) and the run says so rather than guessing.
    const approach = await bot.walkTo(FROM[0], FROM[1], 0, { timeout: 60_000 }).catch((e: Error) => ({ success: false, message: e.message }));
    await sdk.waitForTicks(2).catch(() => null);
    const at = pos();
    say('approach ' + JSON.stringify({ ok: (approach as any)?.success, pos: at }));
    if (at.x !== FROM[0] || at.z !== FROM[1]) {
        say('RESULT INCONCLUSIVE — could not stand on (' + FROM.join(',') + ')');
        await sdk.sendClickComponent(2458).catch(() => null);
        return;
    }

    // 1. the client's own answer, undeclared
    const plain = await sdk.sendWalk(TO[0], TO[1], false).catch((e: Error) => ({ success: false, message: e.message } as any));
    await sdk.waitForTicks(4).catch(() => null);
    const afterPlain = pos();
    say('plain walk ' + JSON.stringify({ ok: (plain as any)?.success, msg: (plain as any)?.message, pos: afterPlain }));

    // 2. declared open on both ends, so the client plans the step and the server decides
    const declared = await sdk.sendWalk(TO[0], TO[1], false, [FROM, TO]).catch((e: Error) => ({ success: false, message: e.message } as any));
    let crossed = false;
    for (let t = 0; t < 12 && !crossed; t++) {
        await sdk.waitForTicks(1).catch(() => null);
        const now = pos();
        crossed = now.x === TO[0] && now.z === TO[1];
    }
    const end = pos();
    say('declared walk ' + JSON.stringify({ ok: (declared as any)?.success, msg: (declared as any)?.message, pos: end, crossed }));

    say('RESULT ' + JSON.stringify({
        from: FROM,
        to: TO,
        clientPlansItUnaided: !!(plain as any)?.success && ((afterPlain.x === TO[0] && afterPlain.z === TO[1]) || (afterPlain.x !== FROM[0] || afterPlain.z !== FROM[1])),
        serverAcceptedTheStep: crossed,
        verdict: crossed
            ? 'export right, client map under-reports this edge'
            : 'client and server both refuse: export over-reports this edge',
        msgs: recentMessages(sdk, 4)
    }));

    await sdk.sendClickComponent(2458).catch(() => null);
});
