/**
 * The tim segment decoder: their media segments travel as PNG images whose
 * pixel bytes ARE the MPEG-TS (measured 2026-11-25 and again 2026-12-19,
 * docs/tim-record-proxy.md). This is a Node port of the decoder in their own
 * player bundle (the worker function that receives each fragment), kept
 * step for step so the bytes we hand their player and keep for a clip are
 * exactly what their player would have produced:
 *
 * 1. Walk the PNG chunks: IHDR (size, bit depth, colour type, interlace),
 *    every IDAT (concatenated), an optional 4-byte length chunk (the true
 *    payload length, `kwLn` in November - matched by shape, not name, as
 *    their bundle does), stop at IEND.
 * 2. zlib-inflate the IDAT stream and reverse the per-scanline filters
 *    (None/Sub/Up/Average/Paeth), Adam7 interlace included.
 * 3. Strip alpha when the colour type carries it (grey+alpha, RGBA).
 * 4. Truncate to the length chunk when present.
 * 5. A `KWP1` header (magic plus big-endian length) wraps the TS: slice it
 *    off. Without one, the bytes must already be TS (188-byte packets, or
 *    192-byte M2TS packets whose 4-byte prefix is dropped), trimmed to whole
 *    packets.
 *
 * Their decoder passes any non-PNG input through untouched, which is why the
 * server can hand their player the decoded TS directly.
 */

import { inflateSync } from "node:zlib";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export const isPng = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= 8 && PNG_SIGNATURE.every((value, index) => bytes[index] === value);

/** Samples per pixel by PNG colour type; palette (3) is not a payload carrier. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** Standard chunks that can be 4 bytes long - never the length chunk. */
const STANDARD_CHUNKS = new Set(["gAMA", "sBIT", "bKGD", "tRNS", "hIST", "sPLT", "iCCP", "eXIf", "tIME", "pHYs", "cHRM", "sRGB"]);

/** Adam7 passes: x start, y start, x step, y step. */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

const u32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/**
 * Reverses the scanline filters of one image (or one Adam7 pass) read from
 * `data` at `offset`; returns the unfiltered rows and where the pass ended.
 */
const unfilter = (
  data: Uint8Array,
  offset: number,
  rowBytes: number,
  rows: number,
  bpp: number,
): { pixels: Uint8Array; next: number } => {
  const pixels = new Uint8Array(rowBytes * rows);
  let at = offset;
  for (let row = 0; row < rows; row += 1) {
    if (at + 1 + rowBytes > data.byteLength) throw new Error(`Truncated PNG data at row ${row}`);
    const filter = data[at]!;
    at += 1;
    const out = row * rowBytes;
    const prev = out - rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = data[at + x]!;
      const left = x >= bpp ? pixels[out + x - bpp]! : 0;
      const up = row > 0 ? pixels[prev + x]! : 0;
      const upLeft = row > 0 && x >= bpp ? pixels[prev + x - bpp]! : 0;
      let value: number;
      switch (filter) {
        case 0:
          value = raw;
          break;
        case 1:
          value = raw + left;
          break;
        case 2:
          value = raw + up;
          break;
        case 3:
          value = raw + ((left + up) >> 1);
          break;
        case 4:
          value = raw + paeth(left, up, upLeft);
          break;
        default:
          throw new Error(`Bad PNG filter ${filter} at row ${row}`);
      }
      pixels[out + x] = value & 0xff;
    }
    at += rowBytes;
  }
  return { pixels, next: at };
};

