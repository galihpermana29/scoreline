/**
 * How the camera maps the picture onto the pitch, frame by frame
 * (docs/clip-tracking-format.md "Camera").
 *
 * A broadcast camera turns and zooms about a fixed point, so consecutive
 * frames are related by one homography over the whole picture (stands
 * included) - only moving things (players, ball) and screen graphics
 * disagree, and RANSAC drops them. So:
 *
 *   1. Motion: corners on the previous frame (player boxes masked),
 *      tracked into the next with pyramidal Lucas-Kanade and checked
 *      backwards, then a RANSAC homography (OpenCV compiled to WASM).
 *   2. Cuts: a sudden change of the colour histogram, or motion that
 *      cannot be explained by one homography, ends a shot.
 *   3. Anchors: each clip-edit calibration gives the pitch homography at
 *      its frame; a calibration with no time is placed at the frame of its
 *      shot whose painted lines it fits best.
 *   4. Carrying: from every anchor, forwards and backwards through its
 *      shot, the homography is carried by the frame-to-frame motion and
 *      then snapped onto the painted lines (white, thin, on grass) seen in
 *      that frame - which stops drift. Between two anchors the forward and
 *      backward results are blended by distance. Shots without an anchor
 *      stay uncalibrated.
 *
 * Everything here works on a downscaled copy of the frame (about 640 px
 * wide): the "map" grid.
 */

import type { Mat3, Vec2 } from "../../shared/clip-pitch.js";
import { PITCH_LENGTH, PITCH_WIDTH } from "../../shared/clip-pitch.js";
import { fitHomography, invert, multiply, pixelToNormalised, project, scaleMat, scaleToUnit } from "./geometry.js";

// ---------- the map grid ----------

export type MapFrame = {
  width: number;
  height: number;
  /** Luminance, row major. */
  gray: Uint8Array;
  /** One bit per pixel: a painted-line pixel. */
  lines: Uint8Array;
  /** Hue-saturation-value histogram (normalised to sum 1), for cut detection. */
  histogram: Float32Array;
};

/** The integer downscale factor from the frame to the map grid. */
export const mapFactor = (width: number): number => Math.max(1, Math.round(width / 640));

const HIST_BINS = [12, 4, 4] as const;

/** Builds the map grid of one RGB24 frame: box-averaged down by `mapFactor`. */
export const toMapFrame = (rgb: Buffer, width: number, height: number): MapFrame => {
  const k = mapFactor(width);
  const mw = Math.floor(width / k);
  const mh = Math.floor(height / k);
  const r = new Uint8Array(mw * mh);
  const g = new Uint8Array(mw * mh);
  const b = new Uint8Array(mw * mh);
  const area = k * k;
  for (let y = 0; y < mh; y += 1) {
    for (let x = 0; x < mw; x += 1) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      for (let dy = 0; dy < k; dy += 1) {
        let i = ((y * k + dy) * width + x * k) * 3;
        for (let dx = 0; dx < k; dx += 1, i += 3) {
          sr += rgb[i]!;
          sg += rgb[i + 1]!;
          sb += rgb[i + 2]!;
        }
      }
      const o = y * mw + x;
      r[o] = sr / area;
      g[o] = sg / area;
      b[o] = sb / area;
    }
  }
  const gray = new Uint8Array(mw * mh);
  for (let o = 0; o < gray.length; o += 1) gray[o] = (r[o]! * 77 + g[o]! * 150 + b[o]! * 29) >> 8;
  return { width: mw, height: mh, gray, lines: lineBits(r, g, b, gray, mw, mh), histogram: histogramOf(r, g, b) };
};

