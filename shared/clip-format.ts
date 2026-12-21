/**
 * The edited video's format (ticket scl-7rb.21, docs/clip-edit-format.md
 * "Format"): the ratio the edited video is cropped to (Original, 16:9,
 * 9:16, 1:1, 4:5) and how its crop frame moves over the picture - "follow"
 * (the frame follows the ball by itself, from the ball pass over the whole
 * clip, the person's ball corrections and the tracking, with pins the
 * person sets) or "manual" (the frame sits where the person's crop keys
 * put it).
 *
 * The crop frame lies inside the clip edit's own zoom (its camera keys):
 * the zoom picks the part of the picture on screen, the crop picks the
 * ratio-shaped window inside it. The crop always takes the zoom's whole
 * height (or its whole width for a ratio wider than the picture), so it
 * only moves along one axis.
 *
 * Everything here is pure and shared: the editor's stage and the server
 * render compute the exact same frame from the same documents.
 */

import { applyEase, cameraAt, clamp, round4, type CameraRect, type ClipEdit } from "./clip-edit.js";
import { groundMappingAt } from "./clip-ground.js";
import { project, type Vec2 } from "./clip-pitch.js";
import type { Scene3d } from "./clip-scene3d.js";
import type { ClipTracking } from "./clip-tracking.js";

export const FORMAT_RATIOS = ["original", "16:9", "9:16", "1:1", "4:5"] as const;
export type FormatRatio = (typeof FORMAT_RATIOS)[number];
export type CropRatio = Exclude<FormatRatio, "original">;

/** Width / height of each ratio. */
export const RATIO_VALUE: Record<CropRatio, number> = { "16:9": 16 / 9, "9:16": 9 / 16, "1:1": 1, "4:5": 4 / 5 };

/** Where each ratio is posted: the Format picker's hint. */
export const RATIO_USE: Record<FormatRatio, string> = {
  original: "the clip's own frame",
  "16:9": "YouTube",
  "9:16": "Stories, Reels, TikTok, Shorts",
  "1:1": "square posts",
  "4:5": "Instagram feed",
};

export const FRAME_MODES = ["follow", "manual"] as const;
export type FrameMode = (typeof FRAME_MODES)[number];

/** How a manual crop key moves to the next one: glide eased, glide even, or hold then jump. */
export const CROP_MOVES = ["ease", "linear", "cut"] as const;
export type CropMove = (typeof CROP_MOVES)[number];

/** A crop frame position: the frame's centre at source second `t`, in frame units. */
export type CropPin = { t: number; x: number; y: number };
export type CropKey = CropPin & { move: CropMove };

export type ClipFormat = {
  ratio: FormatRatio;
  frame: FrameMode;
  /** Follow ball: the person's pins, each holding the frame where they put it at its moment, easing back onto the ball around it. */
  pins: CropPin[];
  /** Manual: the crop keys. */
  keys: CropKey[];
};

export const MAX_CROP_KEYS = 200;
/** Seconds a follow pin takes to ease back onto the ball's path, each side. */
export const PIN_BLEND = 1;

/** The clip edit's format when the edited video is cropped, else null (the original frame). */
export const activeFormat = (edit: Pick<ClipEdit, "format">): (ClipFormat & { ratio: CropRatio }) | null =>
  edit.format !== undefined && edit.format.ratio !== "original" ? (edit.format as ClipFormat & { ratio: CropRatio }) : null;

// ---------- sizes ----------

const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);

/**
 * The edited video's pixel size for a ratio: the short side is the clip's
 * own height (1080 for a 1080p clip), so 9:16 of a 1080p clip is 1080x1920.
 * `crop` is the crop's own pixel size at the zoom's full view, and `upscale`
 * how much the render enlarges it (1 = none).
 */
