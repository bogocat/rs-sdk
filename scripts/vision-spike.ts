#!/usr/bin/env bun
// T3 spike: drive the game from screenshots and mouse clicks only, and measure it.
//
//   bun scripts/vision-spike.ts                       # 20 walk attempts + 5 scenery attempts
//   bun scripts/vision-spike.ts --attempts 30 --scenery 8 --bot rsntest01
//
// Epic #43 item 6. The deliverable is a **number**, not a bot: "can an agent with pixels and a mouse
// drive this client at all, and how fast". `docs/DIRECTIVE.md` §2 defines T3 as screenshots +
// keyboard/mouse and nothing else, so this file must never touch the SDK — no `sdk.getState()`, no
// `bot.*`, no game files, no `window.gameClient`. Every decision below is made from a decoded PNG.
//
// Two tasks, chosen because each has a success signal you can *see*:
//
//   1. **minimap walk.** Find the player marker on the minimap (the one pure-white 3x3 cluster; the
//      map's roads are off-white, which is why the threshold is 250 not 225), click a nearby point,
//      and wait for the marker to move. Success = displacement >= 2 px. This is the primitive every
//      other T3 task needs, and its oracle is visual, so nothing else can claim the credit.
//   2. **click scenery.** Find the largest foliage blob in the game view and click its centre. The
//      signal here is weaker and is labelled as such: the chat region changing means the client
//      *responded* (usually "You chop the tree."), not that a specific game effect landed. Rule 1 of
//      the directive applies — a chat line is not an inventory delta.
//
// What this measured on 2026-12-12 is in `docs/T3-SPIKE.md`; the numbers are written by this script.

import puppeteer, { type Page } from 'puppeteer';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { decodePng, findClusters, centroid, countColour, crop, diff, hsv, isFoliage, pixel, type Image, type Rect } from './lib/vision';

const ROOT = join(import.meta.dir, '..');

// --- canvas layout (765x503, the client's own resolution) -------------------------------------
//
// Measured once from a screenshot and asserted at runtime: if the viewport does not produce a
// 765x503 canvas, the regions below are meaningless and the spike must say so rather than fly blind.
const CANVAS = { w: 765, h: 503 } as const;
/** The minimap's drawn area. Content clusters span x 577-702, y 16-129, so this is the circle. */
const MINIMAP: Rect = { x: 566, y: 4, w: 190, h: 148 };
/** The 3D view: everything left of the minimap and above the chat box. */
const VIEW: Rect = { x: 4, y: 4, w: 500, h: 320 };
/** The chat box's text lines — where the client prints what it just did. */
const CHAT: Rect = { x: 18, y: 330, w: 452, h: 96 };

const arg = (name: string, fallback: number): number => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 && process.argv[i + 1] ? Number(process.argv[i + 1]) : fallback;
};
const BOT = process.argv.includes('--bot') ? process.argv[process.argv.indexOf('--bot') + 1]! : process.env.BOT ?? 'rsntest01';

/**
 * A T3 bot still needs credentials — what it must not need is *state*. The fleet keeps them in
 * `bots/<name>/bot.local.env`, so read the same file the rest of the harness reads.
 */
function passwordFor(bot: string): string {
    if (process.env.BOT_PASSWORD) return process.env.BOT_PASSWORD;
    for (const file of [`bots/${bot}/bot.local.env`, `bots/${bot}/bot.env`]) {
        const p = join(ROOT, file);
        if (!existsSync(p)) continue;
        const m = /^PASSWORD=(.*)$/m.exec(readFileSync(p, 'utf8'));
        if (m) return m[1]!.trim();
    }
    return 'test';
}
const PASSWORD = passwordFor(BOT);
const GAME_URL = process.env.GAME_URL ?? 'http://localhost:8888';
const ATTEMPTS = arg('attempts', 20);
const SCENERY_ATTEMPTS = arg('scenery', 5);
const SETTLE_MS = arg('settle', 600);
const MOVE_TIMEOUT_MS = arg('moveTimeout', 6000);
/** A real walk re-draws 23-48% of the view within ~300 ms; animation and dialogs stay under 12%. */
const WALK_THRESHOLD = arg('walkThreshold', 0.2);

