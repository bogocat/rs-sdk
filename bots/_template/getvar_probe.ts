declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { messagesSince } from './quest-lib';

// `::getvar` probe (#41): which variables answer, and does the account matter?
//
//   RS_BOT_ENV=bots/<bot>/bot.local.env bash scripts/batch.sh <bot> getvar_probe.ts
//
// The issue compared a varbit (`waterfall_quest`, answers) against a plain varp (`prieststart`,
// silent) and concluded the plain-varp half of the cheat handler is broken. But `getvar` lives
// inside `if (player.staffModLevel >= 3)` in ClientCheatHandler, where a non-staff account gets
// *nothing at all* for every cheat — silence is what "not staff" looks like. So the probe asks the
// same questions on whatever account it is handed and records the answer per name, which separates
// "this varp is broken" from "this account cannot run cheats".
//
// VARS is overridable: VARS='prieststart,ernestlever,haunted' bash scripts/batch.sh ...

const VARS = (process.env.VARS ?? 'prieststart,ernestlever,haunted,waterfall_quest,pillar_waterfall_quest')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean);

await runScript(async ({ sdk }) => {
    const say = (s: string) => console.log('[getvar] ' + s);
    const st = sdk.getState();
    say('account ' + JSON.stringify({ inGame: st?.inGame, player: st?.player ? `${st.player.worldX},${st.player.worldZ}` : null }));

    for (const name of VARS) {
        const since = messagesSince(sdk);
        await sdk.say('::getvar ' + name).catch((e: Error) => say(`${name}: say failed ${e.message}`));
        await sdk.waitForTicks(3).catch(() => null);
        const replies = since();
        say(`${name}: ${replies.length ? JSON.stringify(replies) : 'NO REPLY'}`);
    }

    await sdk.sendClickComponent(2458).catch(() => null);
});