export const outputSize = (ratio: FormatRatio, source: { width: number; height: number }): { width: number; height: number; crop: { width: number; height: number }; upscale: number } => {
  if (ratio === "original") return { width: source.width, height: source.height, crop: { width: source.width, height: source.height }, upscale: 1 };
  const r = RATIO_VALUE[ratio];
  const short = source.height;
  const width = r >= 1 ? even(short * r) : even(short);
  const height = r >= 1 ? even(short) : even(short / r);
  const aspect = source.width / source.height;
  const crop = r <= aspect ? { width: Math.round(source.height * r), height: source.height } : { width: source.width, height: Math.round(source.width / r) };
  return { width, height, crop, upscale: Math.round((height / crop.height) * 100) / 100 };
};

/** The crop frame's size (frame units) inside a view of the picture (`aspect` = the picture's width / height). */
export const cropSize = (ratio: CropRatio, aspect: number, view: CameraRect): { w: number; h: number } => {
  const r = RATIO_VALUE[ratio];
  return r <= aspect ? { w: (view.h * r) / aspect, h: view.h } : { w: view.w, h: (view.w * aspect) / r };
};

/** The crop frame of a given size centred as near `centre` as the view allows. */
export const cropRect = (view: CameraRect, size: { w: number; h: number }, centre: Vec2): CameraRect => {
  const x = clamp(centre[0] - size.w / 2, view.x, view.x + view.w - size.w);
  const y = clamp(centre[1] - size.h / 2, view.y, view.y + view.h - size.h);
  return { x, y, w: size.w, h: size.h };
};

/** A rectangle inside `view`, as fractions of the view (what a 3D moment's window is). */
export const relativeTo = (rect: CameraRect, view: CameraRect): CameraRect => ({
  x: (rect.x - view.x) / view.w,
  y: (rect.y - view.y) / view.h,
  w: rect.w / view.w,
  h: rect.h / view.h,
});

// ---------- the ball pass ----------

export const BALL_PASS_VERSION = 1;

/**
 * The ball pass (docs/clip-ballpass-format.md): the ball detector alone run
 * over the whole clip, its candidates linked into one path per shot. Stored
 * beside the clip as `<id>.ballpass.json`; the crop frame's Follow ball
 * reads it.
 */
export type BallPass = {
  version: typeof BALL_PASS_VERSION;
  clipId: string;
  createdAt: string;
  source: { width: number; height: number; fps: number; durationSeconds: number };
  analysis: { fps: number; frames: number; seconds: number; framesPerSecond: number; model: string };
  /** Source seconds where the picture cuts to another shot. */
  cuts: number[];
  /** Frame `f` is at source second f / analysis.fps; `image` is normalised; interpolated samples fill short gaps between detections. */
  samples: { f: number; image: Vec2; score: number; source: "detected" | "interpolated" }[];
};

/** Why a document cannot be this clip's ball pass, or null when it can. */
export const ballPassProblem = (value: unknown, clipId: string): string | null => {
  if (typeof value !== "object" || value === null) return "not a ball pass document";
  const doc = value as Partial<BallPass>;
  if (doc.version !== BALL_PASS_VERSION) return `version must be ${BALL_PASS_VERSION} (the worker and the server run different code: update the Mac's checkout)`;
  if (doc.clipId !== clipId) return `it is clip ${String(doc.clipId)}'s, the job is clip ${clipId}`;
  if (typeof doc.analysis !== "object" || doc.analysis === null || !(doc.analysis.fps > 0)) return "analysis missing";
  if (typeof doc.source !== "object" || doc.source === null) return "source missing";
  if (!Array.isArray(doc.samples) || !Array.isArray(doc.cuts)) return "samples or cuts missing";
  for (const sample of doc.samples) {
    if (typeof sample !== "object" || sample === null || !Number.isInteger(sample.f) || !Array.isArray(sample.image) || sample.image.length !== 2 || !sample.image.every(Number.isFinite)) {
      return "a sample is not {f, image, score, source}";
    }
  }
  return null;
};

// ---------- the follow path ----------

/** What the crop frame follows: every source that says where the ball is in the picture. */
export type FollowInput = {
  /** The picture's width / height. */
  aspect: number;
  edit: Pick<ClipEdit, "camera" | "pitch" | "pitches" | "time" | "trim"> & { format?: ClipFormat };
  ballPass: BallPass | null;
  /** The 3D scene: the person's (or agent's) ball corrections. */
  scene: Scene3d | null;
  /** The tracking slices of the clip's 3D moments (exactly what the editor and the render hold). */
  tracking: readonly (ClipTracking | null)[];
};

