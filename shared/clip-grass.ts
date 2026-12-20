/**
 * The grass of the 3D pitch, matched to the footage (ticket scl-7rb.2).
 *
 * The 3D moment's ground is drawn in the clip's own grass colours so the
 * cross-fade from the broadcast picture into the 3D reads as the same
 * pitch: a base tone and a lighter mowing-stripe tone, the stripes running
 * the way the footage's do, as wide as theirs and in the same place.
 *
 * `measureGrass` reads them from footage frames: every grass-looking pixel
 * inside the calibrated pitch (the broadcast camera of that frame projects
 * pitch metres into the picture) is one sample. White lines, kits, the
 * crowd and the score bug drop out by colour, not by position. The stripes
 * are a square wave fitted along the pitch's length and across it on the
 * samples' brightness (with the slow far-to-near light gradient taken out
 * first); the better fit wins when it explains enough of the variation,
 * else the pitch keeps its colours with a faint default stripe along the
 * length. The frames are supplied by the caller (the server decodes them
 * with ffmpeg the way the render does), so this module stays pure.
 */

import type { Vec2 } from "./clip-pitch.js";
import { PITCH_LENGTH, PITCH_WIDTH } from "./clip-pitch.js";

/** How mowing stripes run: bands across the length (`length`: the stripes' edges cross the touchlines), across the width, or none. */
export type StripeAxis = "length" | "width" | "none";

export type GrassLook = {
  /** The darker grass tone, "#rrggbb" in the footage's sRGB. */
  base: string;
  /** The lighter mowing-stripe tone. */
  stripe: string;
  axis: StripeAxis;
  /** Width of one stripe in metres (a light and a dark one make a period). */
  width: number;
  /** Where a light stripe starts, metres along the axis from the pitch's origin corner, modulo two widths. */
  phase: number;
  /** True when the colours came from the footage; false for the defaults. */
  measured: boolean;
};

/** Typical broadcast grass with 18 stripes along the length: the look when nothing could be measured. */
export const DEFAULT_GRASS: GrassLook = { base: "#3d7a34", stripe: "#468a3c", axis: "length", width: PITCH_LENGTH / 18, phase: 0, measured: false };

export const MIN_STRIPE = 2;
export const MAX_STRIPE = 15;

/** One footage frame: RGB or RGBA pixels and a projection from pitch metres to picture fractions (null: behind the camera). */
export type GrassFrame = {
  pixels: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  channels: 3 | 4;
  project: ((point: Vec2) => Vec2 | null) | null;
};

type Sample = { x: number; y: number; r: number; g: number; b: number; l: number };

const hex = (r: number, g: number, b: number): string =>
  `#${[r, g, b].map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0")).join("")}`;