const histogramOf = (r: Uint8Array, g: Uint8Array, b: Uint8Array): Float32Array => {
  const [hb, sb, vb] = HIST_BINS;
  const out = new Float32Array(hb * sb * vb);
  for (let o = 0; o < r.length; o += 1) {
    const max = Math.max(r[o]!, g[o]!, b[o]!);
    const min = Math.min(r[o]!, g[o]!, b[o]!);
    const delta = max - min;
    let hue = 0;
    if (delta > 0) {
      if (max === r[o]) hue = ((g[o]! - b[o]!) / delta + 6) % 6;
      else if (max === g[o]) hue = (b[o]! - r[o]!) / delta + 2;
      else hue = (r[o]! - g[o]!) / delta + 4;
    }
    const s = max === 0 ? 0 : delta / max;
    const hi = Math.min(hb - 1, Math.floor((hue / 6) * hb));
    const si = Math.min(sb - 1, Math.floor(s * sb));
    const vi = Math.min(vb - 1, Math.floor((max / 256) * vb));
    out[(hi * sb + si) * vb + vi]! += 1;
  }
  for (let i = 0; i < out.length; i += 1) out[i]! /= r.length;
  return out;
};

/** 0 for identical colour histograms, 1 for disjoint ones (1 - Bhattacharyya coefficient). */
export const histogramDistance = (a: Float32Array, b: Float32Array): number => {
  let bc = 0;
  for (let i = 0; i < a.length; i += 1) bc += Math.sqrt(a[i]! * b[i]!);
  return Math.max(0, 1 - bc);
};

/** Line response threshold (luminance levels above both sides) and the side offset in map pixels. */
const LINE_CONTRAST = 14;
const LINE_SIDE = 2;

const isGrass = (r: number, g: number, b: number): boolean => g > r + 4 && g > b + 4;

/**
 * Painted-line pixels: brighter than both neighbours at +-2 px along some
 * direction, those neighbours grass, and the pixel itself less green than
 * grass (white paint, not a lit stripe of the mowing pattern).
 */
const lineBits = (r: Uint8Array, g: Uint8Array, b: Uint8Array, gray: Uint8Array, w: number, h: number): Uint8Array => {
  const bits = new Uint8Array(Math.ceil((w * h) / 8));
  const dirs: [number, number][] = [[1, 0], [0, 1], [1, 1], [1, -1]];
  for (let y = LINE_SIDE; y < h - LINE_SIDE; y += 1) {
    for (let x = LINE_SIDE; x < w - LINE_SIDE; x += 1) {
      const o = y * w + x;
      const v = gray[o]!;
      if (v < 70) continue;
      // Paint: the green channel barely leads (grass leads by far more).
      if (g[o]! - Math.max(r[o]!, b[o]!) > 45) continue;
      let hit = false;
      for (const [dx, dy] of dirs) {
        const a = o - (dy * w + dx) * LINE_SIDE;
        const c = o + (dy * w + dx) * LINE_SIDE;
        if (v - Math.max(gray[a]!, gray[c]!) < LINE_CONTRAST) continue;
        if (!isGrass(r[a]!, g[a]!, b[a]!) || !isGrass(r[c]!, g[c]!, b[c]!)) continue;
        hit = true;
        break;
      }
      if (hit) bits[o >> 3]! |= 1 << (o & 7);
    }
  }
  return bits;
};

// ---------- frame-to-frame motion (OpenCV) ----------

type Cv = typeof import("@techstark/opencv-js");

let cvPromise: Promise<Cv> | null = null;

/** The OpenCV WASM build, initialised once per process. */
export const loadOpenCv = (): Promise<Cv> => {
  cvPromise ??= (async () => {
    const module = (await import("@techstark/opencv-js")) as unknown as { default: unknown };
    const loaded = (await (module.default as Promise<unknown> | unknown)) as Cv & { onRuntimeInitialized?: () => void };
    if (typeof (loaded as { Mat?: unknown }).Mat !== "function") {
      await new Promise<void>((resolve) => {
        loaded.onRuntimeInitialized = () => resolve();
      });
    }
    return loaded;
  })();
  return cvPromise;
};

export type Motion = { toNext: Mat3 | null; tracked: number; inliers: number };

/**
 * Broadcast graphics (the score bug, a channel logo) stay put while the
 * camera pans, and their sharp corners would drag every measured motion
 * towards "the camera did not move". The overlay learns them: on frames where
 * the picture clearly moves, every tracked corner votes for its cell as
 * moving or still; a cell that stays still in most of those frames is
 * graphics and its corners are ignored from then on.
 */
