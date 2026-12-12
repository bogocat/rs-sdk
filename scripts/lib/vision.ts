// Pixels in, facts out — the T3 (vision) tier's only input.
//
// `docs/DIRECTIVE.md` §2: T3 may assume "pixels and the keyboard/mouse: screenshots, template/colour
// detection, OCR" and nothing else. This module is the floor of that: decode a PNG screenshot into
// RGBA, and answer three questions a pixel-only agent actually asks — *what colour is here*, *where
// is this colour*, and *did the screen change*.
//
// Why a hand-rolled PNG decoder instead of a dependency: the repo has no image library, the format
// we need is one shape (8-bit, non-interlaced, RGB/RGBA), and `zlib.inflateSync` is already there.
// Sixty lines here beats a native module in a container that has to keep building.
//
// What this deliberately does NOT do: read game state. No SDK import, no cache, no world files. A
// program built on this file runs against any client that draws pixels — including one we do not
// control, which is the whole point of the tier.

import { deflateSync, inflateSync } from 'zlib';

export type Image = {
    width: number;
    height: number;
    /** RGBA, 4 bytes per pixel, row-major. */
    data: Uint8Array;
};

export type Rect = { x: number; y: number; w: number; h: number };

/** Decode an 8-bit, non-interlaced PNG (what a browser screenshot is). Throws on anything else. */
export function decodePng(buf: Uint8Array): Image {
    const sig = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < sig.length; i++) if (buf[i] !== sig[i]) throw new Error('not a PNG');

    let pos = 8;
    let width = 0;
    let height = 0;
    let channels = 0;
    let palette: Uint8Array | null = null;
    const idat: Uint8Array[] = [];

    const u32 = (o: number) => (buf[o]! << 24) | (buf[o + 1]! << 16) | (buf[o + 2]! << 8) | buf[o + 3]!;

    while (pos < buf.length) {
        const len = u32(pos);
        const type = String.fromCharCode(buf[pos + 4]!, buf[pos + 5]!, buf[pos + 6]!, buf[pos + 7]!);
        const body = buf.subarray(pos + 8, pos + 8 + len);
        if (type === 'IHDR') {
            width = (body[0]! << 24) | (body[1]! << 16) | (body[2]! << 8) | body[3]!;
            height = (body[4]! << 24) | (body[5]! << 16) | (body[6]! << 8) | body[7]!;
            const depth = body[8]!;
            const colorType = body[9]!;
            const interlace = body[12]!;
            if (depth !== 8) throw new Error(`unsupported PNG bit depth ${depth}`);
            if (interlace !== 0) throw new Error('interlaced PNG unsupported');
            channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : colorType === 3 ? 1 : 0;
            if (!channels) throw new Error(`unsupported PNG colour type ${colorType}`);
        } else if (type === 'PLTE') {
            palette = body;
        } else if (type === 'IDAT') {
            idat.push(body);
        } else if (type === 'IEND') {
            break;
        }
        pos += 12 + len;
    }
    if (!width || !height) throw new Error('PNG has no IHDR');

    const raw = inflateSync(Buffer.concat(idat.map(b => Buffer.from(b))));
    const stride = width * channels;
    const out = new Uint8Array(width * height * 4);
    const line = new Uint8Array(stride);
    const prev = new Uint8Array(stride);

    for (let y = 0; y < height; y++) {
        const base = y * (stride + 1);
        const filter = raw[base]!;
        for (let i = 0; i < stride; i++) {
            const x = raw[base + 1 + i]!;
            const a = i >= channels ? line[i - channels]! : 0; // left
            const b = prev[i]!; // up
            const c = i >= channels ? prev[i - channels]! : 0; // up-left
            let v: number;
            switch (filter) {
                case 0: v = x; break;
                case 1: v = x + a; break;
                case 2: v = x + b; break;
                case 3: v = x + ((a + b) >> 1); break;
                case 4: {
                    const p = a + b - c;
                    const pa = Math.abs(p - a);
                    const pb = Math.abs(p - b);
                    const pc = Math.abs(p - c);
                    v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
                    break;
                }
                default: throw new Error(`bad PNG filter ${filter} on row ${y}`);
            }
            line[i] = v & 0xff;
        }
        for (let px = 0; px < width; px++) {
            const o = (y * width + px) * 4;
            const s = px * channels;
            if (channels === 4) {
                out[o] = line[s]!; out[o + 1] = line[s + 1]!; out[o + 2] = line[s + 2]!; out[o + 3] = line[s + 3]!;
            } else if (channels === 3) {
                out[o] = line[s]!; out[o + 1] = line[s + 1]!; out[o + 2] = line[s + 2]!; out[o + 3] = 255;
            } else if (channels === 1 && palette) {
                const idx = line[s]! * 3;
                out[o] = palette[idx]!; out[o + 1] = palette[idx + 1]!; out[o + 2] = palette[idx + 2]!; out[o + 3] = 255;
            } else {
                const g = line[s]!;
                out[o] = g; out[o + 1] = g; out[o + 2] = g; out[o + 3] = channels === 2 ? line[s + 1]! : 255;
            }
        }
        prev.set(line);
    }

    return { width, height, data: out };
}

