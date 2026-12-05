declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { changeFloor, hasItem, here, recentMessages, talkPath, walkRoute } from './quest-lib';

// Urhney probe: why does the "I've lost the amulet." branch never reach its `inv_add`? (#38)
//
//   RS_BOT_ENV=bots/<bot>/bot.local.env bash scripts/batch.sh <bot> urhney_probe.ts
//
// The issue's trace shows the choice being made, then a run of "Click here to continue" pages, then
// no amulet and no message. Two very different causes produce that shape, and a fixed number of
// clicks cannot tell them apart:
//
//   a) the client sends RESUME and the pages advance, but the server script aborts part-way
//      -> the page identity (pageId) CHANGES each step, messages appear, then the dialog just ends;
//   b) the client refuses/loses the RESUME and the same page is re-clicked forever
//      -> the pageId is the SAME every step, and no new messages arrive.
//
// So this logs the page identity, the options, the message delta and the inventory every step, and
// stops when the dialog closes. `URHNEY_LOST=1` (default) takes the lost-amulet branch; set
// URHNEY_OPTION to pick another option by substring.

const URHNEY = { x: 3234, z: 3154 };
const OPTION = process.env.URHNEY_OPTION ?? "I've lost the amulet.";

await runScript(async ({ bot, sdk }) => {
    const say = (s: string) => console.log('[urhney] ' + s);
    const state = () => sdk.getState();
    const dlg = () => state()?.dialog;
    const rejected = () => state()?.opFeedback?.opRejectedCount ?? -1;

    await bot.dismissBlockingUI();
    say('start ' + JSON.stringify({ pos: here(sdk), amulet: hasItem(sdk, /ghostspeak/i), rejected: rejected() }));

    // Getting there: the probes run on accounts parked wherever the last quest left them (Draynor
    // Manor L2, usually), and walkRoute does not change floors. A staff `::tele` is the shortest
    // honest way to reach the NPC for a *diagnostic* - it does not touch the quest state.
    if (process.env.URHNEY_TELE === '1') {
        const coord = `0,${Math.floor((URHNEY.x - 4) / 64)},${Math.floor(URHNEY.z / 64)},${(URHNEY.x - 4) % 64},${URHNEY.z % 64}`;
        await sdk.say('::tele ' + coord).catch(() => null);
        await sdk.waitForTicks(4).catch(() => null);
        say('tele ' + coord + ' -> ' + JSON.stringify(here(sdk)));
    }

    // Accounts park wherever the last quest left them (Draynor Manor L2 after Ernest), and
    // `walkRoute` does not change floors: descend first, with the same reach-rule logic everything
    // else uses.
    if (here(sdk).level > 0) {
        await changeFloor(bot, sdk, 0).then(t => say('descended to ' + JSON.stringify(t))).catch((e: Error) => say('descend failed: ' + e.message));
    }
    const walked = await walkRoute(bot, sdk, { x: URHNEY.x, z: URHNEY.z }, { radius: 900 }).catch((e: Error) => ({ ok: false, message: e.message } as any));
    say('walk ' + JSON.stringify({ ok: walked?.ok, pos: here(sdk) }));

    // URHNEY_MODE=talkpath runs the *program's* helper instead of the per-page loop, so the two can
    // be compared on the same account and the same server tick.
    if ((process.env.URHNEY_MODE ?? '') === 'talkpath') {
        const t = await talkPath(bot, sdk, /father urhney/i, [/lost the amulet/i]).catch((e: Error) => ({ ok: false, taken: [], unmatched: [[e.message]] }));
        await sdk.waitForTicks(3).catch(() => null);
        say('talkPath ' + JSON.stringify(t));
        say('after talkPath ' + JSON.stringify({ amulet: hasItem(sdk, /ghostspeak/i), inventory: (sdk.getState()?.inventory ?? []).map((i: any) => i.name) }));
        await sdk.sendClickComponent(2458).catch(() => null);
        return;
    }

    // Porcelain: it walks into range first, then dispatches. A raw `sendInteractNpc` from outside
    // dialogue range is discarded by the server with no message (`rejected` ticks up, nothing else),
    // which is a different silent failure and not the one this probe is for.
    const talk = await bot.talkTo(/father urhney/i).catch((e: Error) => ({ success: false, message: e.message } as any));
    say('talk ' + JSON.stringify({ ok: (talk as any)?.success, msg: (talk as any)?.message, pos: here(sdk) }));
    for (let t = 0; t < 15 && !dlg()?.isOpen; t++) await sdk.waitForTicks(1).catch(() => null);
    say('dialog open ' + JSON.stringify({ open: !!dlg()?.isOpen, options: (dlg()?.options ?? []).map(o => o.text) }));

    let lastPage: string | undefined;
    let lastMsgCount = 0;
    for (let step = 0; step < 40; step++) {
        await sdk.waitForTicks(2).catch(() => null);
        const d = dlg();
        const msgs = recentMessages(sdk, 4);
        const newMsgs = msgs.filter(m => !m.startsWith('Welcome'));
        const amulet = hasItem(sdk, /ghostspeak/i);
        if (!d?.isOpen) {
            say(`step ${step}: dialog closed  amulet=${amulet} rejected=${rejected()} msgs=${JSON.stringify(newMsgs)}`);
            break;
        }
        const options = (d.options ?? []).map(o => o.text);
        const repeated = d.pageId === lastPage;
        say(`step ${step}: page=${d.pageId ?? '-'}${repeated ? ' (SAME)' : ''} wait=${d.isWaiting} ` +
            `amulet=${amulet} rejected=${rejected()} options=${JSON.stringify(options)}` +
            `${newMsgs.length !== lastMsgCount ? ` msgs=${JSON.stringify(newMsgs.slice(-2))}` : ''}`);
        lastPage = d.pageId;
        lastMsgCount = newMsgs.length;

        const target = options.find(t => t.toLowerCase().includes(OPTION.toLowerCase()));
        if (target) {
            const r = await (sdk as any).clickDialogByText(new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))
                .catch((e: Error) => ({ success: false, message: e.message }));
            say(`  click ${JSON.stringify(target)} -> ${JSON.stringify({ ok: (r as any)?.success, msg: (r as any)?.message })}`);
        } else {
            const r = await sdk.sendClickDialog(0).catch((e: Error) => ({ success: false, message: e.message } as any));
            say(`  continue -> ${JSON.stringify({ ok: (r as any)?.success, msg: (r as any)?.message })}`);
        }
    }

    say('final ' + JSON.stringify({
        amulet: hasItem(sdk, /ghostspeak/i),
        inventory: (state()?.inventory ?? []).map((i: any) => i.name),
        rejected: rejected(),
        msgs: recentMessages(sdk, 8),
        pos: here(sdk)
    }));

    await bot.closeInterface().catch(() => null);
    await sdk.sendClickComponent(2458).catch(() => null);
});