export type OverlayCells = { cols: number; rows: number; still: Uint16Array; seen: Uint16Array };

const OVERLAY_CELL = 16;
/** Median corner travel (map px) above which a frame counts as a camera move. */
const OVERLAY_MOVING = 1.2;
/** Corner travel (map px) at or under which the corner counts as still. */
const OVERLAY_STILL = 0.3;

export const createOverlayCells = (width: number, height: number): OverlayCells => {
  const cols = Math.ceil(width / OVERLAY_CELL);
  const rows = Math.ceil(height / OVERLAY_CELL);
  return { cols, rows, still: new Uint16Array(cols * rows), seen: new Uint16Array(cols * rows) };
};

const isOverlay = (cells: OverlayCells, x: number, y: number): boolean => {
  const i = Math.floor(y / OVERLAY_CELL) * cells.cols + Math.floor(x / OVERLAY_CELL);
  return cells.seen[i]! >= 4 && cells.still[i]! >= cells.seen[i]! * 0.75;
};

/** Map-pixel boxes to keep corners out of (players move on their own). */
export type MapBox = [number, number, number, number];

/**
 * The homography taking frame `prev` to frame `next` in normalised units,
 * or null when it cannot be measured (a cut, a blur, a blank frame).
 */
export const measureMotion = (cv: Cv, prev: MapFrame, next: MapFrame, masked: readonly MapBox[], overlay: OverlayCells | null = null): Motion => {
  const w = prev.width;
  const h = prev.height;
  const prevMat = cv.matFromArray(h, w, cv.CV_8UC1, prev.gray);
  const nextMat = cv.matFromArray(h, w, cv.CV_8UC1, next.gray);
  const eig = new cv.Mat();
  const mats = [prevMat, nextMat, eig];
  try {
    cv.cornerMinEigenVal(prevMat, eig, 3, 3);
    const e = eig.data32F;
    // Strongest corner per cell of a 24 x 14 grid, away from players and the frame edge.
    const cols = 24;
    const rows = 14;
    const points: number[] = [];
    let max = 0;
    for (let i = 0; i < e.length; i += 1) if (e[i]! > max) max = e[i]!;
    const floor = max * 0.01;
    for (let cy = 0; cy < rows; cy += 1) {
      for (let cx = 0; cx < cols; cx += 1) {
        const x0 = Math.floor((cx * w) / cols);
        const x1 = Math.floor(((cx + 1) * w) / cols);
        const y0 = Math.floor((cy * h) / rows);
        const y1 = Math.floor(((cy + 1) * h) / rows);
        for (let pass = 0; pass < 2; pass += 1) {
          let best = floor;
          let bx = -1;
          let by = -1;
          for (let y = Math.max(y0, 6); y < Math.min(y1, h - 6); y += 1) {
            for (let x = Math.max(x0, 6); x < Math.min(x1, w - 6); x += 1) {
              const value = e[y * w + x]!;
              if (value <= best) continue;
              if (pass === 1 && Math.abs(x - points[points.length - 2]!) + Math.abs(y - points[points.length - 1]!) < 6) continue;
              if (masked.some((box) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3])) continue;
              if (overlay !== null && isOverlay(overlay, x, y)) continue;
              best = value;
              bx = x;
              by = y;
            }
          }
          if (bx < 0) break;
          points.push(bx, by);
        }
      }
    }
    const count = points.length / 2;
    if (count < 12) return { toNext: null, tracked: 0, inliers: 0 };
    const p0 = cv.matFromArray(count, 1, cv.CV_32FC2, new Float32Array(points));
    const p1 = new cv.Mat();
    const pb = new cv.Mat();
    const st = new cv.Mat();
    const er = new cv.Mat();
    const st2 = new cv.Mat();
    const er2 = new cv.Mat();
    mats.push(p0, p1, pb, st, er, st2, er2);
    const win = new cv.Size(21, 21);
    const criteria = new cv.TermCriteria(cv.TermCriteria_EPS | cv.TermCriteria_COUNT, 30, 0.01);
    cv.calcOpticalFlowPyrLK(prevMat, nextMat, p0, p1, st, er, win, 3, criteria);
    cv.calcOpticalFlowPyrLK(nextMat, prevMat, p1, pb, st2, er2, win, 3, criteria);
    const a = p0.data32F;
    const b = p1.data32F;
    const back = pb.data32F;
    const src: number[] = [];
    const dst: number[] = [];
    for (let i = 0; i < count; i += 1) {
      if (st.data[i] !== 1 || st2.data[i] !== 1) continue;
      if (Math.hypot(back[2 * i]! - a[2 * i]!, back[2 * i + 1]! - a[2 * i + 1]!) > 0.8) continue;
      src.push(a[2 * i]!, a[2 * i + 1]!);
      dst.push(b[2 * i]!, b[2 * i + 1]!);
    }
    const tracked = src.length / 2;
    if (overlay !== null && tracked >= 12) {
      const travel: number[] = [];
      for (let i = 0; i < tracked; i += 1) travel.push(Math.hypot(dst[2 * i]! - src[2 * i]!, dst[2 * i + 1]! - src[2 * i + 1]!));
      const median = [...travel].sort((p, q) => p - q)[Math.floor(tracked / 2)]!;
      if (median > OVERLAY_MOVING) {
        for (let i = 0; i < tracked; i += 1) {
          const cell = Math.floor(src[2 * i + 1]! / OVERLAY_CELL) * overlay.cols + Math.floor(src[2 * i]! / OVERLAY_CELL);
          overlay.seen[cell] = Math.min(65535, overlay.seen[cell]! + 1);
          if (travel[i]! <= OVERLAY_STILL) overlay.still[cell] = Math.min(65535, overlay.still[cell]! + 1);
        }
      }
      // Corners that sat still while the picture moved are graphics: drop them from this frame's fit too.
      if (median > OVERLAY_MOVING) {
        for (let i = tracked - 1; i >= 0; i -= 1) {
          if (travel[i]! > OVERLAY_STILL) continue;
          src.splice(2 * i, 2);
          dst.splice(2 * i, 2);
        }
      }
    }
    if (src.length / 2 < 12) return { toNext: null, tracked: src.length / 2, inliers: 0 };
    const kept = src.length / 2;
    const srcMat = cv.matFromArray(kept, 1, cv.CV_32FC2, new Float32Array(src));
    const dstMat = cv.matFromArray(kept, 1, cv.CV_32FC2, new Float32Array(dst));
    const inlierMask = new cv.Mat();
    mats.push(srcMat, dstMat, inlierMask);
    const hMat = cv.findHomography(srcMat, dstMat, cv.RANSAC, 1.5, inlierMask);
    mats.push(hMat);
    if (hMat.rows !== 3) return { toNext: null, tracked: kept, inliers: 0 };
    let inliers = 0;
    for (let i = 0; i < kept; i += 1) if (inlierMask.data[i]) inliers += 1;
    // Most of the picture must agree on one motion; otherwise it is a cut or a blur, not a camera move.
    if (inliers < Math.max(12, kept * 0.4)) return { toNext: null, tracked: kept, inliers };
    const hd = hMat.data64F;
    const px: Mat3 = [hd[0]!, hd[1]!, hd[2]!, hd[3]!, hd[4]!, hd[5]!, hd[6]!, hd[7]!, hd[8]!];
    return { toNext: pixelToNormalised(px, w, h), tracked: kept, inliers };
  } finally {
    for (const mat of mats) mat.delete();
  }
};

