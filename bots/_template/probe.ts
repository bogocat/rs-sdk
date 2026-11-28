// Probe: log in, publish state, log out. No items moved, no xp earned.
//
//   bash scripts/batch.sh <bot> probe.ts
//
// Why this exists: every supervisor precondition is read from a status file that only a
// recorded run writes, so a fleet run / manual script / crashed batch leaves the file stale
// and the next decision is made on evidence about the past (issue #5). When nothing else is
// safe to run, the supervisor spends one short session on this instead of a login on a task
// that cannot work - it writes status.<world>.json with a fresh journal, inventory and
// equipment, and the next session decides on facts.

declare const process: { env: Record<string, string | undefined> };

import { runScript } from '../../sdk/runner';

await runScript(async ({ sdk }) => {
    const st = sdk.getState();
    if (!st?.inGame) throw new Error('not in game');

    const inventory = (st.inventory ?? []).map(i => `${i.name}${i.count > 1 ? ` x${i.count}` : ''}`);
    const quests = (st.quests ?? []).map(q => `${q.name}: ${q.status}`);
    const skills = (st.skills ?? []).filter(s => s.experience > 0).map(s => `${s.name} ${s.baseLevel}`);

    console.log(
        '[probe] ' +
            JSON.stringify({
                pos: st.player ? [st.player.worldX, st.player.worldZ] : null,
                hp: st.player ? `${st.player.hp}/${st.player.maxHp}` : null,
                inventory,
                equipment: (st.equipment ?? []).map(i => i.name),
                questPoints: st.questPoints ?? null,
                questsInProgress: quests.filter(q => !q.endsWith('complete')),
                skills,
            })
    );

    // The batch contract: a session that does not end in a real logout is a FAILED batch.
    const logout = await sdk.sendClickComponent(2458);
    console.log('[probe] logout: ' + JSON.stringify(logout));
});