/** Puppeteer's bundled-Chrome lookup wants a version this box does not have; find one that exists. */
function chromePath(): string | undefined {
    const explicit = process.env.PUPPETEER_EXECUTABLE_PATH;
    if (explicit) return explicit;
    const cache = join(process.env.HOME ?? '/root', '.cache', 'puppeteer', 'chrome');
    if (existsSync(cache)) {
        const versions = readdirSync(cache).sort().reverse();
        for (const v of versions) {
            for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
                const p = join(cache, v, sub);
                if (existsSync(p)) return p;
            }
        }
    }
    for (const p of ['/usr/bin/chromium', '/usr/bin/google-chrome']) if (existsSync(p)) return p;
    return undefined;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Shot = { img: Image; at: number };

async function grab(page: Page, canvas: NonNullable<Awaited<ReturnType<Page['$']>>>): Promise<Shot> {
    let last: Image | null = null;
    for (let i = 0; i < 3; i++) {
        const buf = (await canvas.screenshot({ type: 'png' })) as Buffer;
        last = decodePng(new Uint8Array(buf));
        if (last.width === CANVAS.w && last.height === CANVAS.h) return { img: last, at: Date.now() };
        // The canvas can be resized by the page mid-session; the hardcoded regions assume the
        // client's own resolution, so say so rather than measuring against the wrong rectangles.
        console.log(`[spike] warn: canvas frame ${last.width}x${last.height} != ${CANVAS.w}x${CANVAS.h}; re-grabbing`);
        await sleep(250);
    }
    return { img: last!, at: Date.now() };
}

/** The player marker: the only *pure* white blob on the minimap (roads are #f4f4e0-ish). */
function playerDot(img: Image): { x: number; y: number } | null {
    const dots = findClusters(img, (r, g, b) => r > 250 && g > 250 && b > 250, { minPixels: 4, region: MINIMAP, limit: 3 });
    // A 3x3 square is 9 px; larger pure-white blobs are map labels, not the marker.
    const square = dots.filter(d => d.pixels <= 16 && d.w <= 5 && d.h <= 5);
    return square.length ? centroid(square[0]!) : null;
}

/** Pixel-only "is this client drawing a game yet?" — no `gameClient`, no SDK. */
async function waitForRendered(page: Page, canvas: NonNullable<Awaited<ReturnType<Page['$']>>>): Promise<Shot> {
    const deadline = Date.now() + 60_000;
    let last: Shot | null = null;
    while (Date.now() < deadline) {
        await sleep(400);
        const shot = await grab(page, canvas);
        last = shot;
        const dot = playerDot(shot.img);
        // A player marker plus a drawn 3D view = this client is in a world. Not "green > N": the
        // first version of this required 500 foliage pixels and failed at the Lumbridge chapel,
        // which is mostly stone — a predicate that could not have been false where it mattered.
        const drawn = countColour(shot.img, (r, g, b) => r + g + b > 60, VIEW) > VIEW.w * VIEW.h * 0.2;
        if (dot && drawn) return shot;
    }
    throw new Error('client never rendered a world + player marker within 60s (login screen, or the ' +
        `layout moved: minimap white markers found=${JSON.stringify(findClusters(last?.img ?? { width: 0, height: 0, data: new Uint8Array(0) }, (r, g, b) => r > 250 && g > 250 && b > 250, { minPixels: 4, region: MINIMAP, limit: 3 }))})`);
}

const outDir = join(ROOT, 'runs', `vision-spike-${new Date().toISOString().replace(/[:.]/g, '-')}`);
mkdirSync(outDir, { recursive: true });

/**
 * Launch the browser ourselves and attach over CDP rather than using `puppeteer.launch()`.
 *
 * Two reasons, one principled and one rude. The principled one: T3 drives *a client*, so owning the
 * process is the shape a bot on someone else's machine has — and it keeps this file free of
 * puppeteer's browser manager (which is also what downloads browsers). The rude one: that manager
 * pulls `@puppeteer/browsers` -> `proxy-agent`, whose CJS interop under bun throws
 * `(0, debug_1.default) is not a function` on this box, and attaching to a port sidesteps it.
 */
