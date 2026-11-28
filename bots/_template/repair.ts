declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

// Self-repair: make sure the account can work again. This is the task that turns a death
// from a dead end into a delay.
//
//   bash scripts/batch.sh <bot> repair.ts
//
// Diagnosis → cheapest repair path → positive verification. Today it repairs the two
// items every training loop needs (axe, tinderbox) and reports what else is missing. The
// axe path is: sell spare kit at the Lumbridge general store until we can afford Bob's
// 16 gp bronze axe, buy it, verify it is in the inventory. Death keeps only 3 items, so a
// victim usually has enough left to sell.
//
// Ground truth for the prices/locations: wiki/shops/lumbridge-general-store.md (shop
// keeper 3209,3247; tinderbox 1 gp) and wiki/shops/bobs-brilliant-axes.md (Bob 3232,3203;
// bronze axe 16 gp). Read from the SDK's live shop state at runtime, never hardcoded here.

const STORE = { x: 3209, z: 3247 };
const AXE_SHOP = { x: 3232, z: 3203 };
// Fishing tools live at Gerrant's in Port Sarim (5 gp each), not at the Lumbridge general
// store — which is why a repaired bot with no net kept "repairing" into a failing food task.
const FISH_SHOP = { x: 3013, z: 3225 };
const AXE_PRICE = Number(process.env.AXE_PRICE ?? 16);
const TINDERBOX_PRICE = Number(process.env.TINDERBOX_PRICE ?? 1);
const NET_PRICE = Number(process.env.NET_PRICE ?? 5);

const has = (sdk: any, re: RegExp) => [...(sdk.getState()?.inventory ?? []), ...(sdk.getState()?.equipment ?? [])].some((i: any) => re.test(i.name));
const count = (sdk: any, re: RegExp) =>
    (sdk.getState()?.inventory ?? []).filter((i: any) => re.test(i.name)).reduce((n: number, i: any) => n + i.count, 0);

// Nothing here is worth more than the ability to chop: spare weapons and ammo go first.
const SELL_ORDER = [/arrow/i, /rune$/i, /^bronze dagger/i, /^bronze sword/i, /shield/i, /shortbow|longbow/i, /^bronze pickaxe/i];

