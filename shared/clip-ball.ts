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
 * - an in-air key (`air`, ticket scl-7rb.17) is a click on a ball in flight,
 *   for example a lofted ball that shows over the stands: its picture point
 *   is not on the grass at all. Its flight runs between two ends on the
 *   ground (an air stretch around it, whose ends are the ground keys or the
 *   kicker's feet either side), and the ball is where the clicked pixel's
 *   camera ray meets the flight's vertical plane through those two ends:
 *   that gives both the spot beneath it and its height. A stretch holding
 *   in-air keys flies through them (a "keyed" flight); an in-air key with no
 *   stretch around it yet is pending and draws nothing.
 *
 * Pure functions only: imported by the app and the server.
 */

import { pictureRay, pitchToWorld, poseFromHomography, worldToPitch, type CameraPose, type Vec3 } from "./clip-camera3d.js";
import { project, type Mat3, type Vec2 } from "./clip-pitch.js";
import { MOMENT_LEAD } from "./clip-tracking.js";

/**
 * A ball key: the ball's spot on the pitch (metres) at source time t; `image`: the picture point a person clicked
 * (normalised frame units); `air`: the person clicked the ball in flight (see the file comment).
 */
export type BallKey = { t: number; at: Vec2; image?: Vec2; air?: true };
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
/** Seconds before a 3D moment the Ball mode still reaches: a long ball kicked just before the 3D bar can be keyed at the kick. */
export const BALL_LEAD = MOMENT_LEAD;
/** The highest a clicked ball may be, metres: a camera ray that would put it higher is not the ball. */
export const MAX_BALL_HEIGHT = 50;
/** How far beyond the pitch's lines a ball on the grass may lie, metres; a click whose ground spot is further out is a ball in the air. */
export const OFF_PITCH_MARGIN = 5;

/** Whether a ground spot lies off the pitch (or there is none: the clicked ray never reaches the grass in front of the camera). */
export const offPitch = (at: Vec2 | null): boolean =>
  at === null || !Number.isFinite(at[0]) || !Number.isFinite(at[1]) || at[0] < -OFF_PITCH_MARGIN || at[0] > 105 + OFF_PITCH_MARGIN || at[1] < -OFF_PITCH_MARGIN || at[1] > 68 + OFF_PITCH_MARGIN;

/** A spot clamped into the pitch's surround the scene format takes for a key's `at` (-20..125 by -20..88 m): a pending in-air key's placeholder. */
export const clampToSurround = (at: Vec2 | null): Vec2 => {
  if (at === null || !Number.isFinite(at[0]) || !Number.isFinite(at[1])) return [52.5, 34];
  return [Math.round(Math.min(125, Math.max(-20, at[0])) * 100) / 100, Math.round(Math.min(88, Math.max(-20, at[1])) * 100) / 100];
};

/** Why a clicked point cannot be the ball on a flight: behind the camera, higher than MAX_BALL_HEIGHT, or seen straight along the flight. */
export type FlightRefusal = { reason: "behind" | "too-high" | "along"; height?: number };

/**
 * The ball seen at picture point `image` through `pose` on a flight from
 * ground spot `a` to ground spot `b`: where the camera ray meets the
 * vertical plane through the two (its spot beneath and its height). A ray
 * that reaches the grass before the plane gives the spot it lands on, 0 m
 * up. Refused when the plane lies behind the camera, the ball would be
 * higher than MAX_BALL_HEIGHT, or the camera looks along the flight (the
 * plane gives no single point).
 */
export const solveOnFlight = (pose: CameraPose, aspect: number, image: Vec2, a: Vec2, b: Vec2): { at: Vec2; height: number } | FlightRefusal => {
  const { origin, direction } = pictureRay(pose, aspect, image);
  const wa = pitchToWorld(a);
  const wb = pitchToWorld(b);
  const along: [number, number] = [wb[0] - wa[0], wb[2] - wa[2]];
  const length = Math.hypot(along[0], along[1]);
  if (length < 0.5) return { reason: "along" };
  const normal: [number, number] = [-along[1] / length, along[0] / length];
  const horizontal = Math.hypot(direction[0], direction[2]);
  const denominator = normal[0] * direction[0] + normal[1] * direction[2];
  // Within about 3 degrees of the flight's own line the plane gives no single point.
  if (horizontal < 1e-9 || Math.abs(denominator) / horizontal < 0.05) return { reason: "along" };
  const s = (normal[0] * (wa[0] - origin[0]) + normal[1] * (wa[2] - origin[2])) / denominator;
  if (!(s > 0)) return { reason: "behind" };
  const point: Vec3 = [origin[0] + direction[0] * s, origin[1] + direction[1] * s, origin[2] + direction[2] * s];
  if (point[1] > MAX_BALL_HEIGHT) return { reason: "too-high", height: point[1] };
  if (point[1] < 0) {
    // The ray reaches the grass first: the ball is on the ground there.
    const ground = direction[1] < 0 ? -origin[1] / direction[1] : -1;
    if (!(ground > 0)) return { reason: "behind" };
    return { at: worldToPitch([origin[0] + direction[0] * ground, 0, origin[2] + direction[2] * ground]), height: 0 };
  }
  return { at: worldToPitch(point), height: point[1] };
};

export const isRefusal = (solved: { at: Vec2; height: number } | FlightRefusal): solved is FlightRefusal => "reason" in solved;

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

/** A point a keyed flight passes through: the ball's spot on the ground and its height at source time t. */
export type Knot = { t: number; at: Vec2; height: number };

/**
 * An air stretch with its peak decided (the person's, else automatic). A
 * keyed one (holding in-air keys) also has `knots`: its two ends on the
 * ground and every clicked key inside it solved on its vertical plane; its
 * `peak` is then the highest the ball gets on it.
 */
export type Arc = { from: number; to: number; peak: number; auto: boolean; knots?: Knot[] };

/** How a key of the model is placed: on the grass, in the air on a flight (its height), or pending (in the air, its flight not known yet). */
export type KeyState = { kind: "ground" } | { kind: "air"; height: number } | { kind: "pending" };

/** Feet stretches and flights whose edges are this close (seconds) meet: the flight starts or ends at the player's feet. */
const MEETS = 0.05;

type Flights = {
  keys: BallKey[];
  states: KeyState[];
  arcs: Arc[];
  /** The keyed arcs (those with knots), for the drawing. */
  keyed: Arc[];
  /** Why an in-air key (by index) could not be placed on its flight, or null. */
  refusals: (FlightRefusal | null)[];
};

/**
 * The ball of one 3D moment: where it is on the ground and how high, at any
 * source time. Keys with a clicked picture point are solved from it (on the
 * ground, or on the arc inside an air stretch), and so are tracked samples
 * inside an air stretch; `feet` (set once the players' paths are known)
 * answers where a player's feet are for the feet stretches and the flights
 * that start or end at them.
 */
export class BallModel {
  readonly with: BallWith[];
  /** The keys on the ground (without `air`), solved: they alone place the ball outside the keyed flights. */
  private readonly ground: BallKey[];
  /** Every key as given (sorted), the in-air ones still unsolved. */
  private readonly given: BallKey[];
  /** The air stretches with their peaks decided the way they were before in-air keys (scl-7rb.15). */
  private readonly plain: Arc[];
  private readonly byFrame = new Map<number, Vec2>();
  private readonly fps: number;
  private readonly input: BallModelInput;
  private feetOf: ((track: number, t: number) => Vec2 | null) | null = null;
  private solved: Flights | null = null;

  constructor(input: BallModelInput) {
    this.input = input;
    this.fps = input.fps;
    this.with = [...input.with].sort((a, b) => a.from - b.from);
    for (const [f, sample] of input.tracked) if (sample.pitch !== null) this.byFrame.set(f, sample.pitch);
    const poseAt = (t: number): CameraPose | null => this.poseAt(t);
    const onGround = (t: number, image: Vec2): Vec2 | null => {
      const mapping = input.mappingAt(t);
      return mapping === null ? null : project(mapping.toPitch, image);
    };
    this.given = [...input.keys].sort((a, b) => a.t - b.t);
    // 1. Keys on the ground solved from their picture points (inside an air stretch they keep their stored spot for now).
    const air = [...input.air].sort((a, b) => a.from - b.from);
    const inAir = (t: number) => air.find((stretch) => t > stretch.from + 1e-6 && t < stretch.to - 1e-6);
    this.ground = this.given
      .filter((key) => key.air !== true)
      .map((key) => {
        if (key.image === undefined || inAir(key.t) !== undefined) return key;
        const at = onGround(key.t, key.image);
        return at === null ? key : { ...key, at };
      });
    // 2. The peaks, from each stretch's length in time and the ground the ball covers between its ends.
    this.plain = air.map((stretch) => {
      if (stretch.peak !== undefined) return { from: stretch.from, to: stretch.to, peak: stretch.peak, auto: false };
      const a = this.groundAt(stretch.from);
      const b = this.groundAt(stretch.to);
      const distance = a === null || b === null ? 0 : Math.hypot(b[0] - a[0], b[1] - a[1]);
      return { from: stretch.from, to: stretch.to, peak: autoPeak(stretch.to - stretch.from, distance), auto: true };
    });
    // 3. Inside the arcs, keys and tracked samples sit on the arc where their picture point's camera ray reaches its height.
    for (const arc of this.plain) {
      const plane = ((): [Vec2, Vec2] | undefined => {
        const a = this.groundAt(arc.from);
        const b = this.groundAt(arc.to);
        return a === null || b === null ? undefined : [a, b];
      })();
      const lift = (t: number, image: Vec2): Vec2 | null => {
        const pose = poseAt(t);
        return pose === null ? null : (solveAirBall(pose, input.aspect, image, arcHeight(arc, t), plane)?.at ?? null);
      };
      this.ground.forEach((key, index) => {
        if (key.image === undefined || key.t <= arc.from + 1e-6 || key.t >= arc.to - 1e-6) return;
        const at = lift(key.t, key.image);
        if (at !== null) this.ground[index] = { ...key, at };
      });
      for (const [f, sample] of input.tracked) {
        const t = f / this.fps;
        if (t <= arc.from + 1e-6 || t >= arc.to - 1e-6) continue;
        const at = lift(t, sample.image);
        if (at !== null) this.byFrame.set(f, at);
      }
    }
  }

  /** Where a player's feet are (track, source time); setting it re-solves the flights that start or end at someone's feet. */
  get feet(): ((track: number, t: number) => Vec2 | null) | null {
    return this.feetOf;
  }

  set feet(value: ((track: number, t: number) => Vec2 | null) | null) {
    this.feetOf = value;
    this.solved = null;
  }

  /** The broadcast camera of the frame at source time t, or null. */
  private poseAt(t: number): CameraPose | null {
    const mapping = this.input.mappingAt(t);
    return mapping === null ? null : framePose(mapping.toImage, this.input.aspect);
  }

  /** Every key in time order with its spot solved (in-air keys on their flight; a pending one keeps its stored spot). */
  get keys(): BallKey[] {
    return this.flights().keys;
  }

  /** The air stretches with their peaks decided; keyed ones carry their knots. */
  get arcs(): Arc[] {
    return this.flights().arcs;
  }

  /** How each key (by its index in `keys`) is placed. */
  keyState(index: number): KeyState {
    return this.flights().states[index] ?? { kind: "ground" };
  }

  /**
   * Where a flight's end lies on the ground: at a player's feet when a feet
   * stretch meets it there (a kick, a first touch), else the ball on the
   * ground by the ground keys and the tracking.
   */
  private endAt(t: number, edge: "from" | "to"): Vec2 | null {
    const feet = this.feetOf;
    if (feet !== null) {
      const meeting = this.with.find((range) => Math.abs((edge === "from" ? range.to : range.from) - t) <= MEETS);
      const spot = meeting === undefined ? null : feet(meeting.with, edge === "from" ? meeting.to : meeting.from);
      if (spot !== null) return spot;
    }
    return this.groundAt(t);
  }

  /** The keyed flights solved (lazily: the ends may wait for the players' feet). */
  private flights(): Flights {
    if (this.solved !== null) return this.solved;
    const keys = this.given.map((key) => (key.air === true ? key : (this.ground.find((other) => other.t === key.t) ?? key)));
    const states: KeyState[] = keys.map(() => ({ kind: "ground" }) as KeyState);
    const refusals: (FlightRefusal | null)[] = keys.map(() => null);
    const arcs: Arc[] = [];
    const keyed: Arc[] = [];
    const inside = (arc: { from: number; to: number }, t: number) => t > arc.from + 1e-6 && t < arc.to - 1e-6;
    for (const arc of this.plain) {
      const held = keys.flatMap((key, index) => (inside(arc, key.t) ? [index] : []));
      if (!held.some((index) => keys[index]!.air === true)) {
        // Without in-air keys a stretch flies its parabola, its clicked keys lifted onto it (step 3).
        for (const index of held) if (keys[index]!.image !== undefined) states[index] = { kind: "air", height: arcHeight(arc, keys[index]!.t) };
        arcs.push(arc);
        continue;
      }
      const a = this.endAt(arc.from, "from");
      const b = this.endAt(arc.to, "to");
      const knots: Knot[] = [];
      if (a !== null && b !== null) {
        for (const index of held) {
          const key = keys[index]!;
          const pose = key.image === undefined ? null : this.poseAt(key.t);
          if (pose === null || key.image === undefined) continue;
          const solved = solveOnFlight(pose, this.input.aspect, key.image, a, b);
          if (isRefusal(solved)) {
            refusals[index] = solved;
            continue;
          }
          keys[index] = { ...key, at: solved.at };
          states[index] = { kind: "air", height: solved.height };
          knots.push({ t: key.t, at: solved.at, height: solved.height });
        }
      }
      if (a === null || b === null || knots.length === 0) {
        // Its ends or its keys cannot be placed: the stretch flies its plain parabola, and its in-air keys wait.
        for (const index of held) if (keys[index]!.air === true) states[index] = { kind: "pending" };
        arcs.push(arc);
        continue;
      }
      for (const index of held) if (keys[index]!.air === true && states[index]!.kind === "ground") states[index] = { kind: "pending" };
      knots.unshift({ t: arc.from, at: a, height: 0 });
      knots.push({ t: arc.to, at: b, height: 0 });
      const solvedArc: Arc = { from: arc.from, to: arc.to, peak: 0, auto: arc.auto, knots };
      let peak = 0;
      for (let step = 0; step <= 40; step += 1) peak = Math.max(peak, flightHeight(solvedArc, arc.from + ((arc.to - arc.from) * step) / 40));
      solvedArc.peak = Math.round(peak * 100) / 100;
      arcs.push(solvedArc);
      keyed.push(solvedArc);
    }
    // In-air keys outside every stretch: their flight is not known yet.
    keys.forEach((key, index) => {
      if (key.air === true && !this.plain.some((arc) => inside(arc, key.t))) states[index] = { kind: "pending" };
    });
    this.solved = { keys, states, arcs, keyed, refusals };
    return this.solved;
  }

  /** Why the key at `index` could not be placed on its flight (behind the camera, too high, seen along the flight), or null. */
  refusal(index: number): FlightRefusal | null {
    return this.flights().refusals[index] ?? null;
  }

  /** The keyed flight at t (strictly inside it), if any. */
  private keyedAt(t: number): Arc | undefined {
    return this.flights().keyed.find((arc) => t > arc.from && t < arc.to);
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

  /** The ball on the ground by the ground keys and the tracking alone (no flights, no feet stretches). */
  private groundAt(t: number): Vec2 | null {
    const keys = this.ground;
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

  /** The ball's spot on the ground by the keys and the tracking (no feet stretches): on a keyed flight, through its knots. */
  baseAt(t: number): Vec2 | null {
    const flight = this.keyedAt(t);
    return flight === undefined ? this.groundAt(t) : flightSpot(flight, t);
  }

  /** The feet stretch at t, if any. */
  withAt(t: number): BallWith | undefined {
    return this.with.find((range) => t >= range.from - 1e-6 && t <= range.to + 1e-6);
  }

  /** Where the ball is on the ground at t: at a player's feet inside a feet stretch (eased in and out over BALL_HANDOVER), else `baseAt`. */
  at(t: number): Vec2 | null {
    const feetOf = (range: BallWith, s: number) => this.feetOf?.(range.with, s) ?? null;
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
    return arc === undefined ? 0 : arc.knots !== undefined ? flightHeight(arc, t) : arcHeight(arc, t);
  }
}

/**
 * A keyed flight's height at t: the gravity parabola of the stretch
 * (4 p (1 - p), zero at both ends) scaled by a peak that runs piecewise
 * linearly through the peaks each knot implies, so the ball passes exactly
 * through every clicked key at its solved height and keeps a ball's shape
 * between them.
 */
const flightHeight = (arc: Arc, t: number): number => {
  const knots = arc.knots;
  if (knots === undefined) return arcHeight(arc, t);
  const span = arc.to - arc.from;
  if (span <= 0 || t <= arc.from || t >= arc.to) return 0;
  const shape = (s: number) => {
    const p = (s - arc.from) / span;
    return 4 * p * (1 - p);
  };
  // Each inner knot's implied peak (knots hard against an end say little about it and are left out).
  const peaks = knots.flatMap((knot) => {
    const base = shape(knot.t);
    return knot.t > arc.from && knot.t < arc.to && base > 0.02 ? [{ t: knot.t, peak: knot.height / base }] : [];
  });
  if (peaks.length === 0) return 0;
  const peakAt = (): number => {
    if (t <= peaks[0]!.t) return peaks[0]!.peak;
    for (let index = 0; index < peaks.length - 1; index += 1) {
      const a = peaks[index]!;
      const b = peaks[index + 1]!;
      if (t <= b.t) return a.peak + (b.peak - a.peak) * ((t - a.t) / (b.t - a.t));
    }
    return peaks[peaks.length - 1]!.peak;
  };
  return Math.max(0, shape(t) * peakAt());
};

/** A keyed flight's spot on the ground at t: gliding from knot to knot. */
const flightSpot = (arc: Arc, t: number): Vec2 => {
  const knots = arc.knots!;
  for (let index = 0; index < knots.length - 1; index += 1) {
    const a = knots[index]!;
    const b = knots[index + 1]!;
    if (t <= b.t) return lerp(a.at, b.at, b.t - a.t <= 0 ? 1 : Math.max(0, (t - a.t) / (b.t - a.t)));
  }
  return knots[knots.length - 1]!.at;
};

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
