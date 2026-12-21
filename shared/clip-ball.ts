/**
 * The ball a person corrects in the editor's Ball mode (ticket scl-7rb.15),
 * the geometry the 3D scene and the editor share:
 *
 * - a ball key is a spot on the pitch at a time; a person's key also keeps
 *   the picture point they clicked (`image`), so it can be solved again;
 * - an air stretch makes the ball fly an arc: its height is a parabola from
 *   the ground at `from` up to `peak` and back to the ground at `to`, the
 *   peak by default what a ball in the air that long reaches (g T^2 / 8),
 *   capped by half the distance it travels;
 * - inside an air stretch a clicked picture point is not the ball's spot on
 *   the ground: the ball is the point of the clicked pixel's camera ray at
 *   the arc's height at that instant, and its spot is the ground beneath
 *   it. When the ray runs nearly level (it would meet that height far
 *   away, or behind the camera) the ball is where the ray meets the arc's
 *   vertical plane (through its two ends) instead.
 *
 * Pure functions only: imported by the app and the server.
 */

import { pictureRay, pitchToWorld, poseFromHomography, worldToPitch, type CameraPose, type Vec3 } from "./clip-camera3d.js";
import { project, type Mat3, type Vec2 } from "./clip-pitch.js";

/** A ball key: the ball's spot on the pitch (metres) at source time t; `image`: the picture point a person clicked (normalised frame units). */
export type BallKey = { t: number; at: Vec2; image?: Vec2 };
/** The ball at a player's feet (track id `with`) from `from` to `to`: a carry, a dribble, a duel. */
export type BallWith = { from: number; to: number; with: number };
/** The ball in the air from `from` to `to`, `peak` metres high at the middle (left out: automatic). */
export type BallAir = { from: number; to: number; peak?: number };

export const GRAVITY = 9.81;
/** Highest peak a person may set, metres. */
export const MAX_PEAK = 40;
/** Lowest automatic peak, metres: a ball marked in the air is visibly off the ground. */
const MIN_AUTO_PEAK = 0.5;
/** How far in front of the player's middle a ball at their feet sits, metres. */
export const FEET_AHEAD = 0.4;

/** The automatic peak of a ball in the air `seconds` long that travels `distance` metres along the ground. */
export const autoPeak = (seconds: number, distance: number): number => {
  const ballistic = (GRAVITY * seconds * seconds) / 8;
  return Math.round(Math.max(MIN_AUTO_PEAK, Math.min(ballistic, Math.max(1, distance / 2), MAX_PEAK)) * 100) / 100;
};

/** The arc's height at t (0 outside the stretch), for a stretch whose peak is known. */
export const arcHeight = (stretch: { from: number; to: number; peak: number }, t: number): number => {
  const span = stretch.to - stretch.from;
  if (span <= 0 || t <= stretch.from || t >= stretch.to) return 0;
  const p = (t - stretch.from) / span;
  return 4 * stretch.peak * p * (1 - p);
};

/** The ray's point `height` metres up, or null when it runs (nearly) level or meets that height behind the camera or absurdly far off. */
const atHeight = (origin: Vec3, direction: Vec3, height: number): Vec3 | null => {
  if (Math.abs(direction[1]) < 1e-6) return null;
  const s = (height - origin[1]) / direction[1];
  if (!(s > 0)) return null;
  const point: Vec3 = [origin[0] + direction[0] * s, height, origin[2] + direction[2] * s];
  // Further than 400 m from the camera along the ground: the horizon, not the ball.
  return Math.hypot(point[0] - origin[0], point[2] - origin[2]) > 400 ? null : point;
};

/** Where the ray meets the vertical plane through two ground spots, or null (parallel, behind the camera, or below the ground). */
const onPlane = (origin: Vec3, direction: Vec3, a: Vec2, b: Vec2): Vec3 | null => {
  const wa = pitchToWorld(a);
  const wb = pitchToWorld(b);
  const along: [number, number] = [wb[0] - wa[0], wb[2] - wa[2]];
  if (Math.hypot(along[0], along[1]) < 0.5) return null;
  // The plane's normal on the ground: across the line from a to b.
  const normal: [number, number] = [-along[1], along[0]];
  const denominator = normal[0] * direction[0] + normal[1] * direction[2];
  if (Math.abs(denominator) < 1e-9) return null;
  const s = (normal[0] * (wa[0] - origin[0]) + normal[1] * (wa[2] - origin[2])) / denominator;
  if (!(s > 0)) return null;
  const point: Vec3 = [origin[0] + direction[0] * s, origin[1] + direction[1] * s, origin[2] + direction[2] * s];
  return point[1] < 0 ? null : point;
};

/**
 * The ball seen at picture point `image` through `pose`, `height` metres up
 * (the arc's height at that instant): its spot on the ground and the height
 * it is drawn at. Null when the ray never reaches that height in front of
 * the camera and `plane` (the arc's two ends on the ground) gives no point
 * either.
 */
