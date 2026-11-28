// Instrument: what does the fletching dialog actually publish? (issue #4 batching)
//
//   DURATION_MS=15000 bash scripts/batch.sh <bot> fletch_probe.ts
//
// `bot.fletchLogs(product)` clicks the button that carries the product's *name*, which is the
// "make 1" button. The interface is documented to interleave Make X / Make 10 / Make 5 / <name>
// per product (sdk/action-quantity.ts:127), but the exact labels, indices and what happens after
// a quantity click are not recorded anywhere. This prints them, then tries one, then reports the
// xp and whether anything is left open.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

const KNIFE = /knife/i;
const LOGS = /logs$/i;

await runScript(async ({ bot, sdk }) => {
    // Source what is missing rather than requiring a prepared pack: chop a tree if we have no
    // logs (the same trick the real program uses).
    if (!sdk.findInventoryItem(LOGS)) {
        // Walk to a known tree cluster first: a depleted/contested tree reports "felled by
        // someone else" and the probe is not about woodcutting.
        await bot.walkTo(Number(process.env.CHOP_X ?? 3193), Number(process.env.CHOP_Z ?? 3226), 4, { timeout: 30_000 }).catch(() => null);
        let chopped = false;
        for (let attempt = 0; attempt < 4 && !chopped; attempt++) {
            const tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
            if (!tree) {
                await sdk.waitForTicks(10).catch(() => null);
                continue;
            }
            const chop = await bot.chopTree(tree);
            chopped = chop.success;
            if (!chopped) await sdk.waitForTicks(5).catch(() => null);
        }
        if (!chopped) throw new Error('could not chop a log after 4 attempts');
    }
    const knife = sdk.findInventoryItem(KNIFE);
    const logs = sdk.findInventoryItem(LOGS);
    if (!knife || !logs) throw new Error(`need a knife and logs (knife=${!!knife}, logs=${!!logs})`);

    const before = sdk.getSkill('Fletching')?.experience ?? 0;
    const send = await sdk.sendUseItemOnItem(knife.slot, logs.slot);
    console.log('[probe] use knife on logs: ' + JSON.stringify(send));

    await sdk.waitForCondition(s => s.dialog.isOpen || !!s.interface?.isOpen, 5000).catch(() => {});
    const st = sdk.getState();
    console.log('[probe] dialog open=' + st?.dialog?.isOpen + ' interface open=' + !!st?.interface?.isOpen);
    if (st?.dialog?.isOpen) {
        console.log('[probe] dialog options: ' + JSON.stringify(st.dialog.options.map(o => ({ index: o.index, text: o.text.trim() }))));
    }
    if (st?.interface?.isOpen) {
        console.log('[probe] interface options: ' + JSON.stringify(st.interface.options.map(o => ({ index: o.index, text: o.text.trim() }))));
    }

    // MAKE_X=1 clicks the group's "Make X" button instead. The client renders an
    // "Enter amount:" prompt for it (Client.ts:13936), but the server's ResumePauseButton message
    // carries no payload here and no client-input message exists among the modelled prot codes,
    // so a bot cannot supply the number -- this run is what proves or refutes that.
    const makeX = (process.env.MAKE_X ?? '') === '1';

    // Click the Make-10 button belonging to the first named product, and see what it does.
    const options = (st?.dialog?.isOpen ? st.dialog.options : st?.interface?.options ?? []).map(o => ({ index: o.index, text: o.text.trim() }));
    const productIdx = options.findIndex(o => o.text && !/^make (x|\d+)$/i.test(o.text) && !/continue/i.test(o.text));
    const make10 = productIdx >= 3 ? options[productIdx - 2] : undefined; // Make X, Make 10, Make 5, <name>
    const makeXBtn = productIdx >= 3 ? options[productIdx - 3] : undefined;
    console.log(`[probe] product=${JSON.stringify(options[productIdx])} make10-candidate=${JSON.stringify(make10)}`);

    if (makeX && !makeXBtn) console.log('[probe] MAKE_X=1 but no Make X button found in the group');
    if (st?.dialog?.isOpen && makeX && makeXBtn) {
        const click = await sdk.sendClickDialog(makeXBtn.index);
        console.log('[probe] clicked Make X (' + makeXBtn.text + '): ' + JSON.stringify(click));
        await sdk.waitForTicks(4).catch(() => null);
        const mid = sdk.getState();
        console.log('[probe] after Make X: dialogOpen=' + (mid?.dialog?.isOpen ?? false) + ' interfaceOpen=' + !!mid?.interface?.isOpen);
        // The prompt is the point: P_COUNTDIALOG opens a numeric entry the lite client tracks
        // (`lite/protocol/incoming.ts`), and `sendCountDialog` answers it (opcode 180).
        const want = Number(process.env.MAKE_X_COUNT ?? 0);
        if (want > 0) {
            const submit = await (sdk as any).sendCountDialog(want);
            console.log(`[probe] sendCountDialog(${want}): ` + JSON.stringify(submit));
        } else {
            console.log('[probe] MAKE_X_COUNT not set - the prompt stays open, which is why this looked like a dead button');
        }
    } else if (st?.dialog?.isOpen && make10) {
        const click = await sdk.sendClickDialog(make10.index);
        console.log('[probe] clicked make-10: ' + JSON.stringify(click));
    } else if (st?.interface?.isOpen && make10) {
        const click = await sdk.clickInterfaceOption({ index: make10.index, text: make10.text } as any).catch((e: Error) => ({ success: false, message: e.message }));
        console.log('[probe] clicked interface make-10: ' + JSON.stringify(click));
    }

    await sdk.waitForTicks(40).catch(() => {});
    const after = sdk.getState();
    const gained = (after?.skills?.find(s => s.name === 'Fletching')?.experience ?? 0) - before;
    console.log(
        '[probe] result ' +
            JSON.stringify({
                fletchXpGained: gained,
                logsLeft: (after?.inventory ?? []).filter(i => LOGS.test(i.name)).reduce((n, i) => n + i.count, 0),
                bows: (after?.inventory ?? []).filter(i => /unstrung/i.test(i.name)).reduce((n, i) => n + i.count, 0),
                dialogOpen: after?.dialog?.isOpen ?? false,
                interfaceOpen: !!after?.interface?.isOpen,
                ticks: (after?.tick ?? 0) - (st?.tick ?? 0),
            })
    );

    const logout = await sdk.sendClickComponent(2458);
    console.log('[probe] logout: ' + JSON.stringify(logout));
});
