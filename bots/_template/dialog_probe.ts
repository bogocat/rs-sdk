declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { clearUi, questPoints, questState, waitForNpc } from './quest-lib';

// Dialog prober: click through one NPC conversation and report, per page, exactly what the
// server offered and what we clicked — then check the quest journal to see whether the click
// actually *did* anything.
//
//   NPC="father aereck" QUEST="restless ghost" OPTION="quest" bash scripts/batch.sh <bot> dialog_probe.ts
//
// Why: the ghost quest's transcript shows "I'm looking for a quest!" being clicked, yet the
// journal reports the quest `not_started`. Either the click is not landing on the option we
// think, or the server branch does not set the flag. Guessing between those two cost several
// runs; this prints the option indices, the clicked index, and the journal before/after.

const NPC = new RegExp(process.env.NPC ?? 'father aereck', 'i');
const QUEST = new RegExp(process.env.QUEST ?? 'restless ghost', 'i');
const OPTION = new RegExp(process.env.OPTION ?? 'quest', 'i');
const SPOT = { x: Number(process.env.PROBE_X ?? 3244), z: Number(process.env.PROBE_Z ?? 3206) };

await runScript(async ({ bot, sdk }) => {
    const before = questState(sdk, QUEST);
    console.log(`[probe] journal before: ${JSON.stringify(before)} qp=${questPoints(sdk)}`);

    const walk = await bot.walkTo(SPOT.x, SPOT.z, 3, { timeout: 90_000 }).catch(() => ({ success: false, message: 'walk failed' }));
    console.log(`[probe] walk: ${walk.success}`);
    await clearUi(bot, sdk);

    const npc = await waitForNpc(sdk, NPC, 15);
    if (!npc) throw new Error(`no ${NPC} nearby at (${SPOT.x},${SPOT.z})`);
    const talkOpt = (npc.optionsWithIndex ?? []).find(o => /talk/i.test(o.text));
    console.log(`[probe] npc=${npc.name}@${npc.distance} options=${JSON.stringify((npc.optionsWithIndex ?? []).map(o => [o.opIndex, o.text]))} talkOpt=${talkOpt?.opIndex}`);

    // Open the dialog
    let opened = false;
    for (let i = 0; i < 3 && !opened; i++) {
        const res = await bot.interactNpc(npc, talkOpt?.opIndex ?? 1).catch((e: Error) => ({ success: false, message: e.message }));
        console.log(`[probe] interact(${talkOpt?.opIndex ?? 1}): ${res.success} ${res.success ? '' : res.message}`);
        opened = await sdk.waitForCondition((s: any) => !!s?.dialog?.isOpen, 5000).then(() => true, () => false);
        if (!opened) await sdk.waitForTicks(2).catch(() => {});
    }
    if (!opened) throw new Error('dialog never opened');

    // Walk the conversation, printing every page and choosing the option that matches OPTION
    for (let page = 0; page < 20; page++) {
        const st = sdk.getState();
        if (!st?.dialog?.isOpen) {
            console.log(`[probe] dialog closed after ${page} pages`);
            break;
        }
        const options = (st.dialog.options ?? []).map(o => ({ index: o.index, text: o.text, componentId: (o as any).componentId, opIndex: (o as any).opIndex }));
        const pick = options.find(o => OPTION.test(o.text)) ?? options[0];
        console.log(`[probe] page ${page}: opts=${JSON.stringify(options.map(o => [o.index, o.text]))}`);
        if (!pick) {
            await sdk.sendClickDialog(0).catch(() => {});
        } else {
            console.log(`[probe] clicking index=${pick.index} text="${pick.text}" (state options=${options.length})` + (OPTION.test(pick.text) ? '  <== target' : ''));
            const useGuarded = process.env.CLICKBY !== 'index';
            const r = useGuarded
                ? await (sdk as any).clickDialogByText(new RegExp(`^${pick.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)).catch((e: Error) => ({ success: false, message: e.message }))
                : await sdk.sendClickDialog(pick.index).catch((e: Error) => ({ success: false, message: e.message }));
            console.log(`[probe] click result (${useGuarded ? 'guarded' : 'index'}): success=${r.success} ${r.success ? '' : (r.message ?? '')}`);
        }
        await sdk.waitForTicks(1).catch(() => {});
    }

    await clearUi(bot, sdk);
    const after = questState(sdk, QUEST);
    console.log(`[probe] journal after: ${JSON.stringify(after)} qp=${questPoints(sdk)}`);

    // Second conversation: if the first one set the flag, the NPC now speaks a different branch.
    const again = await bot.interactNpc(npc, talkOpt?.opIndex ?? 1).catch(() => null);
    if (again?.success) {
        await sdk.waitForCondition((s: any) => !!s?.dialog?.isOpen, 5000).catch(() => {});
        const st = sdk.getState();
        console.log(`[probe] second conversation first page opts=${JSON.stringify((st?.dialog?.options ?? []).map(o => [o.index, o.text]))}`);
        await clearUi(bot, sdk);
    }

    await sdk.sendClickComponent(2458);
    console.log(`[probe] RESULT changed=${before.status !== after.status} before=${before.status} after=${after.status}`);
    return { before, after };
}, { timeout: 300_000 });