export const parseHex = (value: string): [number, number, number] => {
  const n = Number.parseInt(value.slice(1, 7), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** Lightens (amount > 0) or darkens a colour by a fraction of its own value. */
export const shade = (value: string, amount: number): string => {
  const [r, g, b] = parseHex(value);
  return hex(r * (1 + amount), g * (1 + amount), b * (1 + amount));
};

const median = (values: number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** A pixel that looks like grass: green leads both other channels, not too dark, not washed out to white. */
export const isGrassPixel = (r: number, g: number, b: number): boolean => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 28 || max > 235) return false;
  if (g < r * 1.04 || g < b * 1.04) return false;
  return (max - min) / max > 0.14;
};

const luminance = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

const pixelAt = (frame: GrassFrame, u: number, v: number): [number, number, number] | null => {
  if (!(u >= 0.005 && u <= 0.995 && v >= 0.005 && v <= 0.995)) return null;
  const x = Math.floor(u * frame.width);
  const y = Math.floor(v * frame.height);
  const o = (y * frame.width + x) * frame.channels;
  return [frame.pixels[o]!, frame.pixels[o + 1]!, frame.pixels[o + 2]!];
};

/** Samples of one frame: the pitch walked in a 0.5 x 0.5 m grid (a little past the lines, where the mown grass goes on). */
const pitchSamples = (frame: GrassFrame, out: Sample[]): void => {
  if (frame.project === null) return;
  for (let x = -1.5; x <= PITCH_LENGTH + 1.5; x += 0.5) {
    for (let y = -1.5; y <= PITCH_WIDTH + 1.5; y += 0.5) {
      const at = frame.project([x, y]);
      if (at === null) continue;
      const pixel = pixelAt(frame, at[0], at[1]);
      if (pixel === null) continue;
      const [r, g, b] = pixel;
      if (!isGrassPixel(r, g, b)) continue;
      out.push({ x, y, r, g, b, l: luminance(r, g, b) });
    }
  }
};

/** Grass colour of a frame without a camera: the green pixels of the picture's lower two thirds (no stripes known). */
const pictureSamples = (frame: GrassFrame, out: Sample[]): void => {
  const step = Math.max(1, Math.floor(frame.width / 160));
  for (let y = Math.floor(frame.height / 3); y < frame.height; y += step) {
    for (let x = 0; x < frame.width; x += step) {
      const o = (y * frame.width + x) * frame.channels;
      const r = frame.pixels[o]!;
      const g = frame.pixels[o + 1]!;
      const b = frame.pixels[o + 2]!;
      if (isGrassPixel(r, g, b)) out.push({ x: Number.NaN, y: Number.NaN, r, g, b, l: luminance(r, g, b) });
    }
  }
};

type StripeFit = { axis: "length" | "width"; width: number; phase: number; score: number };

/**
 * The best square wave along one axis: brightness per 1 m bin (median),
 * the slow trend (a 15 m moving median) removed, then every stripe width
 * and phase in 0.25 m steps scored by the share of the bins' variance the
 * two-level wave explains. Bins without enough samples are left out.
 */
const fitAxis = (samples: Sample[], axis: "length" | "width"): StripeFit | null => {
  const span = axis === "length" ? PITCH_LENGTH : PITCH_WIDTH;
  const bins: number[][] = Array.from({ length: Math.ceil(span) + 3 }, () => []);
  for (const sample of samples) {
    const c = axis === "length" ? sample.x : sample.y;
    const index = Math.floor(c + 1.5);
    if (index >= 0 && index < bins.length) bins[index]!.push(sample.l);
  }
  const raw = bins.map((values) => (values.length >= 6 ? median(values) : null));
  const centres = raw.map((_, index) => index - 1.5 + 0.5);
  const detrended: { c: number; v: number }[] = [];
  raw.forEach((value, index) => {
    if (value === null) return;
    const near: number[] = [];
    for (let k = index - 7; k <= index + 7; k += 1) if (raw[k] !== null && raw[k] !== undefined) near.push(raw[k]!);
    detrended.push({ c: centres[index]!, v: value - median(near) });
  });
  if (detrended.length < 12) return null;
  const mean = detrended.reduce((sum, item) => sum + item.v, 0) / detrended.length;
  const total = detrended.reduce((sum, item) => sum + (item.v - mean) ** 2, 0);
  if (total <= 1e-6) return null;
  let best: StripeFit | null = null;
  for (let width = MIN_STRIPE + 1; width <= Math.min(MAX_STRIPE, span / 4); width += 0.25) {
    for (let phase = 0; phase < 2 * width - 1e-6; phase += 0.25) {
      let inSum = 0;
      let inN = 0;
      let outSum = 0;
      let outN = 0;
      for (const item of detrended) {
        const m = (((item.c - phase) % (2 * width)) + 2 * width) % (2 * width);
        if (m < width) {
          inSum += item.v;
          inN += 1;
        } else {
          outSum += item.v;
          outN += 1;
        }
      }
      if (inN < 4 || outN < 4) continue;
      const a = inSum / inN;
      const b = outSum / outN;
      // Only the light-stripe phase counts: the dark phase is the same wave shifted by one width.
      if (a <= b) continue;
      const explained = inN * (a - mean) ** 2 + outN * (b - mean) ** 2;
      const score = explained / total;
      if (best === null || score > best.score) best = { axis, width, phase, score };
    }
  }
  return best;
};

/** The minimum share of variance a stripe wave must explain, and the minimum brightness step between light and dark (8-bit levels). */
const MIN_SCORE = 0.35;
const MIN_STEP = 1.5;

/**
 * The grass of a moment from its footage frames; null when no frame showed
 * enough grass (too few samples to trust a colour).
 */
export const measureGrass = (frames: readonly GrassFrame[]): GrassLook | null => {
  const samples: Sample[] = [];
  for (const frame of frames) pitchSamples(frame, samples);
  if (samples.length < 400) {
    const loose: Sample[] = [];
    for (const frame of frames) pictureSamples(frame, loose);
    if (loose.length < 400) return null;
    const base = hex(median(loose.map((s) => s.r)), median(loose.map((s) => s.g)), median(loose.map((s) => s.b)));
    return { ...DEFAULT_GRASS, base: shade(base, -0.03), stripe: shade(base, 0.04), measured: true };
  }
  const fits = [fitAxis(samples, "length"), fitAxis(samples, "width")].filter((fit): fit is StripeFit => fit !== null);
  const best = fits.sort((a, b) => b.score - a.score)[0];
  if (best !== undefined && best.score >= MIN_SCORE) {
    const light: Sample[] = [];
    const dark: Sample[] = [];
    for (const sample of samples) {
      const c = best.axis === "length" ? sample.x : sample.y;
      const m = (((c - best.phase) % (2 * best.width)) + 2 * best.width) % (2 * best.width);
      // The middle of each stripe only: its edges blur into the neighbour.
      const edge = Math.min(m, Math.abs(m - best.width), 2 * best.width - m);
      if (edge < 0.75) continue;
      (m < best.width ? light : dark).push(sample);
    }
    if (light.length >= 100 && dark.length >= 100) {
      const tone = (group: Sample[]) => [median(group.map((s) => s.r)), median(group.map((s) => s.g)), median(group.map((s) => s.b))] as const;
      const [lr, lg, lb] = tone(light);
      const [dr, dg, db] = tone(dark);
      if (luminance(lr, lg, lb) - luminance(dr, dg, db) >= MIN_STEP) {
        return { base: hex(dr, dg, db), stripe: hex(lr, lg, lb), axis: best.axis, width: best.width, phase: best.phase, measured: true };
      }
    }
  }
  // No stripes to trust: the footage's colour with a faint default stripe, so the 3D grass still has texture.
  const base = hex(median(samples.map((s) => s.r)), median(samples.map((s) => s.g)), median(samples.map((s) => s.b)));
  return { ...DEFAULT_GRASS, base: shade(base, -0.025), stripe: shade(base, 0.035), measured: true };
};

/** The scene entry's `grass` override laid over a measured (or default) look. */
export const grassWith = (look: GrassLook | null, override: Partial<Omit<GrassLook, "measured">> | undefined): GrassLook => {
  const base = look ?? DEFAULT_GRASS;
  if (override === undefined) return base;
  return {
    base: override.base ?? base.base,
    stripe: override.stripe ?? base.stripe,
    axis: override.axis ?? base.axis,
    width: override.width ?? base.width,
    phase: override.phase ?? base.phase,
    measured: base.measured,
  };
};