// ---------- the painted markings ----------

type Marking = { p: Vec2; t: Vec2 };

const BOX_DEPTH = 16.5;
const BOX_HALF = 20.16;
const AREA_DEPTH = 5.5;
const AREA_HALF = 9.16;
const MID = PITCH_WIDTH / 2;

/** Points every ~1 m along every painted marking, with the marking's direction there (metres). */
const markingSamples = (() => {
  const out: Marking[] = [];
  const segment = (a: Vec2, b: Vec2) => {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.round(length));
    const t: Vec2 = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    for (let i = 0; i <= steps; i += 1) out.push({ p: [a[0] + ((b[0] - a[0]) * i) / steps, a[1] + ((b[1] - a[1]) * i) / steps], t });
  };
  const arc = (cx: number, cy: number, radius: number, from: number, to: number) => {
    const steps = Math.max(2, Math.round(Math.abs(to - from) * radius));
    for (let i = 0; i <= steps; i += 1) {
      const angle = from + ((to - from) * i) / steps;
      out.push({ p: [cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius], t: [-Math.sin(angle), Math.cos(angle)] });
    }
  };
  const L = PITCH_LENGTH;
  const W = PITCH_WIDTH;
  segment([0, 0], [L, 0]);
  segment([0, W], [L, W]);
  segment([0, 0], [0, W]);
  segment([L, 0], [L, W]);
  segment([L / 2, 0], [L / 2, W]);
  arc(L / 2, MID, 9.15, 0, Math.PI * 2);
  for (const side of [0, 1]) {
    const x = (depth: number) => (side === 0 ? depth : L - depth);
    segment([x(0), MID - BOX_HALF], [x(BOX_DEPTH), MID - BOX_HALF]);
    segment([x(BOX_DEPTH), MID - BOX_HALF], [x(BOX_DEPTH), MID + BOX_HALF]);
    segment([x(0), MID + BOX_HALF], [x(BOX_DEPTH), MID + BOX_HALF]);
    segment([x(0), MID - AREA_HALF], [x(AREA_DEPTH), MID - AREA_HALF]);
    segment([x(AREA_DEPTH), MID - AREA_HALF], [x(AREA_DEPTH), MID + AREA_HALF]);
    segment([x(0), MID + AREA_HALF], [x(AREA_DEPTH), MID + AREA_HALF]);
    const half = Math.acos((BOX_DEPTH - 11) / 9.15);
    if (side === 0) arc(x(11), MID, 9.15, -half, half);
    else arc(x(11), MID, 9.15, Math.PI - half, Math.PI + half);
  }
  return out;
})();