await runScript(async ({ bot, sdk }) => {
    const s0 = sdk.getState();
    if (!s0?.inGame) throw new Error('not in game');

    const needsAxe = !has(sdk, /axe/i);
    const needsTinderbox = !has(sdk, /tinderbox/i);
    const needsNet = !has(sdk, /fishing net/i);
    const summary: Record<string, unknown> = {
        needsAxe,
        needsTinderbox,
        needsNet,
        goldAtStart: count(sdk, /^coins$/i),
        sold: [] as string[],
        bought: [] as string[],
    };

    if (!needsAxe && !needsTinderbox && !needsNet) {
        console.log('[repair] nothing to repair');
        summary.alreadyOk = true;
        await sdk.sendClickComponent(2458);
        return summary;
    }

    // --- sell spare kit until we can afford the repair -------------------------------
    const affordable = () =>
        count(sdk, /^coins$/i) >=
        (needsAxe ? AXE_PRICE : 0) + (needsTinderbox ? TINDERBOX_PRICE : 0) + (needsNet ? NET_PRICE : 0);
    if (!affordable()) {
        const walk = await bot.walkTo(STORE.x, STORE.z, 3, { timeout: 45_000 });
        if (!walk.success) throw new Error(`cannot reach the general store (${STORE.x},${STORE.z}): ${walk.message}`);

        const shop = await bot.openShop(/shop keeper|shop assistant/i);
        if (!shop.success) throw new Error(`cannot open the general store: ${shop.message}`);

        // playerItems carries the live sell price, so never guess what an item is worth.
        const sellable = (sdk.getState()?.shop?.playerItems ?? []) as Array<{ name: string; sellPrice: number }>;
        for (const pattern of SELL_ORDER) {
            if (affordable()) break;
            const match = sellable.find(i => pattern.test(i.name) && i.sellPrice > 0);
            if (!match) continue;
            const res = await bot.sellToShop(match.name, 'all').catch((e: Error) => ({ success: false, message: e.message, amountSold: 0 }));
            if (res.success || res.amountSold) {
                (summary.sold as string[]).push(`${match.name}x${res.amountSold ?? '?'}@${match.sellPrice}`);
                console.log(`[repair] sold ${match.name} -> ${count(sdk, /^coins$/i)} gp`);
            }
        }
        await bot.closeShop().catch(() => {});
    }

    const goldBeforeBuy = count(sdk, /^coins$/i);
    if (needsAxe && goldBeforeBuy < AXE_PRICE) {
        throw new Error(`cannot afford the ${AXE_PRICE} gp axe: ${goldBeforeBuy} gp after selling spare kit`);
    }

    // --- buy the axe from Bob ---------------------------------------------------------
    if (needsAxe) {
        const walk = await bot.walkTo(AXE_SHOP.x, AXE_SHOP.z, 3, { timeout: 45_000 });
        if (!walk.success) throw new Error(`cannot reach Bob's Axes (${AXE_SHOP.x},${AXE_SHOP.z}): ${walk.message}`);

        const shop = await bot.openShop(/^bob$/i);
        if (!shop.success) throw new Error(`cannot open Bob's Axes: ${shop.message}`);

        const bought = await bot.buyFromShop(/bronze axe/i, 1);
        if (!bought.success) throw new Error(`buy bronze axe failed: ${bought.message}`);
        (summary.bought as string[]).push('bronze axe');
        await bot.closeShop().catch(() => {});
    }

    // --- tinderbox (1 gp, general store) ---------------------------------------------
    if (needsTinderbox) {
        if (count(sdk, /^coins$/i) < TINDERBOX_PRICE) throw new Error('no gold for a tinderbox');
        const walk = await bot.walkTo(STORE.x, STORE.z, 3, { timeout: 45_000 });
        if (!walk.success) throw new Error(`cannot reach the general store: ${walk.message}`);
        const shop = await bot.openShop(/shop keeper|shop assistant/i);
        if (!shop.success) throw new Error(`cannot open the general store: ${shop.message}`);
        const bought = await bot.buyFromShop(/tinderbox/i, 1);
        if (!bought.success) throw new Error(`buy tinderbox failed: ${bought.message}`);
        (summary.bought as string[]).push('tinderbox');
        await bot.closeShop().catch(() => {});
    }

    // --- fishing net (5 gp, Gerrant's in Port Sarim) ----------------------------------
    if (needsNet) {
        if (count(sdk, /^coins$/i) < NET_PRICE) throw new Error(`no gold for a fishing net (${count(sdk, /^coins$/i)} gp)`);
        const walk = await bot.walkTo(FISH_SHOP.x, FISH_SHOP.z, 3, { timeout: 90_000 });
        if (!walk.success) throw new Error(`cannot reach Gerrant's (${FISH_SHOP.x},${FISH_SHOP.z}): ${walk.message}`);
        const shop = await bot.openShop(/gerrant/i);
        if (!shop.success) throw new Error(`cannot open Gerrant's: ${shop.message}`);
        const bought = await bot.buyFromShop(/small fishing net/i, 1);
        if (!bought.success) throw new Error(`buy fishing net failed: ${bought.message}`);
        (summary.bought as string[]).push('small fishing net');
        await bot.closeShop().catch(() => {});
    }

    summary.goldAtEnd = count(sdk, /^coins$/i);
    summary.hasAxe = has(sdk, /axe/i);
    summary.hasTinderbox = has(sdk, /tinderbox/i);
    console.log('[repair] ' + JSON.stringify(summary));

    const logout = await sdk.sendClickComponent(2458);
    console.log('[repair] logout: ' + JSON.stringify(logout));

    // Positive verification, not "the buy was dispatched".
    if (needsAxe && !summary.hasAxe) throw new Error('repair failed: no axe in inventory after buying');
    if (needsTinderbox && !summary.hasTinderbox) throw new Error('repair failed: no tinderbox after buying');
    summary.hasNet = has(sdk, /fishing net/i);
    if (needsNet && !summary.hasNet) throw new Error('repair failed: no fishing net after buying');
    return summary;
}, { timeout: 300_000 });
