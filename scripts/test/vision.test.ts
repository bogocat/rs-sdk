// The T3 vision layer: pixels in, facts out (`docs/DIRECTIVE.md` §2, epic #43 item 6).
//
// These tests matter more than usual because the spike's numbers are only as trustworthy as the
// primitives under them. Two of the bugs the spike actually hit are pinned here:
//
//   - a decoder that silently mis-reads a row would make every colour count wrong, so the round trip
//     is checked pixel by pixel against a synthetic PNG;
//   - the minimap is *player-centred*, so "did the player move" cannot be measured by watching the
//     marker. `bestOffset` is the primitive that can answer it, so its ability to recover a known
//     shift (and to reject the static marker) is tested directly.

import { describe, expect, test } from 'bun:test';
import { bestOffset, blit, centroid, countColour, crop, decodePng, diff, encodePng, fillRect, findClusters, hsv, pixel, solidImage } from '../lib/vision';

describe('PNG round trip: the decoder reads what the encoder wrote', () => {
    test('RGBA pixels survive encode → decode exactly', () => {
        const img = solidImage(5, 4, 10, 20, 30);
        fillRect(img, { x: 1, y: 1, w: 2, h: 2 }, 200, 100, 50);
        const back = decodePng(encodePng(img));
        expect(back.width).toBe(5);
        expect(back.height).toBe(4);
        expect(pixel(back, 0, 0)).toEqual([10, 20, 30, 255]);
        expect(pixel(back, 1, 1)).toEqual([200, 100, 50, 255]);
        expect(pixel(back, 2, 2)).toEqual([200, 100, 50, 255]);
        expect(pixel(back, 3, 3)).toEqual([10, 20, 30, 255]);
    });

    test('a real screenshot-sized image decodes to the right dimensions', () => {
        // 765x503 is the client's own canvas; a row-length bug shows up here and not on 5x4.
        const img = solidImage(765, 503, 3, 4, 5);
        fillRect(img, { x: 0, y: 502, w: 765, h: 1 }, 250, 250, 250); // a full last row of white
        const back = decodePng(encodePng(img));
        expect(back.width).toBe(765);
        expect(countColour(back, (r, g, b) => r > 240 && g > 240 && b > 240)).toBe(765);
    });

    test('garbage is rejected instead of decoded as noise', () => {
        expect(() => decodePng(new Uint8Array([1, 2, 3, 4]))).toThrow(/not a PNG/);
    });
});

describe('findClusters: colour regions become rectangles', () => {
    test('two blobs come back largest first, with their bounding boxes', () => {
        const img = solidImage(60, 40, 0, 0, 0);
        fillRect(img, { x: 5, y: 5, w: 10, h: 10 }, 0, 200, 0); // 100 px
        fillRect(img, { x: 30, y: 10, w: 4, h: 4 }, 0, 200, 0); // 16 px
        const blobs = findClusters(img, (r, g, b) => g > 150 && r < 80 && b < 80, { minPixels: 4 });
        expect(blobs).toHaveLength(2);
        expect(blobs[0]).toMatchObject({ x: 5, y: 5, w: 10, h: 10, pixels: 100 });
        expect(blobs[1]).toMatchObject({ x: 30, y: 10, w: 4, h: 4, pixels: 16 });
        expect(centroid(blobs[0]!)).toEqual({ x: 10, y: 10 });
    });

    test('minPixels drops the single-pixel noise a rendered scene is full of', () => {
        const img = solidImage(30, 30, 0, 0, 0);
        fillRect(img, { x: 3, y: 3, w: 1, h: 1 }, 255, 0, 0);
        fillRect(img, { x: 20, y: 20, w: 5, h: 5 }, 255, 0, 0);
        expect(findClusters(img, (r, g, b) => r > 200 && g < 60 && b < 60, { minPixels: 10 })).toHaveLength(1);
    });

    test('a region restricts the scan', () => {
        const img = solidImage(40, 40, 0, 0, 0);
        fillRect(img, { x: 2, y: 2, w: 6, h: 6 }, 255, 255, 255);
        fillRect(img, { x: 30, y: 30, w: 6, h: 6 }, 255, 255, 255);
        const only = findClusters(img, (r, g, b) => r > 250 && g > 250 && b > 250, { minPixels: 4, region: { x: 25, y: 25, w: 14, h: 14 } });
        expect(only).toHaveLength(1);
        expect(only[0]).toMatchObject({ x: 30, y: 30 });
    });
});