/** Pitch points every 5 m (plus the run-off), the prior that keeps a snap close to its prediction. */
const GRID: Vec2[] = (() => {
  const out: Vec2[] = [];
  for (let x = -5; x <= PITCH_LENGTH + 5; x += 5) for (let y = -4; y <= PITCH_WIDTH + 4; y += 4) out.push([x, y]);
  return out;
})();

/** Truncation of the distance to the nearest painted line, in map pixels. */
const DIST_CAP = 8;

/**
 * Distance (map pixels, capped) from every pixel to the nearest painted
 * line pixel: a two-pass chamfer transform (3-4 weights) of the line bits.
 */
export const distanceMap = (frame: MapFrame): Uint8Array => {
  const w = frame.width;
  const h = frame.height;
  const big = DIST_CAP * 3 + 3;
  const d = new Uint8Array(w * h).fill(big);
  for (let o = 0; o < w * h; o += 1) if ((frame.lines[o >> 3]! & (1 << (o & 7))) !== 0) d[o] = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = y * w + x;
      let v = d[o]!;
      if (x > 0) v = Math.min(v, d[o - 1]! + 3);
      if (y > 0) {
        v = Math.min(v, d[o - w]! + 3);
        if (x > 0) v = Math.min(v, d[o - w - 1]! + 4);
        if (x < w - 1) v = Math.min(v, d[o - w + 1]! + 4);
      }
      d[o] = Math.min(big, v);
    }
  }
  for (let y = h - 1; y >= 0; y -= 1) {
    for (let x = w - 1; x >= 0; x -= 1) {
      const o = y * w + x;
      let v = d[o]!;
      if (x < w - 1) v = Math.min(v, d[o + 1]! + 3);
      if (y < h - 1) {
        v = Math.min(v, d[o + w]! + 3);
        if (x < w - 1) v = Math.min(v, d[o + w + 1]! + 4);
        if (x > 0) v = Math.min(v, d[o + w - 1]! + 4);
      }
      d[o] = Math.min(big, v);
    }
  }
  // Chamfer units are thirds of a pixel; store whole pixels times 4 for a little sub-pixel resolution.
  for (let o = 0; o < d.length; o += 1) d[o] = Math.round((d[o]! / 3) * 4);
  return d;
};

