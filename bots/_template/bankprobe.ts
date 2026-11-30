// Bank contents — the other half of `bank.ts`, and the instrument that stops "is it in the bank?"
// from being a guess.
//
//   bash scripts/batch.sh <bot> bankprobe.ts
//
// `bank.ts` can only say "withdraw X failed: item not found", which does not answer "so what do I
// have?". Every plan that spans sessions depends on the bank (a rope, six earth runes, 5 free
// slots at the chalice), and the published `status.local.json` only carries the pack. This opens
// the nearest bank and prints every slot, so a supply either exists or is a fact.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

const BANK = { x: Number(process.env.BANK_X ?? 3091), z: Number(process.env.BANK_Z ?? 3243) };

await runScript(async ({ bot, sdk }) => {
    if (!sdk.getState()?.inGame) throw new Error('not in game');

    const walk = await bot.walkTo(BANK.x, BANK.z, 2, { timeout: 120_000 });
    if (!walk.success) throw new Error(`cannot reach the bank (${BANK.x},${BANK.z}): ${walk.message}`);

    let opened = await bot.openBank(15_000);
    for (let attempt = 0; attempt < 2 && !opened.success; attempt++) {
        await sdk.waitForTicks(5).catch(() => null);
        opened = await bot.openBank(15_000);
    }
    if (!opened.success) throw new Error(`cannot open the bank: ${opened.message}`);

    const bank = (sdk.getState() as any)?.bank ?? { items: [] };
    const items = (bank.items ?? []) as Array<{ name: string; count: number }>;
    const pack = ((sdk.getState() as any)?.inventory ?? []).map((i: any) => `${i.name} x${i.count}`);
    const total = items.reduce((n, i) => n + i.count, 0);

    console.log(`[bankprobe] slots=${items.length} items=${total} freePackSlots=${28 - pack.length}`);
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
        console.log(`[bankprobe]   ${item.name} x${item.count}`);
    }
    console.log('[bankprobe] pack: ' + JSON.stringify(pack));
    await bot.closeBank().catch(() => null);
});
