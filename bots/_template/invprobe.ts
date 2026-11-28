import { runScript } from '../../sdk/runner';
await runScript(async ({ sdk }) => {
    const s = sdk.getState();
    console.log('[inv] inventory=' + JSON.stringify((s?.inventory ?? []).map((i: any) => `${i.name}x${i.count}`)));
    console.log('[inv] equipment=' + JSON.stringify((s?.equipment ?? []).map((i: any) => i.name)));
    const q = (s as any)?.quests ?? [];
    console.log('[inv] ghost=' + JSON.stringify(q.find((x: any) => /restless/i.test(x.name))));
    await sdk.sendClickComponent(2458);
}, { timeout: 120_000 });