export const pixel = (img: Image, x: number, y: number): [number, number, number, number] => {
    const o = (y * img.width + x) * 4;
    return [img.data[o]!, img.data[o + 1]!, img.data[o + 2]!, img.data[o + 3]!];
};

/** Crop without copying the source; coordinates are clamped to the image. */
export function crop(img: Image, r: Rect): Image {
    const x0 = Math.max(0, Math.min(img.width - 1, Math.floor(r.x)));
    const y0 = Math.max(0, Math.min(img.height - 1, Math.floor(r.y)));
    const x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor(r.x + r.w)));
    const y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor(r.y + r.h)));
    const w = x1 - x0;
    const h = y1 - y0;
    const out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
        const src = ((y0 + y) * img.width + x0) * 4;
        out.set(img.data.subarray(src, src + w * 4), y * w * 4);
    }
    return { width: w, height: h, data: out };
}

export type ColourTest = (r: number, g: number, b: number) => boolean;

/** Count pixels in a region that satisfy a colour test. */
export function countColour(img: Image, test: ColourTest, r: Rect = { x: 0, y: 0, w: img.width, h: img.height }): number {
    let n = 0;
    const x1 = Math.min(img.width, r.x + r.w);
    const y1 = Math.min(img.height, r.y + r.h);
    for (let y = Math.max(0, r.y); y < y1; y++) {
        for (let x = Math.max(0, r.x); x < x1; x++) {
            const o = (y * img.width + x) * 4;
            if (test(img.data[o]!, img.data[o + 1]!, img.data[o + 2]!)) n++;
        }
    }
    return n;
}

export type Cluster = Rect & { pixels: number; luma: number };

/**
 * Bounding boxes of connected colour regions (4-connected, one-pass flood fill).
 *
 * This is the workhorse of colour detection: "the tree is the biggest green blob", "the player is
 * the only white dot on the minimap". `minPixels` filters single-pixel noise, which on a rendered
 * scene is most of what a naive test returns.
 */
export function findClusters(img: Image, test: ColourTest, opts: { minPixels?: number; limit?: number; region?: Rect } = {}): Cluster[] {
    const minPixels = opts.minPixels ?? 20;
    const region = opts.region ?? { x: 0, y: 0, w: img.width, h: img.height };
    const x0 = Math.max(0, region.x);
    const y0 = Math.max(0, region.y);
    const x1 = Math.min(img.width, region.x + region.w);
    const y1 = Math.min(img.height, region.y + region.h);
    const seen = new Uint8Array(img.width * img.height);
    const out: Cluster[] = [];
    const stack: number[] = [];

    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const idx = y * img.width + x;
            if (seen[idx]) continue;
            seen[idx] = 1;
            const o = idx * 4;
            if (!test(img.data[o]!, img.data[o + 1]!, img.data[o + 2]!)) continue;

            let minX = x, maxX = x, minY = y, maxY = y, pixels = 0, luma = 0;
            stack.length = 0;
            stack.push(idx);
            while (stack.length) {
                const cur = stack.pop()!;
                const cy = (cur / img.width) | 0;
                const cx = cur - cy * img.width;
                pixels++;
                const co = cur * 4;
                luma += (img.data[co]! * 299 + img.data[co + 1]! * 587 + img.data[co + 2]! * 114) / 1000;
                if (cx < minX) minX = cx;
                if (cx > maxX) maxX = cx;
                if (cy < minY) minY = cy;
                if (cy > maxY) maxY = cy;
                for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
                    const nx = cx + dx;
                    const ny = cy + dy;
                    if (nx < x0 || nx >= x1 || ny < y0 || ny >= y1) continue;
                    const nIdx = ny * img.width + nx;
                    if (seen[nIdx]) continue;
                    seen[nIdx] = 1;
                    const no = nIdx * 4;
                    if (test(img.data[no]!, img.data[no + 1]!, img.data[no + 2]!)) stack.push(nIdx);
                }
            }
            if (pixels >= minPixels) {
                out.push({ x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, pixels, luma: luma / pixels });
            }
        }
    }
    out.sort((a, b) => b.pixels - a.pixels);
    return opts.limit ? out.slice(0, opts.limit) : out;
}