export const solveAirBall = (pose: CameraPose, aspect: number, image: Vec2, height: number, plane?: [Vec2, Vec2]): { at: Vec2; height: number } | null => {
  const { origin, direction } = pictureRay(pose, aspect, image);
  const lifted = atHeight(origin, direction, height);
  if (lifted !== null) return { at: worldToPitch(lifted), height };
  const crossing = plane === undefined ? null : onPlane(origin, direction, plane[0], plane[1]);
  return crossing === null ? null : { at: worldToPitch(crossing), height: crossing[1] };
};

/** Whether two time ranges overlap (touching ends do not). */
export const rangesOverlap = (a: { from: number; to: number }, b: { from: number; to: number }): boolean => a.from < b.to - 1e-6 && b.from < a.to - 1e-6;

// ---------- the ball a 3D moment draws ----------

/** Seconds over which the tracked ball hands over to the keys (and a feet stretch to the ball around it), so it never jumps between the two. */
export const BALL_HANDOVER = 0.2;

/** A tracked ball sample as the model reads it: the picture point and the spot on the ground the tracking measured. */
export type TrackedBall = { image: Vec2; pitch: Vec2 | null };

export type BallModelInput = {
  keys: readonly BallKey[];
  with: readonly BallWith[];
  air: readonly BallAir[];
  /** The tracked ball by analysis frame index. */
  tracked: ReadonlyMap<number, TrackedBall>;
  /** Analysis frames per second (the tracked frames' index rate). */
  fps: number;
  /** The picture -> pitch mapping of the frame at a source time (shared/clip-ground.ts `groundMappingAt`), or null. */
  mappingAt: (t: number) => { toPitch: Mat3; toImage: Mat3 } | null;
  /** The picture's width / height. */
  aspect: number;
};

/** An air stretch with its peak decided (the person's, else automatic). */
export type Arc = { from: number; to: number; peak: number; auto: boolean };

/**
 * The ball of one 3D moment: where it is on the ground and how high, at any
 * source time. Keys with a clicked picture point are solved from it (on the
 * ground, or on the arc inside an air stretch), and so are tracked samples
 * inside an air stretch; `feet` (set once the players' paths are known)
 * answers where a player's feet are for the feet stretches.
 */
export class BallModel {
  readonly keys: BallKey[];
  readonly with: BallWith[];
  readonly arcs: Arc[];
  private readonly byFrame = new Map<number, Vec2>();
  private readonly fps: number;
  feet: ((track: number, t: number) => Vec2 | null) | null = null;

  constructor(input: BallModelInput) {
    this.fps = input.fps;
    this.with = [...input.with].sort((a, b) => a.from - b.from);
    for (const [f, sample] of input.tracked) if (sample.pitch !== null) this.byFrame.set(f, sample.pitch);
    const poseAt = (t: number): CameraPose | null => {
      const mapping = input.mappingAt(t);
      return mapping === null ? null : framePose(mapping.toImage, input.aspect);
    };
    const onGround = (t: number, image: Vec2): Vec2 | null => {
      const mapping = input.mappingAt(t);
      return mapping === null ? null : project(mapping.toPitch, image);
    };
    // 1. Keys on the ground solved from their picture points (inside an air stretch they keep their stored spot for now).
    const air = [...input.air].sort((a, b) => a.from - b.from);
    const inAir = (t: number) => air.find((stretch) => t > stretch.from + 1e-6 && t < stretch.to - 1e-6);
    this.keys = [...input.keys]
      .sort((a, b) => a.t - b.t)
      .map((key) => {
        if (key.image === undefined || inAir(key.t) !== undefined) return key;
        const at = onGround(key.t, key.image);
        return at === null ? key : { ...key, at };
      });
    // 2. The peaks, from each stretch's length in time and the ground the ball covers between its ends.
    this.arcs = air.map((stretch) => {
      if (stretch.peak !== undefined) return { from: stretch.from, to: stretch.to, peak: stretch.peak, auto: false };
      const a = this.baseAt(stretch.from);
      const b = this.baseAt(stretch.to);
      const distance = a === null || b === null ? 0 : Math.hypot(b[0] - a[0], b[1] - a[1]);
      return { from: stretch.from, to: stretch.to, peak: autoPeak(stretch.to - stretch.from, distance), auto: true };
    });
    // 3. Inside the arcs, keys and tracked samples sit on the arc where their picture point's camera ray reaches its height.
    for (const arc of this.arcs) {
      const plane = ((): [Vec2, Vec2] | undefined => {
        const a = this.baseAt(arc.from);
        const b = this.baseAt(arc.to);
        return a === null || b === null ? undefined : [a, b];
      })();
      const lift = (t: number, image: Vec2): Vec2 | null => {
        const pose = poseAt(t);
        return pose === null ? null : (solveAirBall(pose, input.aspect, image, arcHeight(arc, t), plane)?.at ?? null);
      };
      this.keys.forEach((key, index) => {
        if (key.image === undefined || key.t <= arc.from + 1e-6 || key.t >= arc.to - 1e-6) return;
        const at = lift(key.t, key.image);
        if (at !== null) this.keys[index] = { ...key, at };
      });
      for (const [f, sample] of input.tracked) {
        const t = f / this.fps;
        if (t <= arc.from + 1e-6 || t >= arc.to - 1e-6) continue;
        const at = lift(t, sample.image);
        if (at !== null) this.byFrame.set(f, at);
      }
    }
  }