/** The follow path: the crop frame's centre on a fixed grid of source seconds. */
export type FollowPath = { step: number; xs: Float64Array; ys: Float64Array; ball: (Vec2 | null)[] };

/** The path's grid: 25 positions a second. */
export const FOLLOW_STEP = 0.04;
/** How far ahead of the ball the frame looks (seconds): it starts moving before the ball reaches the edge. */
const LEAD = 0.3;
/** Half the dead zone, as a share of the frame's size: the frame does not move while the ball stays this near its middle. */
const DEAD_ZONE = 0.16;
/** How quickly the frame closes on the ball once it leaves the dead zone (1/s), and its speed and acceleration limits (frame sizes per second, per second²). */
const GAIN = 2.6;
const MAX_SPEED = 2.4;
const MAX_ACCEL = 4;
/** The ball is never let closer than this share of the frame's size to its edge. */
const EDGE = 0.09;
/** Gaps in the ball shorter than this (seconds) are bridged; longer ones hold the frame still. */
const BRIDGE = 1;
/** After a longer gap the frame sets off this long (seconds) before the ball is seen again, so it glides there instead of snapping. */
const PRE_ROLL = 0.8;
/** A run of ball-pass sightings shorter than this (seconds) that jumps away from the ball on both sides is a stray detection. */
const STRAY_RUN = 0.5;
/** A jump between neighbouring sightings larger than this (frame units) breaks a run. */
const STRAY_JUMP = 0.1;

type Source = { image: Vec2; rank: number };

/** Every place the ball is seen in the picture, by grid index, keeping the best-ranked one (person 0, tracked 1, detected 2, filled in 3). */
const ballTargets = (input: FollowInput, count: number): (Source | null)[] => {
  const best: (Source | null)[] = new Array(count).fill(null);
  const put = (t: number, image: Vec2 | null, rank: number, spread = 0) => {
    if (image === null || !Number.isFinite(image[0]) || !Number.isFinite(image[1])) return;
    if (image[0] < -0.2 || image[0] > 1.2 || image[1] < -0.2 || image[1] > 1.2) return;
    const centre = Math.round(t / FOLLOW_STEP);
    for (let index = centre - spread; index <= centre + spread; index += 1) {
      if (index < 0 || index >= count) continue;
      const here = best[index];
      if (here === null || here === undefined || rank < here.rank) best[index] = { image, rank };
    }
  };
  if (input.ballPass !== null) {
    const fps = input.ballPass.analysis.fps;
    for (const sample of input.ballPass.samples) put(sample.f / fps, sample.image, sample.source === "detected" ? 2 : 3);
  }
  const trackings = input.tracking.filter((tracking): tracking is ClipTracking => tracking !== null);
  for (const tracking of trackings) {
    const fps = tracking.analysis.fps;
    for (const sample of tracking.ball.samples) put(sample.f / fps, sample.image, sample.source === "detected" ? 1 : 3);
  }
  // The ball corrections: a key's clicked point (or its spot seen through its frame's camera), a ball at a player's feet.
  for (const entry of input.scene?.moments ?? []) {
    const corrections = entry.corrections;
    for (const range of corrections?.ballWith ?? []) {
      for (const tracking of trackings) {
        const fps = tracking.analysis.fps;
        for (const track of tracking.tracks) {
          if (track.id !== range.with) continue;
          for (const sample of track.samples) {
            const t = sample.f / fps;
            if (t >= range.from - 1e-6 && t <= range.to + 1e-6) put(t, sample.foot, 0);
          }
        }
      }
    }
    // The keys replace every other sighting from the first to the last (as they do for the 3D ball): glided between in the picture.
    const keys = (corrections?.ball ?? [])
      .map((key) => ({
        t: key.t,
        image:
          key.image ??
          (() => {
            const mapping = groundMappingAt(input.edit, input.tracking, key.t);
            return mapping === null ? null : project(mapping.toImage, key.at);
          })(),
      }))
      .filter((key): key is { t: number; image: Vec2 } => key.image !== null)
      .sort((a, b) => a.t - b.t);
    keys.forEach((key, index) => {
      put(key.t, key.image, 0, 1);
      const next = keys[index + 1];
      if (next === undefined) return;
      for (let at = Math.ceil(key.t / FOLLOW_STEP); at * FOLLOW_STEP < next.t; at += 1) {
        const w = (at * FOLLOW_STEP - key.t) / (next.t - key.t);
        if (w > 0) put(at * FOLLOW_STEP, [key.image[0] + (next.image[0] - key.image[0]) * w, key.image[1] + (next.image[1] - key.image[1]) * w], 0);
      }
    });
  }
  return best;
};