/** Centroid of the nth cluster, in image coordinates. */
export const centroid = (c: Rect): { x: number; y: number } => ({ x: c.x + Math.floor(c.w / 2), y: c.y + Math.floor(c.h / 2) });

export type FrameDiff = {
    /** Fraction of pixels in the region that changed by more than `threshold` in any channel. */
    changed: number;
    /** Bounding box of the changed pixels (null when nothing changed). */
    box: Rect | null;
    pixels: number;
};

/** How much of a region changed between two frames — the cheapest "did anything happen?" signal. */
export function diff(a: Image, b: Image, region: Rect, threshold = 12): FrameDiff {
    // A client can be resized mid-session (the canvas is not fixed in every build), so compare the
    // intersection rather than throwing: "did anything move" is still answerable on the overlap,
    // and a size change is not a reason to lose a measurement.
    const x1 = Math.min(a.width, b.width, region.x + region.w);
    const y1 = Math.min(a.height, b.height, region.y + region.h);
    let pixels = 0;
    let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
    for (let y = Math.max(0, region.y); y < y1; y++) {
        for (let x = Math.max(0, region.x); x < x1; x++) {
            const o = (y * a.width + x) * 4;
            if (
                Math.abs(a.data[o]! - b.data[o]!) > threshold ||
                Math.abs(a.data[o + 1]! - b.data[o + 1]!) > threshold ||
                Math.abs(a.data[o + 2]! - b.data[o + 2]!) > threshold
            ) {
                pixels++;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
            }
        }
    }
    const total = Math.max(1, (x1 - Math.max(0, region.x)) * (y1 - Math.max(0, region.y)));
    return {
        changed: pixels / total,
        pixels,
        box: pixels ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
    };
}

// --- a few colour tests the game actually needs ------------------------------------------------

/** Anything green-ish and bright enough to be foliage rather than shadow. */
export const isFoliage: ColourTest = (r, g, b) => g > 70 && g > r + 18 && g > b + 18;

/** Near-white, for a minimap player dot / compass needle. */
export const isWhite: ColourTest = (r, g, b) => r > 225 && g > 225 && b > 225;

/** Near-black, for the chat-box border and UI frames (used to find the HUD layout). */
export const isBlack: ColourTest = (r, g, b) => r < 12 && g < 12 && b < 12;

/** HSV-ish hue/saturation lightness in one call, for filters that need "dark red" not "any red". */
export function hsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h *= 60;
        if (h < 0) h += 360;
    }
    return { h, s: max === 0 ? 0 : d / max, v: max / 255 };
}

/**
 * How far did `region` move between two frames?
 *
 * The minimap is *player-centred*: the player marker never moves, the map scrolls under it. So
 * "did the player walk" cannot be answered by watching the marker — the honest measurement is a
 * block match. Luma, zero-mean (a scene that brightens as the sun moves should not read as motion),
 * with `ignore` rectangles blanked out — the static player marker and its halo would otherwise pin
 * the match at (0,0).
 */
export function bestOffset(
    a: Image,
    b: Image,
    region: Rect,
    opts: { search?: number; stride?: number; ignore?: Rect[]; minOverlap?: number } = {}
): { dx: number; dy: number; score: number; samples: number } | null {
    const search = opts.search ?? 20;
    const stride = opts.stride ?? 2;
    if (a.width !== b.width || a.height !== b.height) return null;
    const ignored = (x: number, y: number) =>
        (opts.ignore ?? []).some(r => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);

    // Precompute the patch's luma and its mean, so every candidate shift can be compared zero-mean.
    const px: number[] = [];
    const py: number[] = [];
    const pv: number[] = [];
    let sum = 0;
    for (let y = 0; y < region.h; y += stride) {
        const ay = region.y + y;
        if (ay < 0 || ay >= a.height) continue;
        for (let x = 0; x < region.w; x += stride) {
            const ax = region.x + x;
            if (ax < 0 || ax >= a.width || ignored(ax, ay)) continue;
            const o = (ay * a.width + ax) * 4;
            const l = a.data[o]! * 0.299 + a.data[o + 1]! * 0.587 + a.data[o + 2]! * 0.114;
            px.push(ax);
            py.push(ay);
            pv.push(l);
            sum += l;
        }
    }
    const n = pv.length;
    if (n < 100) return null;
    const pMean = sum / n;

    let best: { dx: number; dy: number; score: number; samples: number } | null = null;
    for (let dy = -search; dy <= search; dy++) {
        for (let dx = -search; dx <= search; dx++) {
            let sad = 0;
            let samples = 0;
            let bSum = 0;
            for (let i = 0; i < n; i++) {
                const bx = px[i]! + dx;
                const by = py[i]! + dy;
                if (bx < 0 || bx >= b.width || by < 0 || by >= b.height) continue;
                const o = (by * b.width + bx) * 4;
                bSum += b.data[o]! * 0.299 + b.data[o + 1]! * 0.587 + b.data[o + 2]! * 0.114;
                samples++;
            }
            if (samples < n * (opts.minOverlap ?? 0.85)) continue;
            const bMean = bSum / samples;
            let diff = 0;
            for (let i = 0; i < n; i++) {
                const bx = px[i]! + dx;
                const by = py[i]! + dy;
                if (bx < 0 || bx >= b.width || by < 0 || by >= b.height) continue;
                const o = (by * b.width + bx) * 4;
                const bl = b.data[o]! * 0.299 + b.data[o + 1]! * 0.587 + b.data[o + 2]! * 0.114;
                // Zero-mean both sides: brightness changes are not motion.
                diff += Math.abs(pv[i]! - pMean - (bl - bMean));
            }
            const score = diff / samples;
            if (!best || score < best.score) best = { dx, dy, score, samples };
        }
    }
    return best;
}