/** Decodes one tim PNG segment into MPEG-TS bytes; throws when it is not one. */
export const decodeSegment = (png: Uint8Array): Uint8Array => {
  if (!isPng(png)) throw new Error("Not a PNG");
  let at = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colourType = -1;
  let interlace = 0;
  let payloadLength = -1;
  const idat: Uint8Array[] = [];
  while (at + 12 <= png.byteLength) {
    const length = u32(png, at);
    const type = String.fromCharCode(png[at + 4]!, png[at + 5]!, png[at + 6]!, png[at + 7]!);
    const start = at + 8;
    const end = start + length;
    if (end + 4 > png.byteLength) throw new Error(`Truncated PNG chunk ${type}`);
    if (type === "IHDR") {
      width = u32(png, start);
      height = u32(png, start + 4);
      depth = png[start + 8]!;
      colourType = png[start + 9]!;
      interlace = png[start + 12]!;
    } else if (type === "IDAT") {
      idat.push(png.subarray(start, end));
    } else if (type === "IEND") {
      break;
    } else if (length === 4 && !STANDARD_CHUNKS.has(type)) {
      // Their length chunk (`kwLn` in November): a private 4-byte chunk,
      // matched by shape as their own bundle matches it by its name.
      payloadLength = u32(png, start);
    }
    at = end + 4;
  }
  const channels = CHANNELS[colourType];
  if (channels === undefined) throw new Error(`Unsupported PNG colour type ${colourType}`);
  if (depth !== 8 && depth !== 16) throw new Error(`Unsupported PNG bit depth ${depth}`);
  if (width === 0 || height === 0 || width > 0xffff || height > 0xffff) throw new Error("Bad PNG size");
  if (idat.length === 0) throw new Error("PNG has no image data");

  const sampleBytes = depth >> 3;
  const bpp = channels * sampleBytes;
  const keptChannels = colourType === 4 ? 1 : colourType === 6 ? 3 : channels;
  const stride = width * bpp;
  const data = new Uint8Array(inflateSync(Buffer.concat(idat)));

  let image: Uint8Array;
  if (interlace === 0) {
    image = unfilter(data, 0, stride, height, bpp).pixels;
  } else {
    image = new Uint8Array(stride * height);
    let offset = 0;
    for (const [xStart, yStart, xStep, yStep] of ADAM7) {
      const passWidth = Math.ceil((width - xStart) / xStep);
      const passHeight = Math.ceil((height - yStart) / yStep);
      if (passWidth <= 0 || passHeight <= 0) continue;
      const passStride = passWidth * bpp;
      const pass = unfilter(data, offset, passStride, passHeight, bpp);
      offset = pass.next;
      for (let row = 0; row < passHeight; row += 1) {
        const target = (yStart + row * yStep) * stride;
        for (let column = 0; column < passWidth; column += 1) {
          const from = row * passStride + column * bpp;
          const to = target + (xStart + column * xStep) * bpp;
          image.set(pass.pixels.subarray(from, from + bpp), to);
        }
      }
    }
  }

  let bytes = image;
  if (keptChannels !== channels) {
    const keptBpp = keptChannels * sampleBytes;
    bytes = new Uint8Array(width * height * keptBpp);
    for (let pixel = 0, from = 0, to = 0; pixel < width * height; pixel += 1, from += bpp, to += keptBpp) {
      bytes.set(image.subarray(from, from + keptBpp), to);
    }
  }
  if (payloadLength >= 0 && payloadLength <= bytes.byteLength) bytes = bytes.subarray(0, payloadLength);

  if (bytes.byteLength >= 8 && bytes[0] === 0x4b && bytes[1] === 0x57 && bytes[2] === 0x50 && bytes[3] === 0x31) {
    const length = u32(bytes, 4);
    if (8 + length > bytes.byteLength) throw new Error("KWP1 length exceeds the payload");
    return bytes.slice(8, 8 + length);
  }
  const packet =
    bytes.byteLength >= 188 && bytes[0] === 0x47 ? 188 : bytes.byteLength >= 196 && bytes[4] === 0x47 && bytes[196] === 0x47 ? 192 : 0;
  if (packet === 0) throw new Error("Decoded payload has no TS sync byte");
  let end = bytes.byteLength - (bytes.byteLength % packet);
  // Without a length chunk, trailing padding is trimmed back to the last
  // two packets that start with a sync byte - their exact rule.
  if (payloadLength < 0) {
    while (end >= 2 * packet && (bytes[end - packet] !== 0x47 || bytes[end - 2 * packet] !== 0x47)) end -= packet;
  }
  const whole = bytes.subarray(0, end);
  if (packet === 188) return whole.slice();
  const count = Math.floor(whole.byteLength / 192);
  const ts = new Uint8Array(count * 188);
  for (let index = 0; index < count; index += 1) ts.set(whole.subarray(index * 192 + 4, index * 192 + 192), index * 188);
  return ts;
};