/**
 * Stray ball-pass sightings dropped: a run of them (sightings each within
 * STRAY_JUMP of the last) shorter than STRAY_RUN that jumps away from the
 * ball seen just before and just after it - a white line or a boot taken for
 * the ball for a few frames. The person's and the tracking's ball are never
 * dropped.
 */
const dropStrays = (sources: (Source | null)[]): (Source | null)[] => {
  const out = [...sources];
  const runs: { from: number; to: number }[] = [];
  for (let index = 0; index < sources.length; index += 1) {
    const here = sources[index];
    if (here === null || here === undefined) continue;
    const run = runs[runs.length - 1];
    const last = run === undefined ? undefined : sources[run.to]!;
    if (run !== undefined && index - run.to <= Math.round(0.2 / FOLLOW_STEP) && last !== undefined && Math.hypot(here.image[0] - last.image[0], here.image[1] - last.image[1]) <= STRAY_JUMP) run.to = index;
    else runs.push({ from: index, to: index });
  }
  const near = Math.round(BRIDGE / FOLLOW_STEP);
  runs.forEach((run, index) => {
    if ((run.to - run.from + 1) * FOLLOW_STEP >= STRAY_RUN) return;
    for (let k = run.from; k <= run.to; k += 1) if (sources[k]!.rank < 2) return;
    const before = runs[index - 1];
    const after = runs[index + 1];
    const away = (other: { from: number; to: number } | undefined, edge: number, mine: number): boolean | null => {
      if (other === undefined || Math.abs(edge - mine) > near) return null;
      const a = sources[edge]!.image;
      const b = sources[mine]!.image;
      return Math.hypot(a[0] - b[0], a[1] - b[1]) > STRAY_JUMP;
    };
    const left = away(before, before?.to ?? -1, run.from);
    const right = away(after, after?.from ?? -1, run.to);
    // Away from the ball on both sides, or on the only side there is a ball nearby.
    if ((left === true && right !== false) || (right === true && left !== false)) for (let k = run.from; k <= run.to; k += 1) out[k] = null;
  });
  return out;
};

/** A median of three in time: one wild sample between two that agree is dropped. */
const despike = (targets: (Vec2 | null)[]): (Vec2 | null)[] =>
  targets.map((here, index) => {
    const before = targets[index - 1];
    const after = targets[index + 1];
    if (here === null || before === null || before === undefined || after === null || after === undefined) return here;
    const agree = Math.hypot(before[0] - after[0], before[1] - after[1]);
    const off = Math.min(Math.hypot(here[0] - before[0], here[1] - before[1]), Math.hypot(here[0] - after[0], here[1] - after[1]));
    return off > 0.08 && agree < off * 0.5 ? [(before[0] + after[0]) / 2, (before[1] + after[1]) / 2] : here;
  });

