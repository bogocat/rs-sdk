declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';
import { here, recentMessages } from './quest-lib';
import { neighbours } from '../../scripts/lib/route';

// Ledge probe (#36): is (2511,3463) really a pocket, and what gets you off it?
//
//   RS_BOT_ENV=bots/<bot>/bot.local.env LEDGE_TELE=1 bash scripts/batch.sh <bot> ledge_probe.ts
//
// The issue's claim is that the tile has no path to anything, so the tree "Climb" (the usual way
// off the ledge) cannot be dispatched. The escape that the content does offer from *that* tile is
// the ledge door (`waterfall_ledge_door#2010` at 2511,3464), which is one of the tiles
// `operableTiles` names for it — and `quest_waterfall.rs2` says what the door does next:
//
//   with Glarial's amulet (carried or worn) -> p_teleport(0_40_154_15_5) = (2575,9861)  [inside]
//   without it                              -> the corridor floods -> p_teleport(fail_coord)
//                                              = (2527,3413), the riverside, and 8 damage
//
// So "off the ledge" is a *door* question, not a walking one. This probe measures both halves:
// drop the amulet (LEDGE_DROP_AMULET=1) and the door becomes the way home.

const LEDGE = { x: 2511, z: 3463 };
const DOOR = { x: 2511, z: 3464, id: 2010 };

await runScript(async ({ bot, sdk }) => {
    const say = (s: string) => console.log('[ledge] ' + s);
    const pos = () => here(sdk);
    const hp = () => {
        const p = sdk.getState()?.player;
        return `${p?.hp}/${p?.maxHp}`;
    };

    if (process.env.LEDGE_TELE === '1') {
        const c = `0,${Math.floor(LEDGE.x / 64)},${Math.floor(LEDGE.z / 64)},${LEDGE.x % 64},${LEDGE.z % 64}`;
        await sdk.say('::tele ' + c).catch(() => null);
        await sdk.waitForTicks(4).catch(() => null);
        say('tele ' + c + ' -> ' + JSON.stringify(pos()));
    }

    const at = pos();
    say('start ' + JSON.stringify({ pos: at, hp: hp(), steppable: neighbours(at.level, at.x, at.z), inventory: (sdk.getState()?.inventory ?? []).map((i: any) => i.name) }));

    if (process.env.LEDGE_NOOP === '1') {
        // Park on the tile and log out: position persists, so the next batch starts here and a
        // program's own escape can be tested without the probe having escaped first.
        say('parked on the ledge, not touching the door');
        await sdk.sendClickComponent(2458).catch(() => null);
        return;
    }

    const amulet = sdk.findInventoryItem(/glarial's amulet/i) ?? (sdk.getState()?.equipment ?? []).find((e: any) => /glarial's amulet/i.test(e.name));
    say('amulet ' + JSON.stringify(amulet ? { name: (amulet as any).name, slot: (amulet as any).slot } : null));
    if (process.env.LEDGE_DROP_AMULET === '1' && amulet) {
        if (sdk.getState()?.equipment?.some((e: any) => /glarial's amulet/i.test(e.name))) {
            const off = await bot.unequipItem(/glarial's amulet/i).catch((e: Error) => ({ success: false, message: e.message }));
            say('unequip: ' + JSON.stringify(off));
        }
        const inv = sdk.findInventoryItem(/glarial's amulet/i);
        const drop = inv ? await sdk.sendDropItem(inv.slot).catch((e: Error) => ({ success: false, message: e.message })) : null;
        await sdk.waitForTicks(2).catch(() => null);
        say('drop amulet: ' + JSON.stringify({ ok: (drop as any)?.success, held: !!sdk.findInventoryItem(/glarial's amulet/i) }));
    }

    // Eat up: the flood costs 8 hp, and `damage_self` on a low-hp account is a death, not a trip.
    const p = sdk.getState()?.player;
    if (p && p.hp / (p.maxHp || 1) < 0.6) {
        const ate = await bot.eatFood(/shrimp|bread|trout|salmon|meat/i).catch((e: Error) => ({ success: false, message: e.message }));
        say('ate: ' + JSON.stringify({ ok: (ate as any)?.success, hp: hp() }));
    }

    const door = await sdk.sendInteractLoc(DOOR.x, DOOR.z, DOOR.id, 1).catch((e: Error) => ({ success: false, message: e.message } as any));
    say('door: ' + JSON.stringify({ ok: (door as any)?.success, routed: (door as any)?.routed, msg: (door as any)?.message }));
    for (let t = 0; t < 25; t++) {
        await sdk.waitForTicks(1).catch(() => null);
        const now = pos();
        if (now.z > 6400 || now.z < 3450 || Math.abs(now.x - LEDGE.x) > 3) break;
    }
    const end = pos();
    say('RESULT ' + JSON.stringify({
        pos: end,
        hp: hp(),
        surfaced: end.z <= 6400 && !(Math.abs(end.x - LEDGE.x) <= 2 && Math.abs(end.z - LEDGE.z) <= 2),
        msgs: recentMessages(sdk, 6)
    }));

    await sdk.sendClickComponent(2458).catch(() => null);
});
