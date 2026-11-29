// Banking: empty the pack, then withdraw a whitelist. The missing primitive behind every long
// session, every item supply chain, and Glarial's Tomb (which refuses entry to a bot carrying
// an axe, a knife, runes, logs or arrows — `waterfall_can_enter_glarials_tomb`).
//
//   KEEP="Bronze axe,Tinderbox" WITHDRAW="Bronze axe:1" bash scripts/batch.sh <bot> bank.ts
//
// Effect is inventory, never a dispatch: the session fails unless the pack afterwards contains
// exactly the whitelist (deposits verified by absence, withdrawals by presence).

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

const KEEP = (process.env.KEEP ?? '').split(',').map(s => s.trim()).filter(Boolean);
/** "Name:count" pairs; count defaults to 1. "-1" means everything. */
const WITHDRAW = (process.env.WITHDRAW ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => {
        const [name, count] = s.split(':');
        return { name: (name ?? '').trim(), count: Number(count ?? 1) };
    })
    .filter(w => w.name.length > 0);

/** Draynor's booths are the nearest to Lumbridge (`world-index.ts 'bankbooth' --near 3091,3242`). */
const BANK = { x: Number(process.env.BANK_X ?? 3091), z: Number(process.env.BANK_Z ?? 3243) };

const inv = (sdk: any): Array<{ name: string; count: number }> => sdk.getState()?.inventory ?? [];
const names = (sdk: any) => inv(sdk).map(i => i.name);

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');

    // `openBank` only looks at what is nearby, so getting there is this program's job.
    const walk = await bot.walkTo(BANK.x, BANK.z, 2, { timeout: 90_000 });
    if (!walk.success) throw new Error(`cannot reach the bank (${BANK.x},${BANK.z}): ${walk.message}`);

    const before = names(sdk);
    let banked = await bot.openBank(15_000);
    for (let attempt = 0; attempt < 2 && !banked.success; attempt++) {
        // A booth that is briefly unusable (someone else banking) is worth one retry.
        await sdk.waitForTicks(5).catch(() => null);
        await bot.walkTo(BANK.x, BANK.z, 1, { timeout: 15_000 }).catch(() => null);
        banked = await bot.openBank(15_000);
    }
    if (!banked.success) throw new Error(`could not open a bank: ${banked.message}`);

    // Deposit everything that is not on the keep list. Matching is exact-name, because a loose
    // pattern would happily bank the "Bronze axe" whose absence breaks the next task.
    let deposited = 0;
    for (const item of [...inv(sdk)]) {
        if (KEEP.some(k => item.name.toLowerCase() === k.toLowerCase())) continue;
        const res = await bot.depositItem(item.name, item.count).catch(() => null);
        if (res?.success) deposited += item.count;
    }
    const leftover = names(sdk).filter(n => !KEEP.some(k => n.toLowerCase() === k.toLowerCase()));
    if (leftover.length > 0) throw new Error(`could not bank: ${leftover.join(', ')} still in the pack`);

    // Withdraw the whitelist for the next task.
    const withdrawn: Array<{ name: string; count: number }> = [];
    for (const want of WITHDRAW) {
        const res = await bot.withdrawItem(want.name, want.count).catch((e: Error) => ({ success: false, message: e.message }));
        const held = inv(sdk).filter(i => i.name.toLowerCase() === want.name.toLowerCase()).reduce((n, i) => n + i.count, 0);
        if (held === 0) throw new Error(`withdraw ${want.name} failed: ${(res as any).message ?? 'not in the pack'}`);
        withdrawn.push({ name: want.name, count: held });
    }

    await bot.closeInterface().catch(() => null);

    const after = names(sdk);
    const summary = {
        deposited,
        before: before.length,
        after: after.length,
        keep: KEEP,
        withdrew: withdrawn,
        pack: after,
    };
    console.log('[bank] ' + JSON.stringify(summary));

    const logout = await sdk.sendClickComponent(2458);
    console.log('[bank] logout: ' + JSON.stringify(logout));
});