const PORT = Number(process.env.CDP_PORT ?? 9300 + (process.pid % 500));
const chrome = Bun.spawn(
    [
        chromePath() ?? 'chromium',
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--mute-audio',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${PORT}`,
        '--window-size=765,640',
        'about:blank',
    ],
    { stdout: 'ignore', stderr: 'ignore' },
);
let browser: Awaited<ReturnType<typeof puppeteer.connect>> | null = null;
for (let i = 0; i < 100 && !browser; i++) {
    try {
        const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
        if (res.ok) browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null });
    } catch {
        await sleep(150);
    }
}
if (!browser) {
    chrome.kill();
    throw new Error(`chrome did not open a CDP port on ${PORT}`);
}
const page = await browser.newPage();
await page.setViewport({ width: 765, height: 640 });
page.on('pageerror', e => console.error('[spike] page error:', (e as Error).message));
// Pin the canvas' CSS size. In 'auto' mode the element shrinks when the page's SDK panel reflows,
// which silently moved every hardcoded region (measured: 750x493 half-way through a run) and made
// the scenery clicks miss. `canvasSize=1` sets an explicit 765x503.
await page.evaluateOnNewDocument(() => {
    try {
        localStorage.setItem('canvasSize', '1');
    } catch {}
});
await page.goto(`${GAME_URL}/bot?bot=${BOT}&password=${encodeURIComponent(PASSWORD)}&fps=15`, { waitUntil: 'networkidle2', timeout: 60_000 });

// The panel is chrome, not client: a T3 bot on a real client has no SDK panel to read, and it
// reflows the layout that the pixel regions were measured against.
await page.addStyleTag({ content: '#sdk-panel-container{display:none!important}' });

const canvas = await page.$('canvas');
if (!canvas) throw new Error('no canvas on the page — this spike needs a rendered client');
const box = await canvas.boundingBox();
if (!box) throw new Error('canvas has no box');
if (Math.round(box.width) !== CANVAS.w || Math.round(box.height) !== CANVAS.h) {
    throw new Error(`canvas is ${Math.round(box.width)}x${Math.round(box.height)}, expected ${CANVAS.w}x${CANVAS.h}; ` +
        'the hardcoded regions (minimap, view, chat) are for the client\'s own resolution — resize the viewport instead of guessing');
}

const t0 = Date.now();
let shot = await waitForRendered(page, canvas);
console.log(`[spike] rendered in ${Date.now() - t0} ms; player marker at ${JSON.stringify(playerDot(shot.img))}`);
writeFileSync(join(outDir, 'frame-000.png'), Buffer.from((await canvas.screenshot({ type: 'png' })) as Buffer));

// --- task 1: walk by clicking the minimap -----------------------------------------------------
//
// The first version of this measured the player marker's displacement and got 0/6 at every click.
// The bug was the oracle, not the client: **the minimap is player-centred**, so the marker never
// moves and the map scrolls under it (a frame that looked "frozen" was in fact a 40% scene change).
// The signal that survives is the scene itself: a walk re-draws the whole 3D view, while idle frames
// change 0.7% (water animating, a rat wandering). Threshold 10% has a 10x margin.
//
// What this cannot tell you is *where* the player went. The scroll offset is measurable in principle
// (block matching on the minimap) but this client's map is low-contrast and re-terrained after a
// walk, so the match was unreliable at every window size tried — recorded as a limitation rather
// than dressed up as a direction check.
type WalkAttempt = {
    n: number;
    click: { x: number; y: number };
    /** Clicks issued before one was accepted (1 = first click worked). */
    clicks: number;
    responded: boolean;
    msToResponse: number;
    msToSettle: number;
    viewChanged: number;
    mapChanged: number;
};

