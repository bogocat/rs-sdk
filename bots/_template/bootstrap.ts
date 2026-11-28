declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

// Get a brand-new account off Tutorial Island, then stop.
//
//   bash scripts/new-bot.sh <name>                          # create + bootstrap
//   RS_BOT_ENV=bots/<name>/bot.local.env bash scripts/batch.sh <name> bootstrap.ts
//
// Why this has to be its own step: a fresh login spawns on Tutorial Island, where
// `chopTree` cannot path to any tree. A training script run there burns its whole
// budget on "I can't reach that!" (observed 2026-11-27). skipTutorial() talks to the
// RuneScape Guide and takes the "skip" dialog option, which teleports the player to
// Lumbridge with the tutorial kit.

await runScript(async ({ bot, sdk }) => {
    const before = sdk.getState();
    if (!before?.inGame) throw new Error('not in game');

    const skip = await bot.skipTutorial();
    console.log('[bootstrap] skipTutorial: ' + JSON.stringify(skip));

    // Verify with *positive evidence*: Lumbridge NPCs present, tutorial-only instructors
    // gone. (An earlier version tested `worldX > 3200`, which is true on Tutorial Island
    // too - a check that could never fail, which is worse than no check.)
    const inland = await sdk
        .waitForCondition((s: any) => {
            const names = (s?.nearbyNpcs ?? []).map((n: any) => String(n.name).toLowerCase());
            const town = names.some((n: string) => /hans|cook|shop keeper|^man$|^woman$|^rat$/.test(n));
            const island = names.some((n: string) =>
                /survival expert|mining instructor|combat instructor|magic instructor|financial advisor/.test(n)
            );
            return town && !island;
        }, 20_000)
        .catch(() => null);

    const s = sdk.getState();
    const summary = {
        beforePos: [before.player?.worldX, before.player?.worldZ],
        afterPos: [s?.player?.worldX, s?.player?.worldZ],
        leftTutorialIsland: inland !== null,
        nearbyNpcs: (s?.nearbyNpcs ?? []).slice(0, 6).map((n: any) => n.name),
        skills: (s?.skills ?? []).filter((k: any) => k.experience > 0).map((k: any) => `${k.name}:${k.baseLevel}/${k.experience}`),
        inventory: (s?.inventory ?? []).map((i: any) => `${i.name}x${i.count}`),
    };
    console.log('[bootstrap] ' + JSON.stringify(summary));

    const logout = await sdk.sendClickComponent(2458);
    console.log('[bootstrap] logout: ' + JSON.stringify(logout));

    if (!summary.leftTutorialIsland) throw new Error('still on Tutorial Island after skipTutorial');
    return summary;
}, { timeout: 180_000 });