/** Short gaps bridged by a straight glide; a long gap holds the last place seen, then glides to the next over PRE_ROLL; before the first sighting the frame waits on it. */
const fillGaps = (targets: (Vec2 | null)[]): (Vec2 | null)[] => {
  const out = [...targets];
  let last = -1;
  for (let index = 0; index < out.length; index += 1) {
    if (out[index] === null) continue;
    if (last >= 0 && index - last > 1) {
      const a = out[last]!;
      const b = out[index]!;
      const gap = index - last;
      for (let k = last + 1; k < index; k += 1) {
        const w = (k - last) / gap;
        if (gap * FOLLOW_STEP <= BRIDGE) out[k] = [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
        else {
          // Held, then a glide over the gap's last PRE_ROLL to where the ball is seen again.
          const roll = Math.round(PRE_ROLL / FOLLOW_STEP);
          const p = clamp((k - (index - roll)) / roll, 0, 1);
          out[k] = [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p];
        }
      }
    }
    last = index;
  }
  if (last >= 0) for (let k = last + 1; k < out.length; k += 1) out[k] = out[last]!;
  const first = out.findIndex((value) => value !== null);
  if (first > 0) for (let k = 0; k < first; k += 1) out[k] = out[first]!;
  return out;
};

const gaussian = (values: Float64Array, sigma: number): Float64Array => {
  const radius = Math.ceil(sigma * 3);
  const weights: number[] = [];
  for (let k = -radius; k <= radius; k += 1) weights.push(Math.exp(-(k * k) / (2 * sigma * sigma)));
  const out = new Float64Array(values.length);
  for (let index = 0; index < values.length; index += 1) {
    let sum = 0;
    let weight = 0;
    for (let k = -radius; k <= radius; k += 1) {
      const at = Math.min(values.length - 1, Math.max(0, index + k));
      sum += values[at]! * weights[k + radius]!;
      weight += weights[k + radius]!;
    }
    out[index] = sum / weight;
  }
  return out;
};

/**
 * One axis of the lazy camera: a follower that stays put while the target
 * (the ball a little ahead in time) is inside the dead zone, then closes on
 * it with limited speed and acceleration, so it never jitters and never
 * snaps; smoothed once more without lag, then held so the ball itself never
 * comes nearer the edge than EDGE.
 */
const followAxis = (ball: Float64Array, ahead: Float64Array, size: Float64Array, lo: Float64Array, hi: Float64Array): Float64Array => {
  const count = ball.length;
  const out = new Float64Array(count);
  if (count === 0) return out;
  let position = clamp(ahead[0]!, lo[0]!, hi[0]!);
  let velocity = 0;
  const dt = FOLLOW_STEP;
  for (let index = 0; index < count; index += 1) {
    const span = size[index]!;
    const error = ahead[index]! - position;
    const dead = DEAD_ZONE * span;
    const wanted = Math.abs(error) <= dead ? 0 : clamp(GAIN * (Math.abs(error) - dead), 0, MAX_SPEED * span) * Math.sign(error);
    velocity += clamp(wanted - velocity, -MAX_ACCEL * span * dt, MAX_ACCEL * span * dt);
    position = clamp(position + velocity * dt, lo[index]!, hi[index]!);
    if (position === lo[index] || position === hi[index]) velocity = 0;
    out[index] = position;
  }
  const keepBall = (values: Float64Array, margin: number) => {
    for (let index = 0; index < count; index += 1) {
      const half = size[index]! / 2 - margin * size[index]!;
      values[index] = clamp(clamp(values[index]!, ball[index]! - half, ball[index]! + half), lo[index]!, hi[index]!);
    }
  };
  keepBall(out, EDGE);
  const smooth = gaussian(out, 0.12 / FOLLOW_STEP);
  keepBall(smooth, EDGE * 0.8);
  return smooth;
};

/**
 * The crop frame's automatic path over the whole clip: where the ball is
 * in the picture (the person's corrections first, then the tracking, then
 * the ball pass), spikes dropped and short gaps bridged, followed by a lazy
 * camera along each axis. Null when nothing says where the ball is.
 */
export const followPath = (input: FollowInput, ratio: CropRatio): FollowPath | null => {
  // The grid runs a second past the trim's end and depends on nothing else, so the editor and the render compute the same path.
  const count = Math.max(1, Math.ceil((input.edit.trim.end + 1) / FOLLOW_STEP) + 1);
  const raw = dropStrays(ballTargets(input, count)).map((source) => source?.image ?? null);
  if (raw.every((value) => value === null)) return null;
  const seen = raw.map((value) => value !== null);
  const targets = fillGaps(despike(raw)) as Vec2[];
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const w = new Float64Array(count);
  const h = new Float64Array(count);
  const loX = new Float64Array(count);
  const hiX = new Float64Array(count);
  const loY = new Float64Array(count);
  const hiY = new Float64Array(count);
  for (let index = 0; index < count; index += 1) {
    const view = cameraAt(input.edit, index * FOLLOW_STEP);
    const size = cropSize(ratio, input.aspect, view);
    xs[index] = targets[index]![0];
    ys[index] = targets[index]![1];
    w[index] = size.w;
    h[index] = size.h;
    loX[index] = view.x + size.w / 2;
    hiX[index] = view.x + view.w - size.w / 2;
    loY[index] = view.y + size.h / 2;
    hiY[index] = view.y + view.h - size.h / 2;
  }
  const shift = Math.round(LEAD / FOLLOW_STEP);
  const ahead = (values: Float64Array) => {
    const smooth = gaussian(values, 0.2 / FOLLOW_STEP);
    return smooth.map((_, index) => smooth[Math.min(count - 1, index + shift)]!);
  };
  return {
    step: FOLLOW_STEP,
    xs: followAxis(xs, ahead(xs), w, loX, hiX),
    ys: followAxis(ys, ahead(ys), h, loY, hiY),
    ball: targets.map((target, index) => (seen[index] ? target : null)),
  };
};

const sampleAt = (values: Float64Array, step: number, t: number): number => {
  const position = Math.max(0, t / step);
  const index = Math.floor(position);
  if (index >= values.length - 1) return values[values.length - 1]!;
  const w = position - index;
  return values[index]! + (values[index + 1]! - values[index]!) * w;
};

/** The automatic path's centre at source time t (the view's middle when there is no path). */
export const pathCentre = (path: FollowPath | null, view: CameraRect, t: number): Vec2 =>
  path === null ? [view.x + view.w / 2, view.y + view.h / 2] : [sampleAt(path.xs, path.step, t), sampleAt(path.ys, path.step, t)];

const byTime = <T extends { t: number }>(list: readonly T[]): T[] => [...list].sort((a, b) => a.t - b.t);

/** The manual keys' centre at t: held before the first and after the last, gliding (or cutting) between. */
export const keysCentre = (keys: readonly CropKey[], t: number): Vec2 | null => {
  const sorted = byTime(keys);
  const first = sorted[0];
  if (first === undefined) return null;
  if (t <= first.t) return [first.x, first.y];
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const a = sorted[index]!;
    const b = sorted[index + 1]!;
    if (t < a.t || t > b.t) continue;
    if (a.move === "cut") return t < b.t ? [a.x, a.y] : [b.x, b.y];
    const span = b.t - a.t;
    const p = span <= 0 ? 1 : applyEase(a.move === "linear" ? "linear" : "ease", (t - a.t) / span);
    return [a.x + (b.x - a.x) * p, a.y + (b.y - a.y) * p];
  }
  const last = sorted[sorted.length - 1]!;
  return [last.x, last.y];
};