describe('diff: the cheapest "did anything happen"', () => {
    test('identical frames are zero, and one changed square is reported with its box', () => {
        const a = solidImage(100, 50, 40, 40, 40);
        const b = solidImage(100, 50, 40, 40, 40);
        expect(diff(a, b, { x: 0, y: 0, w: 100, h: 50 }).changed).toBe(0);
        fillRect(b, { x: 40, y: 20, w: 10, h: 10 }, 200, 200, 200);
        const d = diff(a, b, { x: 0, y: 0, w: 100, h: 50 }, 12);
        expect(d.pixels).toBe(100);
        expect(d.changed).toBeCloseTo(100 / 5000, 5);
        expect(d.box).toEqual({ x: 40, y: 20, w: 10, h: 10 });
    });

    test('a sub-threshold brightness shift is not counted as motion', () => {
        const a = solidImage(20, 20, 100, 100, 100);
        const b = solidImage(20, 20, 108, 108, 108);
        expect(diff(a, b, { x: 0, y: 0, w: 20, h: 20 }, 12).changed).toBe(0);
    });

    test('frames of different sizes compare on the overlap instead of throwing', () => {
        const a = solidImage(30, 30, 0, 0, 0);
        const b = solidImage(20, 20, 0, 0, 0);
        expect(() => diff(a, b, { x: 0, y: 0, w: 30, h: 30 })).not.toThrow();
    });
});

describe('bestOffset: a scene that scrolled, recovered from pixels', () => {
    // A synthetic minimap: a few blocks of colour on a flat field, which is what block matching sees.
    const scene = () => {
        const img = solidImage(120, 100, 30, 60, 30);
        fillRect(img, { x: 10, y: 10, w: 14, h: 10 }, 220, 220, 210); // a road
        fillRect(img, { x: 40, y: 30, w: 8, h: 8 }, 90, 80, 70); // a building
        fillRect(img, { x: 70, y: 55, w: 16, h: 6 }, 200, 40, 40); // an item pile
        return img;
    };

    test('recovers a known shift exactly', () => {
        const a = scene();
        const b = solidImage(120, 100, 30, 60, 30);
        blit(b, a, -6, 4); // the scene moved left 6, down 4
        const found = bestOffset(a, b, { x: 0, y: 0, w: 120, h: 100 }, { search: 10, stride: 1 });
        expect(found).toMatchObject({ dx: -6, dy: 4 });
    });

    test('an unchanged scene is zero', () => {
        const a = scene();
        const found = bestOffset(a, a, { x: 0, y: 0, w: 120, h: 100 }, { search: 6, stride: 1 });
        expect(found).toMatchObject({ dx: 0, dy: 0, score: 0 });
    });

    test('a static marker overlay does not defeat the match, at either size', () => {
        // The player marker never moves (the minimap is player-centred), so in principle it must not
        // vote on where the map went. Measured at both a realistic size and a deliberately large one:
        // the surrounding scene outvotes the overlay either way, and blanking its tiles changes
        // nothing. `ignore` is therefore a safety measure, not a requirement — recorded rather than
        // asserted stronger than the check can support.
        const withMarker = (markerSize: number) => {
            const a = scene();
            fillRect(a, { x: 55, y: 45, w: markerSize, h: markerSize }, 255, 255, 255);
            const b = solidImage(120, 100, 30, 60, 30);
            blit(b, a, -8, 0);
            fillRect(b, { x: 55, y: 45, w: markerSize, h: markerSize }, 255, 255, 255); // redrawn in place
            return { a, b };
        };
        for (const size of [8, 30]) {
            const { a, b } = withMarker(size);
            expect(bestOffset(a, b, { x: 0, y: 0, w: 120, h: 100 }, { search: 12, stride: 1 })).toMatchObject({ dx: -8, dy: 0 });
            expect(bestOffset(a, b, { x: 0, y: 0, w: 120, h: 100 }, { search: 12, stride: 1, ignore: [{ x: 45, y: 35, w: 50, h: 50 }] })).toMatchObject({ dx: -8, dy: 0 });
        }
    });
});

describe('crop and colour helpers', () => {
    test('crop returns the requested window', () => {
        const img = solidImage(10, 10, 0, 0, 0);
        fillRect(img, { x: 5, y: 5, w: 3, h: 3 }, 1, 2, 3);
        const c = crop(img, { x: 5, y: 5, w: 3, h: 3 });
        expect(c.width).toBe(3);
        expect(pixel(c, 0, 0)).toEqual([1, 2, 3, 255]);
    });

    test('hsv agrees with the eye on the colours the game uses', () => {
        expect(hsv(0, 128, 0).h).toBeCloseTo(120, 0); // grass is green
        expect(hsv(255, 0, 0).h).toBeCloseTo(0, 0); // lava/health is red
        expect(hsv(200, 200, 200).s).toBe(0); // UI text is grey, i.e. no hue at all
        expect(hsv(0, 0, 255).s).toBe(1); // a pure colour is fully saturated
    });
});
