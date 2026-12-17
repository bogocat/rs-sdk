# Unmerged upstream submissions worth mining (surveyed 2026-11-28)

Our fork was level with `upstream/main` (0 commits behind) when this was taken, so
everything below is work that exists *only* in an open or closed PR / fork. Sorted by what it
does for us.

## Applied to our fork (cherry-picked, typecheck + tests green)

| PR | author | what | why we took it |
| --- | --- | --- | --- |
| [#118](https://github.com/MaxBittker/rs-sdk/pull/118) | yocontra | `feat(content): dairy cows can be milked` — adds `[opnpc1,cow] → @give_milk` in `area_lumbridge/scripts/cow.rs2` and moves the cow npc configs into the area file (op1=Milk) | closes the exact gap I hit with Cook's Assistant: the wiki says "dairy cow", the live cow had no Milk option. **Closed, not merged** — the code was still fetchable |
| [#117](https://github.com/MaxBittker/rs-sdk/pull/117) | yocontra | `fix(webclient): show NPC dialog choices that only have text` | our quest dialogs see pages where the only "option" is a bare continue line; this is that bug |
| [#131](https://github.com/MaxBittker/rs-sdk/pull/131) | Giftedx | `fix(webclient): read a queued LOGOUT before a close counts as a disconnect` | our `batch.sh` repeatedly logged "session did not end via logout — playtime still accruing" when the logout click *had* been sent. Ships a 5-test suite that passes here |
| [#75](https://github.com/MaxBittker/rs-sdk/pull/75) | milimithrandir | `fix(build): match pack checksums to rs-sdk custom content` | would remove the `BUILD_VERIFY=false` hack. **Partial for us**: after applying, `.loc` passes but `.obj` still mismatches on our content, so local builds still set the flag. The approach (verify against rs-sdk's content, not vanilla) is right |
| [#47](https://github.com/MaxBittker/rs-sdk/pull/47) | MaxBittker | `Serialize execute_code sessions per bot` — re-implemented in our `mcp/execute-code.ts` (per-bot FIFO + quiescence hold + `disconnect_bot` interrupt, all tested in `mcp/execution.test.ts`), plus their `mcp/tsconfig.json` + `typecheck:mcp` | the **in-process** half of the sharing problem: same-bot `execute_code` calls no longer interleave mutations. The **cross-process** half is still open — a detached `runScript` runner owns the socket and MCP reads stale state; this queue does not cross process boundaries |

## Port next — highest value for hero accounts

| PR | author | what | note |
| --- | --- | --- | --- |
| [#74](https://github.com/MaxBittker/rs-sdk/pull/74) | wheredidmyantsgo | `feat(sdk,webclient): publish quest progress and quest points in bot state` (+259, additive: `sdk/types.ts`, `StateCollector`, `bot/types.ts`, two test files) | **This is the gap our hero plan works around.** `BotWorldState` has no quest state, so `quest-lib.ts` keeps its own ledger and guesses at progress. Marked CONFLICTING only because it predates newer main; the change is additive, so a manual port is realistic (~1 h) and would let heroes read `state.quests` + quest points instead of trusting a JSON file |
| [#14](https://github.com/corpandrew) — closed | corpandrew | `Enable quest status via varps` (very large, stale) | the deeper version of the same idea (varp-based). Mine for how quest vars are exposed, don't cherry-pick |
| [#54](https://github.com/MaxBittker/rs-sdk/pull/54) — closed | productiongiga-stack | `feat(trainer): observe layer + wiki resources + Cook's Assistant` (+2.9k: `scripts/run-progressive.ts`, `scripts/wiki-index.ts`, `scripts/wiki-world.ts`, a progressive API, `bots/progressive/script.ts`) | someone already built a progressive trainer *and* Cook's Assistant. Ours is different in shape (plan.json + supervisor + ledger), but this is the best source of ideas for wiki indexing and a task API |
| [#108](https://github.com/MaxBittker/rs-sdk/pull/108) | barthuijgen | `feat(sdk): action observer hook for tracked bot/sdk calls` (`sdk/tracked.ts`, MCP hooks) | cleaner than our hand-rolled proxy at the MCP layer; could replace part of `sdk/observe.ts` for agent-driven runs |
| [#39](https://github.com/MaxBittker/rs-sdk/pull/39) | MaxBittker | `Add player-to-player trade API` | ours already has `tradeWith`/`offerTradeItems`/`acceptTrade`, so this is superseded — but it documents the intended trade shape for the hivemind/supply plan |

## Useful later (small, clean, not urgent)

| PR | what |
| --- | --- |
| [#62](https://github.com/MaxBittker/rs-sdk/pull/62) | `pathfinding: never auto-route through the Al Kharid toll gate` — we will hit this the moment a bot walks to Al Kharid (also #64: learnings on the toll gate + adamantite census) |
| [#42](https://github.com/MaxBittker/rs-sdk/pull/42) | `feat(hiscores): add XP column` — I had to conclude the board has rank/level/playtime only; this adds XP |
| [#79](https://github.com/MaxBittker/rs-sdk/pull/79) | `NODE_LEVELUP_INTERFACE` opt-out — level-up dialogs are what eat our action queues |
| [#126](https://github.com/MaxBittker/rs-sdk/pull/126) | `sendUseInterfaceItem` (OPHELD on any inventory component) — quest/machine UIs |
| [#127](https://github.com/MaxBittker/rs-sdk/pull/127) / [#132](https://github.com/MaxBittker/rs-sdk/pull/132) | worldfeed v2: zone state incl. **fires, stumps, doors, ground items** — better spectator views, and ground-item visibility for the recovery-runner idea |
| [#123](https://github.com/MaxBittker/rs-sdk/pull/123) | validate action numbers / config lists reject unknown ids — safer bulk actions |
| [#120](https://github.com/MaxBittker/rs-sdk/pull/120) | wiki map squares named from world-map labels (1.9k lines) — better location docs for hero routing |
| [#89](https://github.com/MaxBittker/rs-sdk/pull/89), [#85](https://github.com/MaxBittker/rs-sdk/pull/85), [#130](https://github.com/MaxBittker/rs-sdk/pull/130) | Windows/CRLF bot-template fixes — irrelevant on tower, relevant if anyone runs this on a Mac |
| [#67](https://github.com/MaxBittker/rs-sdk/pull/67), [#76](https://github.com/MaxBittker/rs-sdk/pull/76), [#105](https://github.com/MaxBittker/rs-sdk/pull/105)–[#109](https://github.com/MaxBittker/rs-sdk/pull/109) | hiscore time freeze, screenshot uploads, gateway origin derivation, client-kind reporting, engine/gateway URL overrides, `bots/` path resolution |

## What this survey says about working with upstream

- **Half the queue is small, clean and immediately useful** (#117, #131, #75 applied in one
  sitting; #118 was closed yet still fetchable and it fixed a content gap we had already
  independently discovered).
- **The two biggest blockers we invented workarounds for already had open fixes**:
  quest state (#74, still open) and MCP/script concurrency (#47 — the in-process
  half is applied; the cross-process contention between a detached runner and
  MCP is still open). Porting #74 would let the hero ledger stop guessing.
- **Prefer fetching the PR by ref, not by branch name**: `git fetch upstream pull/<n>/head:pr-<n>`
  works for closed PRs too — #118 is closed and still merged fine as a cherry-pick.
- Contributing back is cheap here: our `quest-lib.ts` dialog-intent scoring, the tiered
  firemaking table (server-vs-wiki), and the food chain (net spot + campfire cooking) are
  exactly the kind of thing this repo accepts PRs for.