const inside = (frame: MapFrame, [x, y]: Vec2, margin: number): boolean => x >= margin && y >= margin && x < frame.width - margin && y < frame.height - margin;

/** Marking samples (metres) visible through a map-grid homography and not covered by a player. */
const visibleSamples = (toMap: Mat3, frame: MapFrame, masked: readonly MapBox[]): Vec2[] => {
  const out: Vec2[] = [];
  for (const sample of markingSamples) {
    const at = project(toMap, sample.p);
    if (at === null || !inside(frame, at, 2)) continue;
    if (masked.some((box) => at[0] >= box[0] && at[0] <= box[2] && at[1] >= box[1] && at[1] <= box[3])) continue;
    out.push(sample.p);
  }
  return out;
};

/** Distance to the nearest line at a map point, in pixels (capped; bilinear between pixels). */
const distanceAt = (dist: Uint8Array, frame: MapFrame, [x, y]: Vec2): number => {
  const w = frame.width;
  if (!(x >= 0 && y >= 0 && x < w - 1 && y < frame.height - 1)) return DIST_CAP;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const ax = x - x0;
  const ay = y - y0;
  const o = y0 * w + x0;
  const v = (dist[o]! * (1 - ax) + dist[o + 1]! * ax) * (1 - ay) + (dist[o + w]! * (1 - ax) + dist[o + w + 1]! * ax) * ay;
  return Math.min(DIST_CAP, v / 4);
};

/** Share of visible marking samples with a painted line within 1.5 map pixels (how well a homography sits on the lines). */
export const lineScore = (toImage: Mat3, frame: MapFrame, masked: readonly MapBox[] = [], dist: Uint8Array = distanceMap(frame)): { score: number; visible: number } => {
  const toMap = multiply(scaleMat(frame.width, frame.height), toImage);
  const samples = visibleSamples(toMap, frame, masked);
  if (samples.length === 0) return { score: 0, visible: 0 };
  let hits = 0;
  for (const p of samples) {
    const at = project(toMap, p);
    if (at !== null && distanceAt(dist, frame, at) <= 1.5) hits += 1;
  }
  return { score: hits / samples.length, visible: samples.length };
};

export type Snap = { toImage: Mat3; score: number; visible: number };

export type SnapOptions = {
  /** Largest first step of the search, in map pixels (how far off the prediction may be). */
  reach: number;
  /** Weight of staying near the prediction (0 = lines only). */
  prior: number;
  /** A precomputed distance map of the frame. */
  dist?: Uint8Array;
};

/** At least this many marking samples must be in view, and this share of them on a line after the snap. */
const MIN_VISIBLE = 40;
const MIN_SCORE = 0.3;

/**
 * Snaps a predicted homography (pitch metres -> normalised picture) onto
 * the painted lines of the frame by chamfer matching: the picture positions
 * of four pitch points spread over the view are moved (a pattern search,
 * coarse to fine) to minimise the capped distance from every visible
 * marking sample to the nearest line pixel, plus a prior that keeps the
 * view near the prediction (so a view showing only parallel lines cannot
 * slide). Null when too few markings are in view or too few sit on lines
 * afterwards.
 */