const walks: WalkAttempt[] = [];
for (let n = 0; n < ATTEMPTS; n++) {
    const before = await grab(page, canvas);
    const dot = playerDot(before.img);
    if (!dot) {
        console.log(`[spike] walk ${n}: no player marker — stopping the walk task`);
        break;
    }
    // 8-18 px from the centre, cycling the compass points so the bot stays in one neighbourhood.
    // Up to three candidate clicks per move: a click into water or a wall is refused with no
    // feedback a pixel-only agent can see, and retrying elsewhere is what a human does. The retry
    // count is reported — it is the honest cost of not knowing which tiles are walkable.
    const at = Date.now();
    let responded = false;
    let msToResponse = 0;
    let viewChanged = 0;
    let cx = 0;
    let cy = 0;
    let clicks = 0;
    for (let attempt = 0; attempt < 3 && !responded; attempt++) {
        const angle = ((n * 3 + attempt * 97) * Math.PI) / 180 + 0.4;
        const radius = 8 + ((n * 3 + attempt * 2) % 11);
        cx = Math.round(dot.x + Math.cos(angle) * radius);
        cy = Math.round(dot.y + Math.sin(angle) * radius);
        clicks++;
        const clickAt = Date.now();
        await page.mouse.click(cx, cy);
        while (Date.now() - clickAt < Math.round(MOVE_TIMEOUT_MS / 2)) {
            await sleep(200);
            const now = await grab(page, canvas);
            viewChanged = diff(before.img, now.img, VIEW, 18).changed;
            if (viewChanged >= WALK_THRESHOLD) {
                responded = true;
                msToResponse = Date.now() - clickAt;
                break;
            }
        }
    }
    // Wait for the scene to stop moving, so the next attempt measures its own click and not the
    // tail of this one.
    let msToSettle = 0;
    let last = await grab(page, canvas);
    while (Date.now() - at < MOVE_TIMEOUT_MS + 8000) {
        await sleep(300);
        const now = await grab(page, canvas);
        if (diff(last.img, now.img, VIEW, 18).changed < 0.02) {
            msToSettle = Date.now() - at;
            break;
        }
        last = now;
    }
    const mapChanged = diff(before.img, last.img, MINIMAP, 18).changed;
    walks.push({ n, click: { x: cx, y: cy }, clicks, responded, msToResponse, msToSettle, viewChanged, mapChanged });
    console.log(`[spike] walk ${n}: ${clicks} click(s), last (${cx},${cy}) → ` +
        `${responded ? `scene moved ${(viewChanged * 100).toFixed(0)}% in ${msToResponse}ms` : 'no scene change'} ` +
        `(map ${(mapChanged * 100).toFixed(0)}%), settled in ${msToSettle || '>'}ms`);
    await sleep(SETTLE_MS);
}

// --- task 2: click the biggest green blob in the view ----------------------------------------
type SceneryAttempt = { n: number; at: Rect; clicked: boolean; chatChanged: boolean; changedFraction: number; msToResponse: number; sceneMoved: boolean };
const scenery: SceneryAttempt[] = [];
for (let n = 0; n < SCENERY_ATTEMPTS; n++) {
    const before = await grab(page, canvas);
    const blobs = findClusters(before.img, (r, g, b) => {
        if (!isFoliage(r, g, b)) return false;
        const { s, v } = hsv(r, g, b);
        return s > 0.25 && v > 0.25; // saturated foliage, not grey stone
    }, { minPixels: 600, region: VIEW, limit: 12 })
        // A tree is a blob with two dimensions. Without this the top candidates were 80x6 strips of
        // grass along the bottom edge of the view, and every click landed on the ground.
        .filter(b => b.w >= 20 && b.h >= 20)
        // The player stands at the centre of the view, so a blob near it is a short walk. Sorting by
        // distance is the only steering this task does; everything else is colour and area.
        .sort((a, b) => {
            const ca = centroid(a);
            const cb = centroid(b);
            const da = Math.hypot(ca.x - VIEW.x - VIEW.w / 2, ca.y - VIEW.y - VIEW.h / 2);
            const db = Math.hypot(cb.x - VIEW.x - VIEW.w / 2, cb.y - VIEW.y - VIEW.h / 2);
            return da - db;
        });
    if (blobs.length === 0) {
        console.log(`[spike] scenery ${n}: no foliage blob >= 300 px in view`);
        break;
    }
    const target = blobs[n % blobs.length]!;
    const c = centroid(target);
    const at = Date.now();
    await page.mouse.click(c.x, c.y);
    // Poll instead of sleeping a fixed 1.5 s: clicking a tree starts a walk, and the chat line only
    // arrives when the bot gets there. A fixed wait measured the walk distance, not the response.
    let chatChanged = false;
    let changedFraction = 0;
    let msToResponse = 0;
    let sceneMoved = false;
    while (Date.now() - at < 9000) {
        await sleep(300);
        const now = await grab(page, canvas);
        const d = diff(before.img, now.img, CHAT, 18);
        changedFraction = Math.max(changedFraction, d.changed);
        if (diff(before.img, now.img, VIEW, 18).changed >= WALK_THRESHOLD) sceneMoved = true;
        if (d.changed > 0.01) {
            chatChanged = true;
            msToResponse = Date.now() - at;
            break;
        }
    }
    scenery.push({ n, at: target, clicked: true, chatChanged, changedFraction, msToResponse, sceneMoved });
    console.log(`[spike] scenery ${n}: clicked foliage ${target.w}x${target.h} at (${c.x},${c.y}); ` +
        `chat ${chatChanged ? `responded after ${msToResponse}ms` : 'no change'}, scene moved ${sceneMoved}`);
    if (n === 0) writeFileSync(join(outDir, 'scenery-click.png'), Buffer.from((await canvas.screenshot({ type: 'png' })) as Buffer));
    await sleep(800);
}

