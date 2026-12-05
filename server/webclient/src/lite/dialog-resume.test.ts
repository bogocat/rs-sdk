import { describe, expect, test } from 'bun:test';

import './dom-shim.js';
import Packet from '#/io/Packet.js';
import IfType from '#/config/IfType.js';
import { LiteClient } from './LiteClient.js';
import { clickDialogOption } from './actions.js';
import { captureBaseInterfaces, resetBaseInterfaces } from './interfaces.js';

// The RESUME latch, and why it must expire (#38).
//
// `resumedPauseButton` stops a second RESUME for a pause that was already answered — a duplicate
// re-picks the previous choice server-side. Every legitimate outcome clears it on the next packet:
// IF_OPENCHAT for the next page, IF_CLOSE when the script ends. What is *not* legitimate is a latch
// that survives with no new page, because the refusal is local: `clickDialogOption` returns false
// without writing anything, so the dialog can never advance again — same page forever, no message,
// no server reply. That is the shape that made Father Urhney's replacement-amulet conversation look
// like a server script that had died mid-way.
//
// The fix is an age: after ~1s with no new page the RESUME was lost, so another is allowed.

function client(): LiteClient {
    resetBaseInterfaces();
    captureBaseInterfaces();
    const c = new LiteClient({
        connection: { out: new Packet(new Uint8Array(64)), isClosed: false } as never,
        locIndex: {} as never,
        username: 'resume-test',
        password: 'x'
    });
    c.ingame = true;
    // A bare "continue" page: no children, so no pending choice to answer.
    IfType.list[9500] = { id: 9500, children: [], text: 'Click here to continue' } as never;
    c.chatModalId = 9500;
    return c;
}

describe('dialog resume latch', () => {
    test('a continue while one is in flight is refused locally, and writes nothing', () => {
        const c = client();
        expect(clickDialogOption(c, 0)).toBe(true);
        expect(c.resumedPauseButton).toBe(true);

        const bytes = c.out.pos;
        expect(clickDialogOption(c, 0)).toBe(false);
        expect(c.out.pos).toBe(bytes); // refused before the write, so the server never sees it
    });

    test('a latch older than the stale window is allowed to re-send', () => {
        const c = client();
        expect(clickDialogOption(c, 0)).toBe(true);

        // Simulate the missing page: the flag is still set, a second or more of client cycles has
        // passed with no IF_OPENCHAT to clear it.
        c.cycle.value += 500;
        const bytes = c.out.pos;
        expect(clickDialogOption(c, 0)).toBe(true);
        expect(c.out.pos).toBeGreaterThan(bytes);
        expect(c.resumedPauseButtonAt).toBe(c.loopCycle);
    });

    test('a page arriving clears the latch, so the next continue is immediate', () => {
        const c = client();
        expect(clickDialogOption(c, 0)).toBe(true);
        // IF_OPENCHAT's handler does exactly this.
        c.resumedPauseButton = false;
        expect(clickDialogOption(c, 0)).toBe(true);
    });
});
