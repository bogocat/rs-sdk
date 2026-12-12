import { runScript } from '../../sdk/runner';

// One-off pack clear before quest_ghost on w23: the fletching session filled all 28 slots with
// bows, and the Restless Ghost's skull pickup needs a free one. Ordinary drop packets — no staff
// command, no server files, nothing a third-party client could not do.
//
//   RS_BOT_ENV=bots/w23/bot.local.env RS_TIER=t2 bash scripts/batch.sh w23 prep_pack.ts

await runScript(async ({ bot, sdk }) => {
    const junk = /^(short ?bow|long ?bow|arrow shaft)/i;
    const before = sdk.getState()?.inventory ?? [];
    for (const item of before) {
        if (!junk.test(item.name)) continue;
        await bot.dropItem(new RegExp(`^${item.name}$`, 'i'), 'all').catch(() => null);
    }
    const after = sdk.getState()?.inventory ?? [];
    console.log(`[prep] ${before.length} -> ${after.length} slots: ${after.map((i: any) => `${i.name} x${i.count}`).join(', ')}`);
    const logout = await sdk.sendClickComponent(2458);
    console.log('[prep] logout: ' + JSON.stringify(logout));
    return after.length;
}, { timeout: 120_000 });