export const snapToLines = (predicted: Mat3, frame: MapFrame, masked: readonly MapBox[], options: SnapOptions): Snap | null => {
  const toMapScale = scaleMat(frame.width, frame.height);
  const start = multiply(toMapScale, predicted);
  const dist = options.dist ?? distanceMap(frame);
  // The four control points: visible grid points spanning the view (its extreme corners in metres).
  const visibleGrid = GRID.filter((p) => {
    const at = project(start, p);
    return at !== null && inside(frame, at, -frame.width * 0.25);
  });
  if (visibleGrid.length < 4) return null;
  const pick = (score: (p: Vec2) => number) => visibleGrid.reduce((best, p) => (score(p) > score(best) ? p : best));
  const controls: Vec2[] = [pick(([x, y]) => -x - y), pick(([x, y]) => x - y), pick(([x, y]) => x + y), pick(([x, y]) => -x + y)];
  if (new Set(controls.map((p) => p.join(","))).size < 4) return null;
  const base = controls.map((p) => project(start, p)!);
  const samples = visibleSamples(start, frame, masked);
  if (samples.length < MIN_VISIBLE) return null;
  const prior = visibleGrid.filter((p) => inside(frame, project(start, p)!, 0)).map((p) => ({ p, at: project(start, p)! }));

  const build = (params: number[]): Mat3 | null =>
    fitHomography(
      controls,
      base.map(([x, y], index) => [x + params[index * 2]!, y + params[index * 2 + 1]!] as Vec2),
    );
  const cost = (m: Mat3 | null): number => {
    if (m === null) return Infinity;
    let total = 0;
    for (const p of samples) {
      const at = project(m, p);
      const d = at === null ? DIST_CAP : distanceAt(dist, frame, at);
      total += (d * d) / (DIST_CAP * DIST_CAP);
    }
    let drift = 0;
    for (const point of prior) {
      const at = project(m, point.p);
      drift += at === null ? 100 : ((at[0] - point.at[0]) ** 2 + (at[1] - point.at[1]) ** 2) / 100;
    }
    return total / samples.length + (options.prior * drift) / Math.max(1, prior.length);
  };
  const params = new Array<number>(8).fill(0);
  let best = cost(build(params));
  for (let step = options.reach; step >= 0.25; step /= 2) {
    for (let round = 0; round < 12; round += 1) {
      let improved = false;
      for (let k = 0; k < 8; k += 1) {
        for (const sign of [1, -1]) {
          params[k]! += sign * step;
          const value = cost(build(params));
          if (value < best - 1e-9) {
            best = value;
            improved = true;
            break;
          }
          params[k]! -= sign * step;
        }
      }
      if (!improved) break;
    }
  }
  const snapped = build(params);
  if (snapped === null) return null;
  const inverseScale = invert(toMapScale);
  if (inverseScale === null) return null;
  const toImage = scaleToUnit(multiply(inverseScale, snapped));
  const { score, visible } = lineScore(toImage, frame, masked, dist);
  if (visible < MIN_VISIBLE || score < MIN_SCORE) return null;
  return { toImage, score, visible };
};

// ---------- carrying the calibration through a shot ----------

export type CameraFrame = { toImage: Mat3 | null; camera: "anchor" | "lines" | "motion" | null };

export type CameraInput = {
  frames: MapFrame[];
  /** motion[i]: frame i-1 -> frame i (normalised); motion[0] and cuts are null. */
  motion: (Mat3 | null)[];
  /** Per frame, map-pixel boxes of the people found there. */
  masked: MapBox[][];
  shots: { firstFrame: number; lastFrame: number }[];
  /** Calibrations placed on frames: pitch metres -> normalised picture. */
  anchors: { frame: number; toImage: Mat3 }[];
};

/**
 * The analyst's points are close, not exact (tens of pixels off at 720p is
 * common): the anchor snap reaches far and barely holds to them. A carried
 * frame is already within a few pixels: a short reach and a firmer prior.
 */
export const ANCHOR_SNAP: SnapOptions = { reach: 32, prior: 0.005 };
const STEP_SNAP: SnapOptions = { reach: 4, prior: 0.1 };