/**
 * The follow pins' offset from the automatic path at t: a pin holds the
 * frame where the person put it at its moment and eases back onto the
 * path over PIN_BLEND each side; two pins closer than twice that glide
 * straight from one to the other.
 */
const pinOffset = (pins: readonly CropPin[], auto: (t: number) => Vec2, t: number): Vec2 => {
  const sorted = byTime(pins);
  if (sorted.length === 0) return [0, 0];
  const offsetOf = (pin: CropPin): Vec2 => {
    const at = auto(pin.t);
    return [pin.x - at[0], pin.y - at[1]];
  };
  const ease = (p: number) => applyEase("ease", clamp(p, 0, 1));
  let before: CropPin | undefined;
  let after: CropPin | undefined;
  for (const pin of sorted) {
    if (pin.t <= t) before = pin;
    else {
      after = pin;
      break;
    }
  }
  if (before !== undefined && after !== undefined && after.t - before.t <= 2 * PIN_BLEND) {
    const a = offsetOf(before);
    const b = offsetOf(after);
    const p = ease((t - before.t) / (after.t - before.t));
    return [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p];
  }
  let x = 0;
  let y = 0;
  if (before !== undefined && t - before.t < PIN_BLEND) {
    const a = offsetOf(before);
    const w = ease(1 - (t - before.t) / PIN_BLEND);
    x += a[0] * w;
    y += a[1] * w;
  }
  if (after !== undefined && after.t - t < PIN_BLEND) {
    const b = offsetOf(after);
    const w = ease(1 - (after.t - t) / PIN_BLEND);
    x += b[0] * w;
    y += b[1] * w;
  }
  return [x, y];
};