writeFileSync(join(outDir, 'final.png'), Buffer.from((await canvas.screenshot({ type: 'png' })) as Buffer));
await browser.disconnect();
chrome.kill();

// --- the numbers ------------------------------------------------------------------------------
const median = (xs: number[]): number => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : 0);
const okWalks = walks.filter(w => w.responded);
const walkSpan = walks.length ? walks.reduce((sum, w) => sum + (w.msToSettle || MOVE_TIMEOUT_MS) + SETTLE_MS, 0) : 1;
const sceneryHit = scenery.filter(s => s.chatChanged).length;
const summary = {
    bot: BOT,
    at: new Date().toISOString(),
    canvas: CANVAS,
    walk: {
        attempts: walks.length,
        responded: okWalks.length,
        successRate: walks.length ? okWalks.length / walks.length : 0,
        medianMsToResponse: median(okWalks.map(w => w.msToResponse)),
        medianMsPerAction: median(walks.map(w => w.msToSettle || MOVE_TIMEOUT_MS)),
        actionsPerMinute: walkSpan > 0 ? (walks.length * 60_000) / walkSpan : 0,
        mapAlsoChanged: walks.filter(w => w.mapChanged >= 0.05).length,
        clicksIssued: walks.reduce((n, w) => n + w.clicks, 0),
        movesPerClick: walks.reduce((n, w) => n + w.clicks, 0) ? walks.filter(w => w.responded).length / walks.reduce((n, w) => n + w.clicks, 0) : 0,
        clicksPerMinute: walkSpan > 0 ? (walks.reduce((n, w) => n + w.clicks, 0) * 60_000) / walkSpan : 0,
    },
    scenery: {
        attempts: scenery.length,
        chatResponded: sceneryHit,
        responseRate: scenery.length ? sceneryHit / scenery.length : 0,
    },
    artifacts: outDir,
};
writeFileSync(join(outDir, 'summary.json'), JSON.stringify({ ...summary, walks, scenery }, null, 2) + '\n');

console.log('\n=== T3 spike ===');
console.log(`canvas            ${CANVAS.w}x${CANVAS.h} (client resolution)`);
console.log(`walk (minimap)    ${okWalks.length}/${walks.length} produced a scene change ` +
    `(${(summary.walk.successRate * 100).toFixed(0)}%), median ${summary.walk.medianMsToResponse}ms to respond, ` +
    `${summary.walk.medianMsPerAction}ms per action, ${summary.walk.actionsPerMinute.toFixed(1)} actions/min, ` +
    `${summary.walk.mapAlsoChanged}/${walks.length} also scrolled the minimap, ` +
    `${summary.walk.clicksIssued} clicks issued (${(summary.walk.movesPerClick * 100).toFixed(0)}% of clicks produced a move, ` +
    `${summary.walk.clicksPerMinute.toFixed(1)} clicks/min)`);
console.log(`scenery (foilage) ${sceneryHit}/${scenery.length} produced a chat response (${(summary.scenery.responseRate * 100).toFixed(0)}%)`);
console.log(`artifacts         ${outDir}`);
