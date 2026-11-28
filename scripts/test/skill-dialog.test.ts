// The make-X dialog layout, pinned to what a live fletching dialog actually published.
//
// Measured 2026-11-28 with `bots/_template/fletch_probe.ts` on the local world:
//
//   1 Make X | 2 Make 10 | 3 Make 5 | 4 "15 Arrow Shafts"
//   5 Make X | 6 Make 10 | 7 Make 5 | 8 "Short Bow"
//   9 Make X | 10 Make 10 | 11 Make 5 | 12 "Long Bow"
//
// The named button is make-1, which is why the SDK's name-matching resolver can only make one
// item per dialog: 231 ticks/bow measured, against 37 ticks/bow through the quantity button.

import { describe, expect, test } from 'bun:test';

import { groupFor } from '../../bots/_template/skill-dialog';

const LIVE_DIALOG = [
    { index: 1, text: 'Make X' },
    { index: 2, text: 'Make 10' },
    { index: 3, text: 'Make 5' },
    { index: 4, text: '\n\n\n\n15 Arrow Shafts' },
    { index: 5, text: 'Make X' },
    { index: 6, text: 'Make 10' },
    { index: 7, text: 'Make 5' },
    { index: 8, text: '\n\n\n\nShort Bow' },
    { index: 9, text: 'Make X' },
    { index: 10, text: 'Make 10' },
    { index: 11, text: 'Make 5' },
    { index: 12, text: '\n\n\n\nLong Bow' },
];

describe('skill dialog grouping', () => {
    test('finds the quantity buttons that belong to the named product', () => {
        expect(groupFor(LIVE_DIALOG, 'long bow')?.map(o => o.index)).toEqual([9, 10, 11, 12]);
        expect(groupFor(LIVE_DIALOG, 'short bow')?.map(o => o.index)).toEqual([5, 6, 7, 8]);
        expect(groupFor(LIVE_DIALOG, 'arrow shaft')?.map(o => o.index)).toEqual([1, 2, 3, 4]);
    });

    test('the make-10 button is the second of its group, not index 2 overall', () => {
        const group = groupFor(LIVE_DIALOG, 'long bow')!;
        expect(group.find(o => /^make 10$/i.test(o.text.trim()))?.index).toBe(10);
    });

    test('an absent product is null, not the first group', () => {
        expect(groupFor(LIVE_DIALOG, 'yew long bow')).toBeNull();
    });

    test('labels with the dialog padding still match', () => {
        // The live labels carry leading newlines; matching must not depend on them.
        expect(groupFor(LIVE_DIALOG, 'long bow')![3]!.text).toContain('Long Bow');
    });
});