/** The crop frame's centre at source time t, before it is held inside the view. */
export const cropCentreAt = (format: ClipFormat, path: FollowPath | null, view: CameraRect, t: number): Vec2 => {
  if (format.frame === "manual") return keysCentre(format.keys, t) ?? [view.x + view.w / 2, view.y + view.h / 2];
  const auto = (at: number) => pathCentre(path, view, at);
  const base = auto(t);
  const offset = pinOffset(format.pins, auto, t);
  return [base[0] + offset[0], base[1] + offset[1]];
};

/**
 * The crop frame at source time t (frame units; its width and height differ
 * unless the ratio is the picture's own), or null when the edited video keeps
 * the original frame.
 */
export const cropAt = (edit: Pick<ClipEdit, "camera" | "format">, path: FollowPath | null, aspect: number, t: number): CameraRect | null => {
  const format = activeFormat(edit);
  if (format === null) return null;
  const view = cameraAt(edit, t);
  return cropRect(view, cropSize(format.ratio, aspect, view), cropCentreAt(format, path, view, t));
};

/**
 * Starts the manual keys from the follow path (switching Follow ball to
 * Manual): a few keys a person can work with. The two ends first, then the
 * moment the keys' glide strays furthest from the path (at least
 * `minGap` seconds from every other key), until the glide stays within
 * `tolerance` of the frame's width everywhere or `max` keys are placed.
 */
export const keysFromPath = (
  format: ClipFormat,
  path: FollowPath | null,
  edit: Pick<ClipEdit, "camera" | "trim">,
  aspect: number,
  tolerance = 0.05,
  max = 8,
  minGap = 0.5,
): CropKey[] => {
  const ratio = format.ratio === "original" ? null : format.ratio;
  const { start, end } = edit.trim;
  const centre = (t: number): Vec2 => {
    const view = cameraAt(edit, t);
    if (ratio === null) return [view.x + view.w / 2, view.y + view.h / 2];
    const rect = cropRect(view, cropSize(ratio, aspect, view), cropCentreAt({ ...format, frame: "follow" }, path, view, t));
    return [rect.x + rect.w / 2, rect.y + rect.h / 2];
  };
  const times: number[] = [];
  for (let t = start; t <= end + 1e-9; t += FOLLOW_STEP) times.push(Math.min(end, t));
  if (times[times.length - 1]! < end - 1e-6) times.push(end);
  const points = times.map(centre);
  const widths = times.map((t) => (ratio === null ? 1 : cropSize(ratio, aspect, cameraAt(edit, t)).w));
  const key = (index: number): CropKey => ({ t: round4(times[index]!), x: round4(points[index]![0]), y: round4(points[index]![1]), move: "ease" });
  let keys = times.length > 1 ? [0, times.length - 1] : [0];
  while (keys.length < max) {
    const crop = keys.map(key);
    let worst = { index: -1, error: tolerance };
    for (let index = 0; index < times.length; index += 1) {
      if (keys.some((other) => Math.abs(times[other]! - times[index]!) < minGap)) continue;
      const at = keysCentre(crop, times[index]!)!;
      const error = Math.hypot(at[0] - points[index]![0], at[1] - points[index]![1]) / widths[index]!;
      if (error > worst.error) worst = { index, error };
    }
    if (worst.index < 0) break;
    keys = [...keys, worst.index].sort((a, b) => a - b);
  }
  return keys.map(key);
};

