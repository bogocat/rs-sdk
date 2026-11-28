import { runScript } from '../../sdk/runner';
import { survey } from './survival';

await runScript(async ({ bot, sdk }) => {
    const before = survey(sdk);
    const food = (sdk.getState()?.inventory ?? []).find((i: any) => /bread|shrimps/i.test(i.name));
    console.log('[eatprobe] before ' + JSON.stringify({ hp: before.hp, maxHp: before.maxHp, food: before.food, item: food?.name }));
    if (!food) throw new Error(`no edible item (survey counted ${before.food})`);
    const res = await bot.eatFood(food.name).catch((e: Error) => ({ success: false, message: e.message }));
    console.log('[eatprobe] result ' + JSON.stringify(res));
    await sdk.waitForTicks(4).catch(() => {});
    const after = survey(sdk);
    console.log('[eatprobe] after ' + JSON.stringify({ hp: after.hp, maxHp: after.maxHp, food: after.food }));
    await sdk.sendClickComponent(2458);
    if (after.food >= before.food && after.hp <= before.hp) throw new Error('eat had no effect');
    return { before: before.hp, after: after.hp };
}, { timeout: 120_000 });
