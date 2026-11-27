declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

// One-shot: get a fresh account off Tutorial Island and report where it stands.
//
//   RS_BOT_ENV=bots/bogocat/bot.local.env bash scripts/batch.sh bogocat bootstrap.ts
//
// The first script to run against a brand-new world must call this: a fresh login
// spawns on Tutorial Island with no reachable trees, so a training script otherwise
// burns its whole budget on "I can't reach that!" (observed 2026-11-27, local world).

await runScript(async ({ bot, sdk }) => {
    const before = sdk.getState();
    if (!before?.inGame) throw new Error('not in game');

    const skip = await bot.skipTutorial();
    console.log('[bootstrap] skipTutorial: ' + JSON.stringify(skip));

    // Tutorial completion moves the player to Lumbridge. Wait for the teleport
    // rather than assuming the dialog clicks were enough.
    const inland = await sdk
        .waitForCondition((s: any) => s?.player?.x > 3200 && s?.player?.z > 3200, 20_000)
        .catch(() => null);
    const s = sdk.getState();
    const summary = {
        beforePos: [before.player?.x, before.player?.z],
        afterPos: [s?.player?.x, s?.player?.z],
        leftTutorialIsland: inland !== null,
        skills: (s?.skills ?? []).filter((k: any) => k.experience > 0).map((k: any) => `${k.name}:${k.baseLevel}/${k.experience}`),
        inventory: (s?.inventory ?? []).map((i: any) => `${i.name}x${i.count}`),
    };
    console.log('[bootstrap] ' + JSON.stringify(summary));

    const logout = await sdk.sendClickComponent(2458);
    console.log('[bootstrap] logout: ' + JSON.stringify(logout));

    if (!summary.leftTutorialIsland) throw new Error('still on Tutorial Island after skipTutorial');
    return summary;
}, { timeout: 180_000 });