// ---------- validation ----------

export type FormatProblem = { path: string; message: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks the clip edit's optional `format` (times against `duration`, 0..3600 when unknown). */
export const validateFormat = (value: unknown, duration: number | null): FormatProblem[] => {
  const problems: FormatProblem[] = [];
  if (!isObject(value)) return [{ path: "format", message: "must be an object {ratio, frame, pins, keys}" }];
  if (!FORMAT_RATIOS.includes(value["ratio"] as FormatRatio)) problems.push({ path: "format.ratio", message: `must be one of ${FORMAT_RATIOS.map((r) => JSON.stringify(r)).join(", ")}` });
  if (!FRAME_MODES.includes(value["frame"] as FrameMode)) problems.push({ path: "format.frame", message: `must be one of ${FRAME_MODES.map((m) => JSON.stringify(m)).join(", ")}` });
  const maxT = duration === null ? 3600 : Math.round((duration + 0.05) * 1000) / 1000;
  const checkList = (field: "pins" | "keys") => {
    const list = value[field];
    if (!Array.isArray(list)) {
      problems.push({ path: `format.${field}`, message: "must be an array" });
      return;
    }
    if (list.length > MAX_CROP_KEYS) problems.push({ path: `format.${field}`, message: `must have at most ${MAX_CROP_KEYS} entries` });
    let last = -Infinity;
    list.forEach((entry, index) => {
      const path = `format.${field}[${index}]`;
      if (!isObject(entry)) {
        problems.push({ path, message: "must be an object" });
        return;
      }
      const t = entry["t"];
      if (typeof t !== "number" || !Number.isFinite(t) || t < 0 || t > maxT) problems.push({ path: `${path}.t`, message: `must be a number between 0 and ${maxT}` });
      else {
        if (t <= last) problems.push({ path: `${path}.t`, message: "must be in increasing time order" });
        last = t;
      }
      for (const axis of ["x", "y"] as const) {
        const v = entry[axis];
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) problems.push({ path: `${path}.${axis}`, message: "must be a number between 0 and 1 (the frame's centre, in frame units)" });
      }
      const allowed = field === "keys" ? ["t", "x", "y", "move"] : ["t", "x", "y"];
      if (field === "keys" && !CROP_MOVES.includes(entry["move"] as CropMove)) problems.push({ path: `${path}.move`, message: `must be one of ${CROP_MOVES.map((m) => JSON.stringify(m)).join(", ")}` });
      for (const key of Object.keys(entry)) if (!allowed.includes(key)) problems.push({ path: `${path}.${key}`, message: `is not a crop ${field === "keys" ? "key" : "pin"} field` });
    });
  };
  checkList("pins");
  checkList("keys");
  for (const key of Object.keys(value)) if (!["ratio", "frame", "pins", "keys"].includes(key)) problems.push({ path: `format.${key}`, message: "is not a format field" });
  return problems;
};

/** The format a clip edit starts from when the person first picks a ratio. */
export const starterFormat = (ratio: FormatRatio): ClipFormat => ({ ratio, frame: "follow", pins: [], keys: [] });

/**
 * A 3D moment's crop frame at its first and last instant as windows of the
 * footage's picture (the clip edit's zoom there), for the 3D to be drawn at
 * the crop's ratio (shared/clip-scene3d-state.ts MomentInput.frame); null
 * when the edited video keeps the original frame.
 */
export const momentFrame = (
  edit: Pick<ClipEdit, "camera" | "format">,
  path: FollowPath | null,
  aspect: number,
  moment: { from: number; to: number },
): { in: CameraRect; out: CameraRect } | null => {
  const at = (t: number): CameraRect | null => {
    const crop = cropAt(edit, path, aspect, t);
    return crop === null ? null : relativeTo(crop, cameraAt(edit, t));
  };
  const first = at(moment.from);
  const last = at(moment.to);
  return first === null || last === null ? null : { in: first, out: last };
};