  /** The tracked ball's spot at source time t (between analysis frames), or null where the tracker lost it. */
  trackedAt(t: number): Vec2 | null {
    const ft = t * this.fps;
    const f0 = Math.floor(ft);
    const a = this.byFrame.get(f0) ?? null;
    const b = this.byFrame.get(f0 + 1) ?? null;
    if (a !== null && b !== null) return lerp(a, b, ft - f0);
    return a ?? b ?? this.byFrame.get(f0 - 1) ?? this.byFrame.get(f0 + 2) ?? null;
  }

  /** The ball on the ground by the keys and the tracking alone (no feet stretches). */
  baseAt(t: number): Vec2 | null {
    const keys = this.keys;
    if (keys.length > 0 && t >= keys[0]!.t - 1e-6 && t <= keys[keys.length - 1]!.t + 1e-6) {
      // A hair before the first key (float steps) is the first key, never the fall-through below.
      if (t <= keys[0]!.t) return keys[0]!.at;
      for (let index = 0; index < keys.length - 1; index += 1) {
        const a = keys[index]!;
        const b = keys[index + 1]!;
        if (t >= a.t && t <= b.t) return lerp(a.at, b.at, b.t - a.t <= 0 ? 1 : (t - a.t) / (b.t - a.t));
      }
      return keys[keys.length - 1]!.at;
    }
    const tracked = this.trackedAt(t);
    if (keys.length === 0 || tracked === null) return tracked;
    // Just outside the keys the tracked ball eases into the nearest key, so it cannot jump where the keys take over.
    const first = keys[0]!;
    const last = keys[keys.length - 1]!;
    const near = t < first.t ? first : last;
    const share = 1 - Math.abs(t - near.t) / BALL_HANDOVER;
    if (share <= 0) return tracked;
    return lerp(tracked, near.at, share * share * (3 - 2 * share));
  }

  /** The feet stretch at t, if any. */
  withAt(t: number): BallWith | undefined {
    return this.with.find((range) => t >= range.from - 1e-6 && t <= range.to + 1e-6);
  }

  /** Where the ball is on the ground at t: at a player's feet inside a feet stretch (eased in and out over BALL_HANDOVER), else `baseAt`. */
  at(t: number): Vec2 | null {
    const feetOf = (range: BallWith, s: number) => this.feet?.(range.with, s) ?? null;
    const inside = this.withAt(t);
    if (inside !== undefined) return feetOf(inside, t) ?? this.baseAt(t);
    const base = this.baseAt(t);
    // Just outside a feet stretch the ball eases between the player's feet and where it is otherwise.
    for (const range of this.with) {
      const edge = t < range.from ? range.from : t > range.to ? range.to : null;
      if (edge === null) continue;
      const share = 1 - Math.abs(t - edge) / BALL_HANDOVER;
      if (share <= 0) continue;
      const feet = feetOf(range, edge);
      if (feet === null) continue;
      if (base === null) return feet;
      return lerp(base, feet, share * share * (3 - 2 * share));
    }
    return base;
  }

  /** The arc at t (strictly inside an air stretch), if any. */
  arcAt(t: number): Arc | undefined {
    return this.arcs.find((arc) => t > arc.from && t < arc.to);
  }

  /** How high the ball is at t, metres (0 on the ground). */
  height(t: number): number {
    const arc = this.arcAt(t);
    return arc === undefined ? 0 : arcHeight(arc, t);
  }
}

/** Poses fitted to a frame's homography, per homography object and picture aspect (a tracking frame's mapping is one object for its life). */
const POSES = new WeakMap<Mat3, Map<number, CameraPose | null>>();

/** The broadcast camera of a frame, fitted to its picture -> pitch homography (cached). */
export const framePose = (toImage: Mat3, aspect: number): CameraPose | null => {
  let byAspect = POSES.get(toImage);
  if (byAspect === undefined) {
    byAspect = new Map();
    POSES.set(toImage, byAspect);
  }
  if (!byAspect.has(aspect)) byAspect.set(aspect, poseFromHomography(toImage, aspect));
  return byAspect.get(aspect) ?? null;
};

const lerp = (a: Vec2, b: Vec2, p: number): Vec2 => [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p];
