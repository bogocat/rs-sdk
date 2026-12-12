# T3 spike — driving the game from pixels, and what it cost

Epic #43 item 6. The deliverable was **a number, not a bot**, so this is the number, the method, and
the three times the measurement lied.

Status: **done 2026-12-12.** Instrument: `scripts/vision-spike.ts` over `scripts/lib/vision.ts`
(PNG decode, colour clusters, frame diff, block matching). Tests:
`scripts/test/vision.test.ts` (14).

---

## 1. What was measured

T3 per `docs/DIRECTIVE.md` §2 is "screenshots + mouse/keyboard". The spike therefore:

- launches **its own** Chromium and attaches over CDP (`puppeteer.connect`, not `puppeteer.launch` —
  see §4), logs in through the client page like a person would, and screenshots the **canvas element**
  (765×503, the client's own resolution);
- never touches the SDK: no `sdk.getState()`, no `bot.*`, no `window.gameClient`, no cache, no
  world files. Every decision below comes from a decoded PNG;
- runs two tasks with visibly checkable outcomes:

| task | what the agent does | success signal (pixels) |
| --- | --- | --- |
| **walk** | find the player marker on the minimap, click a point 8–18 px away | the 3D view re-draws (a walk scrolls the whole scene) |
| **scenery** | find the largest foliage blob near the middle of the view, click its centre | the chat region gains a line (typically "You chop the tree.") |

Each move gets up to 3 candidate clicks, because a click into water or a wall is refused **with no
feedback a pixel-only agent can see** — retrying is what a human does, and the retry count is
reported rather than hidden.

## 2. The numbers (final run: `rsntest01`, Lumbridge east bank)

```
canvas            765x503 (client resolution)
rendered          3.1 s from navigation to a drawn world + player marker
walk (minimap)    20/20 produced a scene change (100%)
                  median 313 ms from click to visible motion
                  4.85 s per settled move (waits for the scene to stop moving)
                  12.5 settled moves/min, 20.7 clicks/min
                  33 clicks issued for 20 moves -> 61% of clicks produced a move
                  20/20 also scrolled the minimap (independent corroboration)
scenery (foliage) 5/6 produced a chat response (83%), 390-780 ms after the click
                  the 1 miss was a 414x225 blob whose centre was not reachable
```

Variance, from the four runs that got this far: walk success 100% (20/20 ×2), 94% (15/16), 75%
(9/12 with an older, stricter threshold), and **20%** in one run that started on the river bank — see
§3. Scenery was 5/6 twice and 0/6 twice, both failures being "no tree was in view where that account
was standing" (verified by keeping the final frame).

So the honest summary for the epic: **T3 can drive this client**, at ~12 settled actions/minute and
~100% observable success on a movement primitive, with a hard limit that the agent cannot tell
walkable ground from water at minimap scale and has to retry ~40% of its clicks.

## 3. Three times the measurement lied

1. **The first oracle was wrong, not the client.** The first version of the walk task measured the
   player marker's displacement on the minimap and scored **0/6 at every click**, each click
   "timing out" after 6 s. The marker never moves: the minimap is **player-centred** and the map
   scrolls under it. A frame that read "frozen" was in fact a 33–48% scene change. Fixed by measuring
   the 3D view instead, with an idle control (0.7% change in 3 s) giving a 10× margin.
2. **The canvas is not a fixed size.** In the page's default "auto" canvas mode the element shrank
   from 765×503 to 750×493 when the SDK panel reflowed *mid-run*, silently moving every hardcoded
   region: the scenery clicks then landed on the wrong pixels and scored 0/6. Fixed by pinning
   `canvasSize=1` (and hiding the panel), plus a `grab()` that refuses a frame of the wrong size and
   a `diff()` that compares the overlap instead of throwing.
3. **"Green pixels > 500" was a predicate that could not be false where it mattered.** Waiting for a
   rendered world required foliage, and failed at the Lumbridge chapel — which is mostly stone. It
   now requires the player marker plus a drawn view (non-black pixels), which is what "we are in a
   world" actually means.

A fourth, smaller one: blob detection took 80×6 strips of grass along the bottom edge for trees, so
every "tree" click hit the ground. Candidates now need two dimensions (≥20×20, ≥600 px).

## 4. Two build notes worth keeping

- **`puppeteer.launch()` does not work under bun on this box**: its browser manager pulls
  `@puppeteer/browsers` → `proxy-agent`, whose CJS interop throws
  `(0, debug_1.default) is not a function`. Spawning Chrome yourself and connecting over CDP
  (`--remote-debugging-port`) sidesteps it — and is the more honest shape anyway, since T3 is
  supposed to drive a client rather than a browser-manager abstraction.
- The bundled-Chrome lookup wants a version that is not installed; the spike resolves the newest
  `~/.cache/puppeteer/chrome/*` (or `PUPPETEER_EXECUTABLE_PATH`, or `/usr/bin/chromium`).

## 5. What a real T3 agent would need next

In rough cost order, each with the observation that would falsify it:

1. **Template detection instead of colour blobs** for interactables — a "tree" is a 30×40 sprite from
   the cache, not a green region. Falsified by: a template matcher that finds trees in 3 different
   terrains where the blob detector finds grass.
2. **OCR or template-read chat** — "You get some logs." is the current best evidence of a game
   effect, and it is read as "the chat region changed". Falsified by: reading 10 known messages off
   the chat box with 0 errors.
3. **A walkability prior** for the minimap. 40% of clicks are refused silently; a per-map-pixel
   walkability prior (learned by trying, like `danger-observed.ts` learns threat) would turn that
   into ~1.0 clicks per move.
4. **A RuneLite-on-OSRS reference** for T2-on-a-third-party-client (epic #43's open question). T3 is
   the fallback for clients we cannot instrument at all, and this spike shows it works — but at
   ~12 actions/min it is for coverage, not volume, exactly as the directive predicted.

## 6. Reproduce

```bash
# a bot standing somewhere with open ground (the fleet's positions drift)
bun scripts/vision-spike.ts --bot rsntest01 --attempts 20 --scenery 6
# artifacts: runs/vision-spike-<stamp>/{frame-000,final,scenery-click,summary.json}
```

Every run leaves its frames and a `summary.json` with per-attempt rows, so a claim in this document
can be checked against the pixels it came from.