/**
 * Encode RGBA as an 8-bit PNG (filter 0, no palette). Only used to save artifacts a human can look
 * at — crops, annotated frames — and by the tests, which need an encoder to have a decoder.
 */
export function encodePng(img: Image): Uint8Array {
    const crcTable = (() => {
        const t = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            t[n] = c >>> 0;
        }
        return t;
    })();
    const chunk = (type: string, body: Uint8Array): Buffer => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(body.length);
        const t = Buffer.from(type, 'ascii');
        let crc = 0xffffffff;
        for (const b of Buffer.concat([t, Buffer.from(body)])) crc = crcTable[(crc ^ b) & 0xff]! ^ (crc >>> 8);
        const c = Buffer.alloc(4);
        c.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
        return Buffer.concat([len, t, Buffer.from(body), c]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(img.width, 0);
    ihdr.writeUInt32BE(img.height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    const raw = Buffer.alloc(img.height * (img.width * 4 + 1));
    for (let y = 0; y < img.height; y++) {
        raw[y * (img.width * 4 + 1)] = 0; // filter: none
        Buffer.from(img.data.buffer, img.data.byteOffset + y * img.width * 4, img.width * 4).copy(raw, y * (img.width * 4 + 1) + 1);
    }
    return new Uint8Array(
        Buffer.concat([
            Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
            chunk('IHDR', new Uint8Array(ihdr)),
            chunk('IDAT', new Uint8Array(deflateSync(raw))),
            chunk('IEND', new Uint8Array(0)),
        ])
    );
}

/** A blank canvas of one colour — the base for synthetic frames in tests. */
export function solidImage(width: number, height: number, r: number, g: number, b: number): Image {
    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        data[i * 4] = r;
        data[i * 4 + 1] = g;
        data[i * 4 + 2] = b;
        data[i * 4 + 3] = 255;
    }
    return { width, height, data };
}

/** Paint a filled rectangle in place. */
export function fillRect(img: Image, r: Rect, rr: number, gg: number, bb: number): void {
    for (let y = Math.max(0, r.y); y < Math.min(img.height, r.y + r.h); y++) {
        for (let x = Math.max(0, r.x); x < Math.min(img.width, r.x + r.w); x++) {
            const o = (y * img.width + x) * 4;
            img.data[o] = rr;
            img.data[o + 1] = gg;
            img.data[o + 2] = bb;
            img.data[o + 3] = 255;
        }
    }
}

/** Copy `src` into `dst` at (dx,dy) — how the tests build "the same scene, moved". */
export function blit(dst: Image, src: Image, dx: number, dy: number): void {
    for (let y = 0; y < src.height; y++) {
        const ty = y + dy;
        if (ty < 0 || ty >= dst.height) continue;
        for (let x = 0; x < src.width; x++) {
            const tx = x + dx;
            if (tx < 0 || tx >= dst.width) continue;
            const so = (y * src.width + x) * 4;
            const to = (ty * dst.width + tx) * 4;
            dst.data[to] = src.data[so]!;
            dst.data[to + 1] = src.data[so + 1]!;
            dst.data[to + 2] = src.data[so + 2]!;
            dst.data[to + 3] = src.data[so + 3]!;
        }
    }
}