/** Blends homographies by weights through a grid of visible pitch points. */
const blend = (parts: { toImage: Mat3; weight: number }[]): Mat3 | null => {
  if (parts.length === 1) return parts[0]!.toImage;
  const from: Vec2[] = [];
  const to: Vec2[] = [];
  for (const p of GRID) {
    const projected = parts.map((part) => project(part.toImage, p));
    if (projected.some((at) => at === null || at[0] < -0.5 || at[0] > 1.5 || at[1] < -0.5 || at[1] > 1.5)) continue;
    let x = 0;
    let y = 0;
    let total = 0;
    projected.forEach((at, index) => {
      const weight = parts[index]!.weight;
      x += at![0] * weight;
      y += at![1] * weight;
      total += weight;
    });
    from.push(p);
    to.push([x / total, y / total]);
  }
  if (from.length < 8) return [...parts].sort((a, b) => b.weight - a.weight)[0]!.toImage;
  return fitHomography(from, to);
};

/**
 * Carries the anchors through their shots. Frames of a shot with no
 * anchor get null.
 */
export const solveCamera = (input: CameraInput): CameraFrame[] => {
  const out: CameraFrame[] = input.frames.map(() => ({ toImage: null, camera: null }));
  for (const shot of input.shots) {
    const anchors = input.anchors
      .filter((anchor) => anchor.frame >= shot.firstFrame && anchor.frame <= shot.lastFrame)
      .sort((a, b) => a.frame - b.frame);
    if (anchors.length === 0) continue;
    // Each anchor, snapped onto its own frame's lines with a strong prior (the analyst's points are close, not exact).
    const placed = anchors.map((anchor) => {
      const snap = snapToLines(anchor.toImage, input.frames[anchor.frame]!, input.masked[anchor.frame] ?? [], ANCHOR_SNAP);
      return { frame: anchor.frame, toImage: snap?.toImage ?? anchor.toImage };
    });
    const step = (from: CameraFrame, f: number, direction: 1 | -1): CameraFrame => {
      // Forward: motion[f] takes f-1 to f. Backward: its inverse takes f+1 to f.
      const motion = direction === 1 ? input.motion[f] : input.motion[f + 1];
      const move = motion === null || motion === undefined ? null : direction === 1 ? motion : invert(motion);
      const predicted = move === null ? from.toImage! : scaleToUnit(multiply(move, from.toImage!));
      const snap = snapToLines(predicted, input.frames[f]!, input.masked[f] ?? [], STEP_SNAP);
      return snap !== null ? { toImage: snap.toImage, camera: "lines" } : { toImage: predicted, camera: "motion" };
    };
    const forward = new Map<number, CameraFrame>();
    const backward = new Map<number, CameraFrame>();
    placed.forEach((anchor, index) => {
      const end = placed[index + 1]?.frame ?? shot.lastFrame + 1;
      let current: CameraFrame = { toImage: anchor.toImage, camera: "anchor" };
      forward.set(anchor.frame, current);
      for (let f = anchor.frame + 1; f < end; f += 1) {
        current = step(current, f, 1);
        forward.set(f, current);
      }
      const start = placed[index - 1]?.frame ?? shot.firstFrame - 1;
      current = { toImage: anchor.toImage, camera: "anchor" };
      for (let f = anchor.frame - 1; f > start; f -= 1) {
        current = step(current, f, -1);
        backward.set(f, current);
      }
    });
    for (let f = shot.firstFrame; f <= shot.lastFrame; f += 1) {
      const anchor = placed.find((candidate) => candidate.frame === f);
      if (anchor !== undefined) {
        out[f] = { toImage: anchor.toImage, camera: "anchor" };
        continue;
      }
      const ahead = forward.get(f);
      const behind = backward.get(f);
      if (ahead !== undefined && behind !== undefined) {
        const before = placed.filter((candidate) => candidate.frame < f).at(-1)!.frame;
        const after = placed.find((candidate) => candidate.frame > f)!.frame;
        const w = (f - before) / (after - before);
        const mixed = blend([
          { toImage: ahead.toImage!, weight: 1 - w },
          { toImage: behind.toImage!, weight: w },
        ]);
        out[f] = { toImage: mixed, camera: ahead.camera === "lines" || behind.camera === "lines" ? "lines" : "motion" };
      } else {
        out[f] = ahead ?? behind ?? { toImage: null, camera: null };
      }
    }
  }
  return out;
};
