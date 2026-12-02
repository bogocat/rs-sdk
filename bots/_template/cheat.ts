// Send an arbitrary in-game command (`::...`) as the bot and print what comes back.
//
//   CMD="::getcoord" bash scripts/batch.sh <bot> cheat.ts
//   CMD="::tele 0,50,50,22,18" bash scripts/batch.sh <bot> cheat.ts
//   CMD="::getvar waterfall_quest" bash scripts/batch.sh <bot> cheat.ts
//
// The lite client already routes a leading `::` to CLIENT_CHEAT instead of public chat
// (`server/webclient/src/lite/actions.ts:809-816`), so `sdk.say()` is the whole protocol.
//
// Why this earns a program: the server needs `staffModLevel` for these (2 for `::tele`, `::getvar`,
// `::getcoord`; 3 for `::setvar`), and on this world staff is decided by an allowlist at login
// (`STAFF_USERNAMES`, see `server/engine/src/server/login/LoginThread.ts`) because there is no login
// server and therefore no account row to edit. `::getvar` is the oracle the whole quest work has
// been missing — it reads the varp directly instead of inferring a stage from messages.
//
// Nothing here is destructive; `::setvar` and friends are deliberately not wrapped.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

const CMD = process.env.CMD ?? '::getcoord';
const WAIT_TICKS = Number(process.env.WAIT_TICKS ?? 6);

await runScript(async ({ sdk }) => {
    if (!sdk.getState()?.inGame) throw new Error('not in game');
    const before = (sdk.getState()?.gameMessages ?? []).length;
    const pos = () => {
        const p = sdk.getState()?.player;
        return { x: p?.worldX, z: p?.worldZ, level: p?.level };
    };
    console.log(`[cheat] at ${JSON.stringify(pos())} sending ${JSON.stringify(CMD)}`);

    const sent = await sdk.say(CMD).catch((e: Error) => ({ success: false, message: e.message }));
    await sdk.waitForTicks(WAIT_TICKS).catch(() => null);

    const messages = (sdk.getState()?.gameMessages ?? []).slice(before).map((m: any) => m.text);
    console.log('[cheat] reply ' + JSON.stringify(messages));
    console.log(`[cheat] RESULT at ${JSON.stringify(pos())} (moved=${JSON.stringify(pos()) !== JSON.stringify(before)})`);
    void sent;
});
