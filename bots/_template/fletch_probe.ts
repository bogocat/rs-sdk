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
        const tree = sdk.findNearbyLoc(/^tree$/i, { reachable: true });
        if (!tree) throw new Error('no reachable tree to source a log from');
        const chop = await bot.chopTree(tree);
        if (!chop.success) throw new Error(`could not chop a log: ${chop.message}`);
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

    // Click the Make-10 button belonging to the first named product, and see what it does.
    const options = (st?.dialog?.isOpen ? st.dialog.options : st?.interface?.options ?? []).map(o => ({ index: o.index, text: o.text.trim() }));
    const productIdx = options.findIndex(o => o.text && !/^make (x|\d+)$/i.test(o.text) && !/continue/i.test(o.text));
    const make10 = productIdx >= 1 ? options[productIdx - 2] : undefined; // Make X, Make 10, Make 5, <name>
    console.log(`[probe] product=${JSON.stringify(options[productIdx])} make10-candidate=${JSON.stringify(make10)}`);

    if (st?.dialog?.isOpen && make10) {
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
