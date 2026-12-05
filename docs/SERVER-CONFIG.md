# Server config & commands — what changes need a restart

Three layers, in priority order. **Anything in layers 1 and 2 is read once at boot: restart the
engine** (`scripts/local-world.sh stop && scripts/local-world.sh start`). Layer 3 is live.

| layer | where | read | restart? |
| --- | --- | --- | --- |
| **1. `env` overrides** | `NODE_*`, `WEB_PORT`, `WORLD_FEED*`, `GE_ENABLED` … set by `scripts/local-world.sh` | `Environment.ts` (boot) | **yes** |
| **2. `world.json`** | `server/engine/data/config/world.json` (absent = the defaults in `WorldConfig.ts`) | `WorldConfig.ts` (boot) | **yes** |
| **3. in-game `::` commands** | typed in-game, staff rights required | `ClientCheatHandler.ts` | **no** — except `::reboot` |

Env vars win over `world.json`; absent keys fall back to `world.json`, then to the code defaults
(`Environment.ts:6-10`, `WorldConfig.ts:mergeConfig`).

## 1/2. Knobs and their defaults

### Worth knowing first

| knob | default here | effect |
| --- | --- | --- |
| `NODE_TICKRATE` / `node.tickRate` | **100 ms** (upstream 400, 2004 RS 600) | everything runs faster in wall-clock time — see LOCAL-WORLD.md "why it feels sped up" |
| `node.xpRate` / `NODE_XPRATE` | **25** (2004: 1) | every xp grant is multiplied |
| `node.members` / `NODE_MEMBERS` | **true** | accounts are auto-upgraded to members on login (members content is open) |
| `web.port` / `WEB_PORT` | **8888** | the game + web client port |
| `web.managementPort` | 8898 | management/health endpoints |
| `node.port` | 43594 | the game protocol port |
| `node.id` | 10 | world id |
| `node.profile` | `main` | which `data/players/<profile>/` directory holds the saves |
| `node.maxConnected` | 1000 | player cap |
| `node.maxMessageLength` | 400 | chat length cap (hard ceiling ~509 by wire format) |
| `node.debugProcChar` | `~` | debugproc prefix inside chat |
| `node.hopTime` | 45000 ms | world-hop cooldown |
| `node.rateLimitAddressLogin` / `…DeviceLogin` | 30 / 5 | login rate limits |
| `node.clientRoutefinder` | true | client-side pathfinding |
| `node.objRevealTicks` / `objDespawnScale` | 100 / 100 | dropped-item visibility delay and despawn scaling |
| `website.registration` | true | whether the *website* offers registration (the login server auto-registers regardless — see LOCAL-WORLD.md) |
| `db.backend` | `sqlite` | `data/players` + `db.sqlite` |
| `build.verify` / `verifyPack` | true | pack CRC verification at build (our content needs `BUILD_VERIFY=false` — server/PATCHES.md) |
| `easyStartup` / `EASY_STARTUP` | false | skip some startup work |

### rs-sdk-only keys (read straight from env, `Environment.ts:37-64`)

| key | default | effect |
| --- | --- | --- |
| `GE_ENABLED` | true | Grand Exchange on/off — *"Restart the engine after changing this flag; no cache rebuild is required"* |
| `NODE_WS_ONDEMAND` | true | assets over the game socket; **must stay true** or the bot client stalls at ~60% |
| `NODE_INFINITE_RUN` | true | run energy never drains |
| `NODE_PROFANITY_FILTER` | true | chat censoring (also injected into the browser client; the lite client reads `PROFANITY_FILTER` from `bot.env` instead) |
| `NODE_RANDOM_EVENTS` | false | random events |
| `NODE_DEBUG_SOCKET` | false | relaxes the 500 ms/1000 ms socket timeouts to 60 s (for bot background tabs) |
| `HISCORES_WEB_PORT` | 8889 | hiscores web listener |
| `HISCORES_HIDDEN_NAMES` | — | comma list excluded from hiscores |
| `BANNED_USERNAME_WORDS` | — | comma list rejected at registration |
| `WORLD_FEED` | false | read-only spectator feed on `ws /worldfeed` |
| `WORLD_FEED_TOKEN` | — | required `?token=` when set |
| `WORLD_FEED_MAX_CLIENTS` / `WORLD_FEED_IDLE_TIMEOUT_MS` | 128 / 120000 | feed limits |
| `WEB_SOCKET_TOKEN_PROTECTION` | false | token on the web socket |

## 3. In-game commands (`::`, `ClientCheatHandler.ts`)

Staff rights required. Live — no restart.

