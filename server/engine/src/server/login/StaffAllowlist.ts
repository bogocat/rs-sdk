// Who gets staff on a world with no login server.
//
// There is no login server on the local world (`Environment.login.enabled = false`), so no `account`
// row is consulted and `staffmodlevel` has to be decided in the login thread. Upstream auto-granted
// dev staff on non-production worlds; this fork turned that off because the local world is publicly
// reachable — which left no way to grant staff at all, and `::tele`, `::getvar` and `::getcoord` all
// need `staffModLevel >= 2`.
//
// So: an explicit allowlist, off unless the operator sets it.
//
//   STAFF_USERNAMES="bogocat,w06,laser link" STAFF_LEVEL=3 scripts/local-world.sh start
//
// **Names are compared in the engine's own canonical form.** A player types "laser link"; the
// engine base37-encodes it to `laser_link` (`toSafeName`, `util/JString.ts:61`) before the login
// thread sees it and before it becomes `data/players/main/laser_link.sav`. An allowlist that only
// matched the typed spelling would silently grant nothing, so both sides are folded to the same
// form here: lower-cased, whitespace runs -> `_`, and any other non-alphanumeric dropped.

/** The canonical spelling the engine uses for a username (see `toSafeName` in util/JString.ts). */
export function canonicalUsername(name: string): string {
    return name
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '_')
        .replace(/[^a-z0-9_]/g, '');
}

/**
 * Staff level for `username`, from the environment.
 *
 * `STAFF_USERNAMES` is a comma-separated allowlist (either spelling of a name works) and
 * `STAFF_LEVEL` the level it grants (default 2 = J-mod). Unset means nobody is staff, which is the
 * only safe default: the allowlist checks a *username*, and a username is not a credential.
 */
export function staffLevelFor(
    username: string | undefined,
    allow: string | undefined = process.env.STAFF_USERNAMES,
    level: string | number | undefined = process.env.STAFF_LEVEL,
): number {
    if (!username) return 0;
    const allowed = (allow ?? '')
        .split(',')
        .map(v => canonicalUsername(v))
        .filter(Boolean);
    if (allowed.length === 0) return 0;
    if (!allowed.includes(canonicalUsername(username))) return 0;
    const parsed = Math.trunc(Number(level ?? 2));
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 2;
}
