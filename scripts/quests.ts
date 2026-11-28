// Quest ladder calculator: which quests are worth doing, measured in the unit that matters.
//
//   bun scripts/quests.ts               # full ladder
//   bun scripts/quests.ts --no-req      # only quests with no skill requirements
//   bun scripts/quests.ts --json        # machine-readable
//
// The board scores total level, and a level costs ~2x the previous one, so a quest's value
// is not "xp" but **levels gained**: sum over rewarded skills of level(xp) on this server's
// curve. A quest that puts 13,750 into two untouched skills is worth far more than the same
// xp dumped into one already-trained skill. This script reads the reward tables straight
// out of wiki/quests/*.md (the same docs the agent reads) and computes that number, so the
// ladder is reproducible instead of folklore.
//
// It deliberately does NOT model travel time or danger. Those are what the quest runner has
// to earn; this only ranks the prizes.

import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..');
const QUEST_DIR = join(ROOT, 'wiki', 'quests');

/** Server xp curve (server/engine/src/engine/entity/Player.ts:80-86). */
const levelXp: number[] = (() => {
    let acc = 0;
    const out: number[] = [];
    for (let i = 1; i <= 99; i++) {
        acc += Math.floor(i + Math.pow(2.0, i / 10.0) * 300.0);
        out.push(Math.floor(acc / 4) * 10);
    }
    return out;
})();

function levelFor(xp: number): number {
    let lvl = 1;
    for (let i = 0; i < levelXp.length; i++) if (xp >= levelXp[i]!) lvl = i + 2;
    return Math.min(lvl, 99);
}

type Quest = {
    name: string;
    file: string;
    xp: Array<{ skill: string; xp: number }>;
    xpTotal: number;
    levels: number;
    qp: number;
    /** Hard gates: a level, a quest point count, or a prerequisite quest. */
    skillReqs: string[];
    questReqs: string[];
    /** "Ability to defeat X" — not a gate, but it decides whether a fresh account survives. */
    danger: boolean;
};

const DANGER = /defeat|kill|survive|aggressive|dragon|demon|titan|monster/i;

function parseQuest(file: string): Quest | null {
    const txt = readFileSync(join(QUEST_DIR, file), 'utf8');
    const name = /^#\s+(.+)$/m.exec(txt)?.[1]?.trim() ?? file;
    const rewards = /## Rewards([\s\S]*?)(?:\n## |\n*$)/.exec(txt)?.[1] ?? '';
    const reqBlock = /## Requirements([\s\S]*?)(?:\n## |\n*$)/.exec(txt)?.[1] ?? '';
    const safeBlock = /## Items Needed([\s\S]*?)(?:\n## |\n*$)/.exec(txt)?.[1] ?? '';

    const xp: Array<{ skill: string; xp: number }> = [];
    for (const m of rewards.matchAll(/([\d,]+)\s*([A-Za-z][A-Za-z ]*?)\s*XP/g)) {
        const skill = m[2]!.trim().replace(/\s+/g, ' ');
        const value = Number(m[1]!.replace(/,/g, ''));
        if (value > 0 && skill.length > 1) xp.push({ skill, xp: value });
    }
    if (xp.length === 0) return null;

    // Quest points live in the header info table ("| Quest Points | 1 QP |"), not in the
    // rewards list, so read the whole page for the first QP mention.
    const qpMatch = /(?:Quest Points?)[^\d\n]{0,12}(\d+)/i.exec(txt) ?? /(\d+)\s*(?:Quest Point|QP)/.exec(rewards);
    const lines = reqBlock
        .split('\n')
        .map(l => l.replace(/^[-*]\s*/, '').trim())
        .filter(l => l.length > 2 && !/^no listed skill requirements/i.test(l) && !/^recommended/i.test(l));
    const skillReqs = lines.filter(l => /^(\d[\d,]*\s+[A-Za-z]+|\d[\d,]*\s+Quest Point)/i.test(l));
    const questReqs = lines.filter(l => /^completion of/i.test(l));

    const levels = xp.reduce((n, r) => n + levelFor(r.xp) - 1, 0);
    return {
        name,
        file,
        xp,
        xpTotal: xp.reduce((n, r) => n + r.xp, 0),
        levels,
        qp: qpMatch ? Number(qpMatch[1]) : 0,
        skillReqs,
        questReqs,
        danger: DANGER.test(reqBlock) || DANGER.test(safeBlock),
    };
}

const quests = readdirSync(QUEST_DIR)
    .filter(f => f.endsWith('.md'))
    .map(f => parseQuest(f))
    .filter((q): q is Quest => q !== null);

const noReq = process.argv.includes('--no-req');
const asJson = process.argv.includes('--json');
const sel = (noReq ? quests.filter(q => q.skillReqs.length === 0 && q.questReqs.length === 0) : quests).sort(
    (a, b) => b.levels - a.levels || b.xpTotal - a.xpTotal
);

if (asJson) {
    console.log(JSON.stringify(sel, null, 2));
} else {
    const pad = (s: string | number, n: number) => String(s).padEnd(n);
    console.log(
        `\n${sel.length} quests with measurable xp rewards${noReq ? ' (no skill or quest gates)' : ''} — ranked by LEVELS gained at level 1\n`
    );
    console.log(`${pad('levels', 7)}${pad('xp', 9)}${pad('QP', 4)}${pad('quest', 30)}${pad('rewards', 34)}note`);
    for (const q of sel.slice(0, 24)) {
        const rewards = q.xp.map(r => `${r.xp.toLocaleString()} ${r.skill}`).join(', ').slice(0, 32);
        const gates = [...q.skillReqs, ...q.questReqs];
        const notes = [q.danger ? 'danger' : '', gates.length ? gates.join('; ').slice(0, 40) : 'NO GATES']
            .filter(Boolean)
            .join(' ');
        console.log(`${pad('+' + q.levels, 7)}${pad(q.xpTotal.toLocaleString(), 9)}${pad(q.qp, 4)}${pad(q.name.slice(0, 28), 30)}${pad(rewards, 34)}${notes}`);
    }
    const total = sel.reduce((n, q) => n + q.levels, 0);
    const qp = sel.reduce((n, q) => n + q.qp, 0);
    console.log(`\nall of the above: +${total} levels, ${qp} quest points, ${sel.reduce((n, q) => n + q.xpTotal, 0).toLocaleString()} xp`);
    console.log('levels = sum over rewarded skills of level(xp)-1 on this server\'s curve (breadth-weighted)');
}
