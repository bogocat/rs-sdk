// The staff allowlist on a world with no login server (see src/server/login/StaffAllowlist.ts).
//
// The case that motivated the canonical form: a player types "laser link", the engine base37-encodes
// it to `laser_link` before the login thread sees it, so an allowlist that only matched the typed
// spelling would grant nothing and fail silently — staff looked broken, not misconfigured.

import { describe, expect, test } from 'bun:test';

import { canonicalUsername, staffLevelFor } from '#/server/login/StaffAllowlist.js';

describe('canonicalUsername', () => {
    test('spaces become underscores, the way the engine base37-encodes a name', () => {
        expect(canonicalUsername('laser link')).toBe('laser_link');
        expect(canonicalUsername('Laser Link')).toBe('laser_link');
        expect(canonicalUsername('  laser   link  ')).toBe('laser_link');
        expect(canonicalUsername('laser_link')).toBe('laser_link');
        expect(canonicalUsername('Bogocat')).toBe('bogocat');
    });
});

describe('staffLevelFor', () => {
    test('granted when the allowlist matches in either spelling', () => {
        expect(staffLevelFor('laser_link', 'laser link', 3)).toBe(3);
        expect(staffLevelFor('laser_link', 'laser_link', 3)).toBe(3);
        expect(staffLevelFor('BOGOCAT', 'bogocat,w06', 2)).toBe(2);
        expect(staffLevelFor('w06', 'bogocat, w06', undefined)).toBe(2);
    });

    test('nobody is staff when the allowlist is unset or empty', () => {
        expect(staffLevelFor('bogocat', undefined, 3)).toBe(0);
        expect(staffLevelFor('bogocat', '', 3)).toBe(0);
        expect(staffLevelFor('bogocat', ' , , ', 3)).toBe(0);
    });

    test('a name not on the list gets nothing, and the default level is J-mod', () => {
        expect(staffLevelFor('w17', 'bogocat,w06', 3)).toBe(0);
        expect(staffLevelFor(undefined, 'bogocat')).toBe(0);
        expect(staffLevelFor('bogocat', 'bogocat', undefined)).toBe(2);
        expect(staffLevelFor('bogocat', 'bogocat', 'not-a-number')).toBe(2);
        expect(staffLevelFor('bogocat', 'bogocat', -5)).toBe(0);
    });
});