**How you get staff on this world.** There is no login server, so no `account` row is consulted and
`staffmodlevel` is decided at login in `LoginThread.ts`. Upstream auto-granted dev staff on
non-production worlds; this fork had turned that off (the local world is publicly reachable), which
left *no* way to grant it at all. It is now an explicit allowlist:

```bash
# staff for these accounts (level 2 = J-mod: ::tele, ::getvar, ::getcoord; 3 adds ::setvar)
STAFF_USERNAMES=bogocat,w06 STAFF_LEVEL=3 bash scripts/local-world.sh start
```

- `STAFF_USERNAMES` is comma-separated and case-insensitive; unset means nobody is staff. Names are
  matched in the engine's canonical form, so `laser_link`, `laser link` and `Laser Link` are the same
  account (`canonicalUsername` in `src/server/login/StaffAllowlist.ts`). **Write the underscore form** —
  a space survives quoting in `bash` but not everywhere you will want to repeat this.
- `STAFF_LEVEL` defaults to 2. Levels: 2 = `::tele`/`::getvar`/`::getcoord`, 3 = `::setvar` and the
  content-side admin checks, 4 = `::` debug procs on a non-production world.
- The value is read **at login** — set it before `start`, and re-login after changing it.
- **Never set it on a world strangers can join.** It is an allowlist of usernames, and the name is
  the only credential it checks.
- From a bot: `CMD="::getcoord" bash scripts/batch.sh <bot> cheat.ts` (the lite client routes a
  leading `::` to CLIENT_CHEAT, so `sdk.say()` is the whole protocol).

`::getvar` is the oracle the quest work never had: `::getvar waterfall_quest` answers `10` (complete)
and `::getvar pillar_waterfall_quest` answers `524286` = the low 18 bits set, i.e. all six pillars ×
three runes — the condition we had previously *inferred* from message text.

**Three ways it is silent, and only one of them is a bug** (#41):

1. **The account is not in `STAFF_USERNAMES`.** Every `::` command is ignored with no message at all
   (the handler body is behind `staffModLevel >= 3`), so *every* name reads as "broken" — including
   the ones that work on a staff account. Measured 2026-12-05: on `w20` (not staff) all five of
   `prieststart`/`ernestlever`/`haunted`/`waterfall_quest`/`pillar_waterfall_quest` gave no reply; on
   `w06` (staff) all five answered.
2. **The name does not exist.** Prints `unknown variable <name>` (added 2026-12-05 — it used to
   return silently, indistinguishable from case 1).
3. **`varp.protect` is set and the player is busy** — prints "Please finish what you are doing first."

Both plain varps and varbits answer; `getvar` checks the varbit registry first, so a name that is
both resolves as a varbit. `bots/_template/getvar_probe.ts` asks a list of names on whatever account
it is handed (`VARS=... bash scripts/batch.sh <bot> getvar_probe.ts`), which is how the table above
was produced.

| command | does |
| --- | --- |
| `::speed <ms>` | **set the tickrate live** (min 20 ms) — the only way to change it without a restart |
| `::tele <level>,<mapX>,<mapZ>,<localX>,<localZ>` / `::teleto <player>` | teleport (note the coord form, not x/z/level) |
| `::give <item> [n]` / `::givemany` / `::giveother` / `::givecrap` | items |
| `::setstat <skill> <lvl>` / `::advancestat` / `::setvar` / `::getvar` / `::setvarother` / `::getvarother` | skills and varps |
| `::npcadd <id>` / `::locadd <id>` / `::serverdrop` | spawn NPCs/locs, drop items |
| `::getcoord` / `::minme` / `::fly` / `::setvis` | position & appearance |
| `::broadcast <msg>` / `::kick` / `::ban` / `::mute` / `::naive` | moderation |
| `::reload` | **reload content scripts (`.rs2`) without a restart** |
| `::rebuild` | rebuild compiled content |
| `::snapshot` | force a world snapshot |
| `::reboot` / `::slowreboot` | restart the engine (the one command that *is* a restart) |

## Related, and what needs what

| change | needs |
| --- | --- |
| `.rs2` content script edit | `::reload` (or `::rebuild` for compiled changes) |
| `world.json` / `NODE_*` value | **engine restart** |
| tickrate only, temporarily | `::speed <ms>` live |
| web client bundle (`server/webclient`) | `scripts/local-world.sh build` + browser reload; the lite runner must restart (it exits 3 on a client revision bump) |
| anything in `sdk/` or `scripts/` | nothing — those are the bot side |

Everything above was read from `Environment.ts`, `WorldConfig.ts`, `ClientCheatHandler.ts` and
`scripts/local-world.sh` on 2026-11-30; `world.json` does not exist in this checkout, so the
`WorldConfig.ts` defaults are what is in force.
