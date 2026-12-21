/**
 * The ball a person corrects in the editor's Ball mode (ticket scl-7rb.15),
 * the geometry the 3D scene and the editor share:
 *
 * - a ball key is a spot on the pitch at a time; a person's key also keeps
 *   the picture point they clicked (`image`), so it can be solved again;
 * - an air stretch without clicks inside it makes the ball fly an arc: its
 *   height is a parabola from the ground at `from` up to `peak` and back to
 *   the ground at `to`, the peak by default what a ball in the air that long
 *   reaches (g T^2 / 8), capped by half the distance it travels;
 * - an air stretch with clicked keys inside it (ticket scl-7rb.19) is a ball
 *   flight worked out from physics: the ball leaves the kick spot (the
 *   person's ground key at the kick, else the kicker's feet named by a pass
 *   or shot event, else the stretch's start on the ground) and flies under
 *   gravity, its launch velocity solved by least squares so the flight
 *   passes as close as it can to every clicked point's camera ray (each
 *   click is two constraints, two clicks are enough, more average out; with
 *   three or more the moment it leaves the foot is solved too, and with four
 *   or more an air drag, 0 to 0.6 per second, when it fits the clicks
 *   better). A flight never comes down before its last click, and when the
 *   person keyed where the ball comes down (a ground key or a player taking
 *   it at the stretch's end) that spot fixes the distance the rays leave
 *   loose, unless the clicks clearly disagree. When no flight meets the
 *   clicks closely (the broadcast camera's own error can be that large), it
 *   is solved from the clicks together with its aim (below) and marked so.
 *   Direction, height and landing come out of the data, so a single wrong
 *   click can no longer swing the whole flight: it shows as a click the
 *   flight misses (its residual, in picture pixels). The drawing then bends
 *   a little off the physical flight, linearly between the clicks and zero
 *   at its launch and its end, to meet each click in the picture. The flight
 *   ends where it meets the ground, at a touch (a key marked as a header or
 *   volley, or an event with `by` mid-flight or just after it comes down,
 *   which starts a new flight from that point), at a player who takes it (a
 *   feet stretch), or at a ground key the flight is near the ground at; a
 *   ground key it passes high over is flagged as really mid-air. With fewer
 *   than two clicks the flight is aimed at the touch's player, else the
 *   stretch's end: the person's ground key or feet stretch there, else the
 *   receiver of the pass that starts it, else the ground ball.
 * - a touch key (ticket scl-7rb.22) can name who touched the ball (`by`);
 *   one click gives the ray to the ball, never how far along it the ball is,
 *   so a touch is placed on the player who made it: the ball's spot on the
 *   ground is the player's spot as the 3D draws them, its height where the
 *   click's camera ray passes above that spot (0 to 3 m). Without a name the
 *   player the ray passes closest over at a header's or a volley's height is
 *   suggested and used (within 1.5 m), else the touch is flagged. The flight
 *   before the touch ends exactly there and the next one starts there, like
 *   a flight starts at the kick spot.
 * - an in-air key (`air`, ticket scl-7rb.17) is a click on a ball in flight,
 *   for example a lofted ball that shows over the stands: its picture point
 *   is not on the grass at all. The editor writes an air stretch around it
 *   between the ground ends either side; an in-air key with no stretch
 *   around it yet is pending and draws nothing.
 *
 * Pure functions only: imported by the app and the server.
 */

import { pictureRay, pitchToWorld, poseFromHomography, projectPoint, worldToPitch, type CameraPose, type Vec3 } from "./clip-camera3d.js";
import { project, type Mat3, type Vec2 } from "./clip-pitch.js";
import { MOMENT_LEAD } from "./clip-tracking.js";

/**
 * A ball key: the ball's spot on the pitch (metres) at source time t; `image`: the picture point a person clicked
 * (normalised frame units); `air`: the person clicked the ball in flight (see the file comment); `touch`: a player
 * touched the ball in flight there (a header, a volley), so a new flight starts from that point; `by`: on a touch, the
 * track id of the player who touched it (the ball is placed on them).
 */
export type BallKey = { t: number; at: Vec2; image?: Vec2; air?: true; touch?: true; by?: number };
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
/** The highest a touch puts the ball, metres (a header's top): the click's ray above the player is clamped to 0..TOUCH_TOP. */
export const TOUCH_TOP = 3;
/** The heights (metres) a suggested toucher's touch may be at: from a low volley to a header. */
export const TOUCH_LOW = 0.3;
export const TOUCH_HIGH = 2.8;
/** How far along the ground (metres) a touch's ray may pass from a player for them to be suggested; a touch with nobody that close is flagged. */
export const TOUCH_NEAR = 1.5;
/** How far along the ground (metres) a named toucher may be from the click's ray before the editor says the click disagrees. */
export const TOUCH_DISAGREE = 0.75;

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

/** Why a clicked point cannot be the ball on its flight: the flight lies behind the camera there, or the ball would be higher than MAX_BALL_HEIGHT. */
export type FlightRefusal = { reason: "behind" | "too-high"; height?: number };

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

/** A scene event as the ball reads it: who touched the ball when (and a pass's receiver). */
export type BallEvent = { t: number; kind: string; by: number | null; to?: number };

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
  /** The scene's events: a touch mid-flight starts a new flight, a pass's receiver is where a flight with too few clicks is aimed. */
  events?: readonly BallEvent[];
};

/** Event kinds that are a player touching the ball (a run or a mistake is not; a goal is the ball crossing the line). */
export const TOUCH_KINDS: ReadonlySet<string> = new Set(["pass", "shot", "carry", "dribble", "tackle", "interception"]);
/** A ground key the flight is lower than this (metres) at ends the flight there; one it passes higher over is flagged as really mid-air. */
export const GROUND_FIT = 1;
/** A click the solved flight misses by more than this (picture heights: 20 px of a 1080-line picture) does not fit it. */
export const MISFIT = 20 / 1080;
/** Picture heights beyond which a click weighs less in the fit (a robust fit: one wrong click cannot swing the flight). */
const ROBUST = 8 / 1080;
/** The fastest a kicked ball flies, m/s: a solution faster than this is not a ball. */
const MAX_SPEED = 35;
/** How far beyond the pitch's lines a solved flight may come down, metres; further, it is not the flight the clicks show (a camera that cannot place them). */
const LANDING_MARGIN = 15;
/** Seconds either side of a flight's start a pass or shot event names its kicker. */
const KICK_EVENT = 0.4;
/** Seconds after a flight starts before a touch can end it (the kick's own event is not a touch). */
const TOUCH_GAP = 0.15;
/** Where a flight is aimed at a touch key with no player named: on the key's ray at this height (between a volley's and a header's), metres. */
const TOUCH_AIM_HEIGHT = 1.5;
/** How far the solved kick may move from the stretch's start (seconds): before it, after it, and how close it may come to the first click. */
const KICK_EARLY = 0.06;
const KICK_LATE = 0.24;
const KICK_CLEAR = 0.06;
/** The longest a single flight runs, seconds. */
const MAX_FLIGHT = 8;
/** Air drag is fitted (0 to 0.6 per second) only from this many clicks on: with fewer, a vacuum flight. */
const DRAG_CLICKS = 4;
const DRAGS = Array.from({ length: 13 }, (_, i) => i * 0.05);
/** Feet stretches and flights whose edges are this close (seconds) meet: the flight starts or ends at the player's feet. */
const MEETS = 0.05;

/** One piece of a ball flight under gravity alone: launched from `p0` (world metres) at `t0` with velocity `v` (world m/s), flying until `end`. */
export type Segment = {
  t0: number;
  p0: Vec3;
  v: Vec3;
  end: number;
  landsAt: number;
  /** Air drag, per second (0 for a vacuum flight). */
  drag: number;
  /**
   * How the drawing bends off the physical flight to meet each click in the picture (the broadcast camera's own error
   * the physics cannot follow): offsets at times, zero at the launch and the end, linear between.
   */
  bends: { t: number; d: Vec3 }[];
};

/** A solved ball flight (an air stretch with clicks inside it). */
export type Flight = {
  /** Its pieces in time order: a touch mid-flight (a header, a volley) starts the next. */
  segments: Segment[];
  /** When the ball leaves the foot (the first piece's launch). */
  kick: number;
  /** When the flight ends, and why: it meets the ground, a player touches it in the air, it reaches a ground key low, a player takes it at their feet, or it runs out of time. */
  end: number;
  endsBy: "landing" | "touch" | "ground-key" | "player" | "limit";
  /** Its spot on the ground at the end (null when a player takes or touches it there). */
  landing: Vec2 | null;
  /** The clicks inside the stretch (keys with a picture point). */
  clicks: number;
  /**
   * "clicks": solved from two or more clicks; "aimed": fewer, aimed at its end (`aim`); "disagree": the clicks do not
   * agree with any ball's flight through this footage's camera (the best one misses them or comes down far off the
   * pitch), so it is solved from them and its aim together.
   */
  fit: "clicks" | "aimed" | "disagree";
  /** What a flight was aimed at: the person's ground key or feet stretch at its end, the player of the touch or the receiver of the pass, or the ground ball there. */
  aim: { by: "end" | "receiver" | "ground" | "touch"; track?: number } | null;
  /** Who kicked it, when a pass or shot event named the kicker (their feet are the kick spot). */
  kicker: number | null;
};

/** An air stretch with its peak decided (the person's, else automatic); one with clicks inside is a solved `flight`, its `peak` the highest the ball gets on it. */
export type Arc = { from: number; to: number; peak: number; auto: boolean; flight?: Flight };

/** Who touched the ball at a touch key, and how that places it (see the file comment). */
export type Toucher = {
  track: number;
  /** "named": the person picked them; "suggested": the player the click's ray passes closest over at a header's or volley's height. */
  how: "named" | "suggested";
  /** How far along the ground (metres) the click's camera ray passes from the player's spot. */
  off: number;
  /** The ball's height on them, metres. */
  height: number;
  /** The ray's height over the player lay outside 0..TOUCH_TOP and was clamped. */
  clamped: boolean;
};

/**
 * How a key of the model is placed. A clicked key on a flight has its `residual` (picture heights from the click to
 * the solved flight) and `misfit` when that is over MISFIT; `touch` when it starts a new flight, with its `toucher`
 * when it is placed on a player, or `alone` (how far along the ground the click's ray passes from the nearest player
 * it is at a volley's to a header's height over, metres; null when it is at that height over nobody) when no player is
 * near it; `unseen` when the named player is not tracked then. A
 * ground key a flight passes high over has `midAir`: the flight's height there.
 */
export type KeyState =
  | { kind: "ground"; midAir?: number; residual?: number }
  | { kind: "air"; height: number; residual?: number; misfit?: boolean; touch?: boolean; toucher?: Toucher; alone?: number | null; unseen?: true }
  | { kind: "pending" };

/**
 * How far a launch carries along its velocity after tau seconds, and how far gravity has pulled it down, with air
 * drag `drag` (per second, proportional to speed; 0 is a vacuum): position = p0 + v * carry - up * drop.
 */
const carry = (drag: number, tau: number): number => (drag > 1e-9 ? (1 - Math.exp(-drag * tau)) / drag : tau);
const drop = (drag: number, tau: number): number => (drag > 1e-9 ? (GRAVITY * (tau - carry(drag, tau))) / drag : (GRAVITY * tau * tau) / 2);

/** Where a ball launched at t0 from p0 with velocity v is at t. */
const launchAt = (t0: number, p0: Vec3, v: Vec3, t: number, drag = 0): Vec3 => {
  const tau = t - t0;
  const along = carry(drag, tau);
  return [p0[0] + v[0] * along, p0[1] + v[1] * along - drop(drag, tau), p0[2] + v[2] * along];
};

/** Where a segment is at t (clamped to its launch and its end). */
export const segmentAt = (segment: Segment, t: number): Vec3 => launchAt(segment.t0, segment.p0, segment.v, Math.max(segment.t0, Math.min(t, segment.end)), segment.drag);

/** How long after its launch a ball is highest (0 when it starts going down). */
const topAfter = (v: Vec3, drag: number): number => (v[1] <= 0 ? 0 : drag > 1e-9 ? Math.log(1 + (drag * v[1]) / GRAVITY) / drag : v[1] / GRAVITY);

/** When a ball launched at t0 from p0 with velocity v meets the ground. */
const landingTime = (t0: number, p0: Vec3, v: Vec3, drag = 0): number => {
  if (drag <= 1e-9) return t0 + (v[1] + Math.sqrt(v[1] * v[1] + 2 * GRAVITY * Math.max(0, p0[1]))) / GRAVITY;
  const height = (tau: number) => p0[1] + v[1] * carry(drag, tau) - drop(drag, tau);
  let low = topAfter(v, drag);
  let high = Math.max(low, 0.05) * 2;
  while (height(high) > 0 && high < 120) high *= 2;
  for (let step = 0; step < 50; step += 1) {
    const middle = (low + high) / 2;
    if (height(middle) > 0) low = middle;
    else high = middle;
  }
  return t0 + high;
};

/** The highest a segment gets, metres. */
const segmentPeak = (segment: Segment): number => {
  const top = Math.min(segment.end, segment.t0 + topAfter(segment.v, segment.drag));
  return Math.max(segment.p0[1], segmentAt(segment, top)[1], segmentAt(segment, segment.end)[1]);
};

/** Where a flight is at t: at the kick spot before the kick, on its segment after. */
export const flightAt = (flight: Flight, t: number): Vec3 => {
  const segment = segmentOf(flight, t);
  const point = segmentAt(segment, t);
  const bend = bendAt(segment, t);
  return [point[0] + bend[0], Math.max(0, point[1] + bend[1]), point[2] + bend[2]];
};

/** Where the physical flight is at t, without the bends toward the clicks. */
export const physicsAt = (flight: Flight, t: number): Vec3 => {
  const point = segmentAt(segmentOf(flight, t), t);
  return [point[0], Math.max(0, point[1]), point[2]];
};

const segmentOf = (flight: Flight, t: number): Segment => {
  let segment = flight.segments[0]!;
  for (const candidate of flight.segments) if (candidate.t0 <= t + 1e-9) segment = candidate;
  return segment;
};

const bendAt = (segment: Segment, t: number): Vec3 => {
  const bends = segment.bends;
  if (bends.length === 0 || t <= bends[0]!.t || t >= bends[bends.length - 1]!.t) return [0, 0, 0];
  let index = 1;
  while (bends[index]!.t < t) index += 1;
  const a = bends[index - 1]!;
  const b = bends[index]!;
  const f = (t - a.t) / Math.max(1e-9, b.t - a.t);
  return [a.d[0] + (b.d[0] - a.d[0]) * f, a.d[1] + (b.d[1] - a.d[1]) * f, a.d[2] + (b.d[2] - a.d[2]) * f];
};

/** A clicked point's camera ray, its direction a unit vector, with the pose and the point it came from. */
type Ray = { t: number; origin: Vec3; direction: Vec3; pose: CameraPose; image: Vec2 };
/** A point the flight is aimed to be at, at time t (world metres). */
type Aim = { t: number; at: Vec3 };

const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit3 = (a: Vec3): Vec3 => {
  const length = Math.hypot(a[0], a[1], a[2]);
  return length > 1e-12 ? [a[0] / length, a[1] / length, a[2] / length] : [0, 0, -1];
};

/** Two unit vectors across a unit direction (and across each other). */
const across = (d: Vec3): [Vec3, Vec3] => {
  const helper: Vec3 = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const along = dot3(helper, d);
  const e1 = unit3([helper[0] - d[0] * along, helper[1] - d[1] * along, helper[2] - d[2] * along]);
  return [e1, [d[1] * e1[2] - d[2] * e1[1], d[2] * e1[0] - d[0] * e1[2], d[0] * e1[1] - d[1] * e1[0]]];
};

/** The picture distance (picture heights) from a click to where its frame's camera sees a point. */
const residualOf = (ray: Ray, point: Vec3, aspect: number): number => {
  const seen = projectPoint(ray.pose, aspect, point);
  return seen === null ? 1 : Math.hypot((seen[0] - ray.image[0]) * aspect, seen[1] - ray.image[1]);
};

/** The robust cost of a residual (Huber): quadratic near the click, linear far from it. */
const robustCost = (r: number): number => (r <= ROBUST ? (r * r) / 2 : ROBUST * (r - ROBUST / 2));

const det3 = (m: number[][]): number =>
  m[0]![0]! * (m[1]![1]! * m[2]![2]! - m[1]![2]! * m[2]![1]!) - m[0]![1]! * (m[1]![0]! * m[2]![2]! - m[1]![2]! * m[2]![0]!) + m[0]![2]! * (m[1]![0]! * m[2]![1]! - m[1]![1]! * m[2]![0]!);

const solve3 = (m: number[][], b: number[]): Vec3 | null => {
  const d = det3(m);
  const scale = Math.max(1e-300, Math.abs(m[0]![0]! * m[1]![1]! * m[2]![2]!));
  if (!Number.isFinite(d) || Math.abs(d) < scale * 1e-12) return null;
  const column = (c: number) => det3(m.map((row, r) => row.map((value, k) => (k === c ? b[r]! : value)))) / d;
  return [column(0), column(1), column(2)];
};


/**
 * The launch velocity of a ball leaving p0 at t0 under gravity that passes as close as it can to every ray (and to
 * the aim, when given): the distance across each ray is linear in the velocity, so each round is a 3x3 least-squares
 * solve, weighted by the inverse of the ball's distance from the camera (so the fit weighs picture error, not metres)
 * and re-weighted robustly by each click's picture residual. Null when the rays and aim cannot fix it.
 */
const fitLaunch = (t0: number, p0: Vec3, rays: readonly Ray[], aim: Aim | null, aspect: number, aimShare = 0, drag = 0): { v: Vec3; cost: number } | null => {
  if (rays.length * 2 + (aim === null ? 0 : 3) < 3) return null;
  let weights = rays.map((ray) => 1 / Math.max(1, Math.hypot(...sub3(p0, ray.origin))));
  // The aim weighs like one click at the first click's distance, or (aimShare) like that many clicks together.
  const aimWeight = aim === null ? 0 : Math.sqrt(Math.max(1, aimShare)) / Math.max(1, rays.length > 0 ? Math.hypot(...sub3(p0, rays[0]!.origin)) : 1);
  let v: Vec3 | null = null;
  for (let round = 0; round < 8; round += 1) {
    const m = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    const b = [0, 0, 0];
    const row = (a: Vec3, rhs: number, weight: number) => {
      const w2 = weight * weight;
      for (let p = 0; p < 3; p += 1) {
        b[p]! += w2 * a[p]! * rhs;
        for (let q = 0; q < 3; q += 1) m[p]![q]! += w2 * a[p]! * a[q]!;
      }
    };
    rays.forEach((ray, index) => {
      const tau = ray.t - t0;
      const along = carry(drag, tau);
      const base: Vec3 = [p0[0] - ray.origin[0], p0[1] - drop(drag, tau) - ray.origin[1], p0[2] - ray.origin[2]];
      for (const e of across(ray.direction)) row([e[0] * along, e[1] * along, e[2] * along], -dot3(e, base), weights[index]!);
    });
    if (aim !== null) {
      const tau = aim.t - t0;
      const gravity: Vec3 = [0, drop(drag, tau), 0];
      for (let axis = 0; axis < 3; axis += 1) {
        const a: Vec3 = [0, 0, 0];
        a[axis] = carry(drag, tau);
        row(a, aim.at[axis]! - p0[axis]! + gravity[axis]!, aimWeight);
      }
    }
    const next = solve3(m, b);
    if (next === null || !next.every(Number.isFinite)) return null;
    v = next;
    const solved = v;
    weights = rays.map((ray) => {
      const point = launchAt(t0, p0, solved, ray.t, drag);
      const depth = Math.max(1, dot3(sub3(point, ray.origin), ray.direction));
      const r = residualOf(ray, point, aspect);
      return (1 / depth) * (r <= ROBUST ? 1 : Math.sqrt(ROBUST / r));
    });
  }
  if (v === null) return null;
  const solved = v;
  return { v: solved, cost: rays.reduce((sum, ray) => sum + robustCost(residualOf(ray, launchAt(t0, p0, solved, ray.t, drag), aspect)), 0) };
};

/** Whether a launch is a ball's: not faster than any kick, not higher than any ball flies, in the air for a moment at least, and coming down near the pitch. */
const plausibleLaunch = (t0: number, p0: Vec3, v: Vec3, drag = 0): boolean => {
  if (!v.every(Number.isFinite) || Math.hypot(v[0], v[1], v[2]) > MAX_SPEED) return false;
  const peak = launchAt(t0, p0, v, t0 + topAfter(v, drag), drag)[1];
  const lands = landingTime(t0, p0, v, drag);
  if (!(peak <= MAX_BALL_HEIGHT && lands > t0 + 0.05)) return false;
  const [x, y] = worldToPitch(launchAt(t0, p0, v, lands, drag));
  return x >= -LANDING_MARGIN && x <= 105 + LANDING_MARGIN && y >= -LANDING_MARGIN && y <= 68 + LANDING_MARGIN;
};

/** The median picture residual of a launch over its rays. */
const medianResidual = (t0: number, p0: Vec3, v: Vec3, rays: readonly Ray[], aspect: number, drag = 0): number => {
  const residuals = rays.map((ray) => residualOf(ray, launchAt(t0, p0, v, ray.t, drag), aspect)).sort((a, b) => a - b);
  return residuals[Math.floor(residuals.length / 2)] ?? 0;
};

/**
 * The moment the ball leaves the foot and its launch, solved from three or more clicks: the kick time is scanned
 * around the stretch's start (a frame or two before it, up to KICK_LATE after it, never at the first click) for the
 * launch whose flight fits the clicks best.
 */
const scanKick = (from: number, p0: Vec3, rays: readonly Ray[], aspect: number, aim: Aim | null = null, aimShare = 0, drags: readonly number[] = [0], minLanding = -Infinity, late = KICK_LATE): { t0: number; v: Vec3; drag: number } | null => {
  const latest = Math.min(from + late, rays[0]!.t - KICK_CLEAR);
  let best: { t0: number; v: Vec3; cost: number; drag: number } | null = null;
  const consider = (t0: number) => {
    for (const drag of drags) {
      const fit = fitLaunch(t0, p0, rays, aim, aspect, aimShare, drag);
      if (fit === null || !plausibleLaunch(t0, p0, fit.v, drag) || landingTime(t0, p0, fit.v, drag) < minLanding) continue;
      if (best === null || fit.cost < best.cost - 1e-15) best = { t0, v: fit.v, cost: fit.cost, drag };
    }
  };
  for (let t0 = from - KICK_EARLY; t0 <= latest + 1e-9; t0 += 0.01) consider(Math.round(t0 * 1e4) / 1e4);
  const coarse = best as { t0: number } | null;
  if (coarse !== null) for (let t0 = coarse.t0 - 0.008; t0 <= coarse.t0 + 0.008 + 1e-9; t0 += 0.002) if (t0 >= from - KICK_EARLY - 1e-9 && t0 <= latest + 1e-9) consider(Math.round(t0 * 1e4) / 1e4);
  const found = best as { t0: number; v: Vec3; drag: number } | null;
  return found === null ? null : { t0: found.t0, v: found.v, drag: found.drag };
};

/** The launch at a fixed kick time that fits the rays best over the given gravities. */
const fixedLaunch = (t0: number, p0: Vec3, rays: readonly Ray[], aspect: number, aim: Aim | null, aimShare: number, drags: readonly number[], minLanding = -Infinity): { t0: number; v: Vec3; drag: number } | null => {
  let best: { t0: number; v: Vec3; drag: number; cost: number } | null = null;
  for (const drag of drags) {
    const fit = fitLaunch(t0, p0, rays, aim, aspect, aimShare, drag);
    if (fit === null || !plausibleLaunch(t0, p0, fit.v, drag) || landingTime(t0, p0, fit.v, drag) < minLanding) continue;
    if (best === null || fit.cost < best.cost - 1e-15) best = { t0, v: fit.v, drag, cost: fit.cost };
  }
  return best === null ? null : { t0: best.t0, v: best.v, drag: best.drag };
};

/** A launch aimed exactly at a point: the ballistic velocity from p0 at t0 to `aim`. */
const aimedLaunch = (t0: number, p0: Vec3, aim: Aim): Vec3 => {
  const tau = Math.max(0.04, aim.t - t0);
  return [(aim.at[0] - p0[0]) / tau, (aim.at[1] - p0[1] + (GRAVITY * tau * tau) / 2) / tau, (aim.at[2] - p0[2]) / tau];
};

/** The launch from p0 at t0 that is exactly at `at` at time tA (with air drag `drag`). */
const throughLaunch = (t0: number, p0: Vec3, at: Vec3, tA: number, drag: number): Vec3 => {
  const tau = Math.max(0.04, tA - t0);
  const along = carry(drag, tau);
  return [(at[0] - p0[0]) / along, (at[1] - p0[1] + drop(drag, tau)) / along, (at[2] - p0[2]) / along];
};

/**
 * A flight piece from p0 that ends exactly at a touch placed on a player (`at` at tA): its kick time (scanned around
 * `from` when `scan`, like scanKick) and air drag chosen so the flight passes closest to the clicks; the touch fixes
 * the rest. Falls back to the plain throw at `from` when nothing fast and low enough for a ball passes.
 */
const anchoredLaunch = (from: number, p0: Vec3, at: Vec3, tA: number, rays: readonly Ray[], aspect: number, scan: boolean, drags: readonly number[], late: number): { t0: number; v: Vec3; drag: number } => {
  const latest = scan ? Math.min(from + late, (rays[0]?.t ?? tA) - KICK_CLEAR, tA - 0.04) : from;
  const earliest = scan ? from - KICK_EARLY : from;
  let best: { t0: number; v: Vec3; drag: number; cost: number } | null = null;
  const consider = (t0: number) => {
    for (const drag of drags) {
      const v = throughLaunch(t0, p0, at, tA, drag);
      if (!v.every(Number.isFinite) || Math.hypot(v[0], v[1], v[2]) > MAX_SPEED) continue;
      if (launchAt(t0, p0, v, t0 + Math.min(tA - t0, topAfter(v, drag)), drag)[1] > MAX_BALL_HEIGHT) continue;
      const cost = rays.reduce((sum, ray) => sum + robustCost(residualOf(ray, launchAt(t0, p0, v, ray.t, drag), aspect)), 0);
      if (best === null || cost < best.cost - 1e-15) best = { t0, v, drag, cost };
    }
  };
  for (let t0 = earliest; t0 <= latest + 1e-9; t0 += 0.01) consider(Math.round(t0 * 1e4) / 1e4);
  const coarse = best as { t0: number } | null;
  if (scan && coarse !== null) for (let t0 = coarse.t0 - 0.008; t0 <= coarse.t0 + 0.008 + 1e-9; t0 += 0.002) if (t0 >= earliest - 1e-9 && t0 <= latest + 1e-9) consider(Math.round(t0 * 1e4) / 1e4);
  const found = best as { t0: number; v: Vec3; drag: number } | null;
  return found === null ? { t0: from, v: throughLaunch(from, p0, at, tA, 0), drag: 0 } : { t0: found.t0, v: found.v, drag: found.drag };
};

/** The players a touch can be placed on: their track ids, and each one's spot on the pitch at a source time as the 3D draws them. */
export type BallPlayers = { tracks: readonly number[]; at: (track: number, t: number) => Vec2 | null };

/** A touch key placed on a player (the ball there in world metres), or why it is not: nobody near the click (`alone`), or the named player not seen then. */
type TouchPlace = { toucher: Toucher; point: Vec3 } | { alone: number | null } | { unseen: true };

/** A touch a flight can meet: when, by whom, its key, and (placed on a player) the ball's point there, world metres. */
type Touch = { t: number; by: number | null; key?: BallKey; anchor?: Vec3 };

type Flights = {
  keys: BallKey[];
  states: KeyState[];
  arcs: Arc[];
  /** Why an in-air key (by index) cannot be the ball on its flight, or null. */
  refusals: (FlightRefusal | null)[];
  /** The ground keys the drawing glides between outside the flights: the given ones less those a flight passes over, plus each flight's landing. */
  settled: BallKey[];
};

/**
 * The ball of one 3D moment: where it is on the ground and how high, at any
 * source time. Ground keys with a clicked picture point are solved from it,
 * air stretches with clicks inside are flights solved from physics (see the
 * file comment), and tracked samples inside a plain air stretch sit on its
 * arc; `feet` (set once the players' paths are known) answers where a
 * player's feet are for the feet stretches, the flights that start or end at
 * them, and a pass's receiver.
 */
export class BallModel {
  readonly with: BallWith[];
  /** The keys on the ground (without `air`), solved from their picture points. */
  private readonly ground: BallKey[];
  /** Every key as given (sorted), the in-air ones still unsolved. */
  private readonly given: BallKey[];
  /** The air stretches with their plain peaks decided (scl-7rb.15). */
  private readonly plain: Arc[];
  private readonly events: BallEvent[];
  private readonly byFrame = new Map<number, Vec2>();
  private readonly fps: number;
  private readonly input: BallModelInput;
  private feetOf: ((track: number, t: number) => Vec2 | null) | null = null;
  private playersOf: BallPlayers | null = null;
  private solved: Flights | null = null;

  constructor(input: BallModelInput) {
    this.input = input;
    this.fps = input.fps;
    this.with = [...input.with].sort((a, b) => a.from - b.from);
    this.events = [...(input.events ?? [])].sort((a, b) => a.t - b.t);
    for (const [f, sample] of input.tracked) if (sample.pitch !== null) this.byFrame.set(f, sample.pitch);
    const poseAt = (t: number): CameraPose | null => this.poseAt(t);
    const onGround = (t: number, image: Vec2): Vec2 | null => {
      const mapping = input.mappingAt(t);
      return mapping === null ? null : project(mapping.toPitch, image);
    };
    this.given = [...input.keys].sort((a, b) => a.t - b.t);
    // 1. Keys on the ground solved from their picture points (inside an air stretch they keep their stored spot: they are clicks of its flight).
    const air = [...input.air].sort((a, b) => a.from - b.from);
    const inAir = (t: number) => air.find((stretch) => t > stretch.from + 1e-6 && t < stretch.to - 1e-6);
    this.ground = this.given
      .filter((key) => key.air !== true)
      .map((key) => {
        if (key.image === undefined || inAir(key.t) !== undefined) return key;
        const at = onGround(key.t, key.image);
        return at === null ? key : { ...key, at };
      });
    // 2. The plain peaks, from each stretch's length in time and the ground the ball covers between its ends.
    this.plain = air.map((stretch) => {
      if (stretch.peak !== undefined) return { from: stretch.from, to: stretch.to, peak: stretch.peak, auto: false };
      const a = this.groundAt(stretch.from);
      const b = this.groundAt(stretch.to);
      const distance = a === null || b === null ? 0 : Math.hypot(b[0] - a[0], b[1] - a[1]);
      return { from: stretch.from, to: stretch.to, peak: autoPeak(stretch.to - stretch.from, distance), auto: true };
    });
    // 3. Inside a plain arc the tracked samples sit on the arc where their picture point's camera ray reaches its height.
    for (const arc of this.plain) {
      const plane = ((): [Vec2, Vec2] | undefined => {
        const a = this.groundAt(arc.from);
        const b = this.groundAt(arc.to);
        return a === null || b === null ? undefined : [a, b];
      })();
      for (const [f, sample] of input.tracked) {
        const t = f / this.fps;
        if (t <= arc.from + 1e-6 || t >= arc.to - 1e-6) continue;
        const pose = poseAt(t);
        const at = pose === null ? null : (solveAirBall(pose, input.aspect, sample.image, arcHeight(arc, t), plane)?.at ?? null);
        if (at !== null) this.byFrame.set(f, at);
      }
    }
  }

  /** Where a player's feet are (track, source time); setting it solves the flights again (their ends and aims may lie at someone's feet). */
  get feet(): ((track: number, t: number) => Vec2 | null) | null {
    return this.feetOf;
  }

  set feet(value: ((track: number, t: number) => Vec2 | null) | null) {
    this.feetOf = value;
    this.solved = null;
  }

  /** The players a touch key is placed on (set once their paths are known); setting it solves the flights again. */
  get players(): BallPlayers | null {
    return this.playersOf;
  }

  set players(value: BallPlayers | null) {
    this.playersOf = value;
    this.solved = null;
  }

  /**
   * Where a touch key puts the ball (see the file comment): on its named player, else on the player its click's ray
   * passes closest over at a header's or volley's height within TOUCH_NEAR (the event's player, `hint`, first when
   * they are that close), else nowhere. Null without a camera on its frame or without the players.
   */
  touchPlace(key: BallKey, hint: number | null = null): TouchPlace | null {
    const ray = this.rayOf(key);
    const players = this.playersOf;
    if (ray === null || players === null) return null;
    const flat = ray.direction[0] * ray.direction[0] + ray.direction[2] * ray.direction[2];
    if (flat < 1e-9) return null;
    // The ray's point closest to the player's spot along the ground: how far it passes from them, and how high.
    const over = (track: number) => {
      const spot = players.at(track, key.t);
      if (spot === null) return null;
      const w = pitchToWorld(spot);
      const s = ((w[0] - ray.origin[0]) * ray.direction[0] + (w[2] - ray.origin[2]) * ray.direction[2]) / flat;
      if (!(s > 0)) return null;
      const off = Math.hypot(ray.origin[0] + ray.direction[0] * s - w[0], ray.origin[2] + ray.direction[2] * s - w[2]);
      return { track, w, off, height: ray.origin[1] + ray.direction[1] * s };
    };
    const place = (seen: { track: number; w: Vec3; off: number; height: number }, how: Toucher["how"]): TouchPlace => {
      const height = Math.max(0, Math.min(TOUCH_TOP, seen.height));
      return { toucher: { track: seen.track, how, off: seen.off, height, clamped: Math.abs(height - seen.height) > 1e-9 }, point: [seen.w[0], height, seen.w[2]] };
    };
    if (key.by !== undefined) {
      const seen = over(key.by);
      return seen === null ? { unseen: true } : place(seen, "named");
    }
    const all = players.tracks.flatMap((track) => {
      const seen = over(track);
      return seen === null ? [] : [seen];
    });
    const plausible = all.filter((seen) => seen.height >= TOUCH_LOW && seen.height <= TOUCH_HIGH);
    const near = plausible.filter((seen) => seen.off <= TOUCH_NEAR).sort((a, b) => a.off - b.off);
    const chosen = near.find((seen) => seen.track === hint) ?? near[0];
    if (chosen !== undefined) return place(chosen, "suggested");
    return { alone: plausible.length === 0 ? null : Math.min(...plausible.map((seen) => seen.off)) };
  }

  /** The player of a touch event within TOUCH_GAP of a touch key, or null: who a suggestion prefers when they are near too. */
  private touchHint(key: BallKey): number | null {
    return this.events.find((event) => event.by !== null && TOUCH_KINDS.has(event.kind) && Math.abs(event.t - key.t) <= TOUCH_GAP)?.by ?? null;
  }

  /** The broadcast camera of the frame at source time t, or null. */
  private poseAt(t: number): CameraPose | null {
    const mapping = this.input.mappingAt(t);
    return mapping === null ? null : framePose(mapping.toImage, this.input.aspect);
  }

  /** A clicked key's camera ray, or null without a camera on its frame. */
  private rayOf(key: BallKey): Ray | null {
    if (key.image === undefined) return null;
    const pose = this.poseAt(key.t);
    if (pose === null) return null;
    const { origin, direction } = pictureRay(pose, this.input.aspect, key.image);
    return { t: key.t, origin, direction: unit3(direction), pose, image: key.image };
  }

  /** Every key in time order with its spot solved (clicks of a flight beneath the ball there; a pending one keeps its stored spot). */
  get keys(): BallKey[] {
    return this.flights().keys;
  }

  /** The air stretches with their peaks decided; those with clicks carry their solved flight. */
  get arcs(): Arc[] {
    return this.flights().arcs;
  }

  /** How each key (by its index in `keys`) is placed. */
  keyState(index: number): KeyState {
    return this.flights().states[index] ?? { kind: "ground" };
  }

  /** Why the key at `index` cannot be the ball on its flight (behind the camera, too high), or null. */
  refusal(index: number): FlightRefusal | null {
    return this.flights().refusals[index] ?? null;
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

  /**
   * Where a flight with fewer than two clicks is aimed, at its end: a touch's player's feet when a touch ends it; at
   * the stretch's end, the person's ground key or feet stretch there, else the receiver of the pass that starts it,
   * else the ground ball there.
   */
  private aimFor(arc: Arc, start: number, touch: Touch | undefined): { aim: Aim; by: "end" | "receiver" | "ground" | "touch"; track?: number } | null {
    const feet = this.feetOf;
    if (touch !== undefined) {
      const spot = touch.by === null || feet === null ? null : feet(touch.by, touch.t);
      if (spot !== null) return { aim: { t: touch.t, at: pitchToWorld(spot) }, by: "receiver", track: touch.by! };
      // A touch key with no player named: the ball on its ray at a header's or a volley's height.
      const ray = touch.key === undefined ? null : this.rayOf(touch.key);
      if (ray !== null && ray.direction[1] !== 0) {
        const s = (TOUCH_AIM_HEIGHT - ray.origin[1]) / ray.direction[1];
        if (s > 0) return { aim: { t: touch.t, at: [ray.origin[0] + ray.direction[0] * s, TOUCH_AIM_HEIGHT, ray.origin[2] + ray.direction[2] * s] }, by: "touch" };
      }
    }
    const t = arc.to;
    const meets = this.with.some((range) => Math.abs(range.from - t) <= MEETS);
    const keyed = this.ground.some((key) => Math.abs(key.t - t) <= MEETS);
    if (meets || keyed) {
      const spot = this.endAt(t, "to");
      if (spot !== null) return { aim: { t, at: pitchToWorld(spot) }, by: "end" };
    }
    const pass = this.events.find((event) => event.kind === "pass" && event.to !== undefined && Math.abs(event.t - start) <= 0.4);
    const receiver = pass === undefined || feet === null ? null : feet(pass.to!, t);
    if (receiver !== null) return { aim: { t, at: pitchToWorld(receiver) }, by: "receiver", track: pass!.to! };
    const spot = this.groundAt(t);
    return spot === null ? null : { aim: { t, at: pitchToWorld(spot) }, by: "ground" };
  }

  /**
   * The touches a flight can meet: keys marked as touches and events of a player touching the ball, in time order. A
   * touch key placed on a player (`touchPlace`) carries the ball's point there (`anchor`): flights end and start
   * exactly at it.
   */
  private touchesFrom(keys: readonly BallKey[], from: number): Touch[] {
    const events = this.events.filter((event) => event.by !== null && TOUCH_KINDS.has(event.kind) && event.t > from);
    // A touch key and a touch event within TOUCH_GAP of it are one touch: the key's time and ray, the event's player
    // unless the key is placed on a player (named, or suggested by its ray).
    const keyed = keys
      .filter((key) => key.touch === true && key.image !== undefined && key.t > from)
      .map((key): Touch => {
        const event = this.touchHint(key);
        const place = this.touchPlace(key, event);
        return place !== null && "toucher" in place ? { t: key.t, by: place.toucher.track, key, anchor: place.point } : { t: key.t, by: event, key };
      });
    const touches: Touch[] = [
      ...keyed,
      ...events.filter((event) => !keyed.some((touch) => Math.abs(event.t - touch.t) <= TOUCH_GAP)).map((event) => ({ t: event.t, by: event.by })),
    ];
    return touches.sort((a, b) => a.t - b.t);
  }

  /** The flight of an air stretch with clicks inside it, solved from physics (see the file comment); null when its start cannot be placed. */
  private solveFlight(arc: Arc, keys: readonly BallKey[], clicks: readonly number[]): Flight | null {
    // The kick: a person's "who kicked it" (a feet stretch ending at the start) first, then the kicker a pass or shot
    // event names around the start (their feet at the event), then the ball on the ground at the start.
    const picked = this.feetOf !== null && this.with.some((range) => Math.abs(range.to - arc.from) <= MEETS);
    const kickEvent = picked
      ? undefined
      : this.events.find((event) => (event.kind === "pass" || event.kind === "shot") && event.by !== null && Math.abs(event.t - arc.from) <= KICK_EVENT && this.feetOf?.(event.by, event.t) != null);
    // The person's ground key on the kick (a click on the ball itself) beats the kicker's feet; one clicked after the
    // kick is the ball already flying, not the kick spot.
    // The person's clicked key where the stretch starts is the kick too (its spot and time).
    const kickKey =
      kickEvent === undefined
        ? undefined
        : (this.ground.find((key) => key.image !== undefined && Math.abs(key.t - arc.from) <= MEETS) ?? this.ground.find((key) => key.image !== undefined && key.t >= kickEvent.t - 0.1 && key.t <= kickEvent.t + 0.05));
    const startSpot = kickEvent === undefined ? this.endAt(arc.from, "from") : (kickKey?.at ?? this.feetOf!(kickEvent.by!, kickEvent.t));
    if (startSpot === null) return null;
    const aspect = this.input.aspect;
    const touches = this.touchesFrom(keys, arc.from).filter((touch) => kickEvent === undefined || touch.t > kickEvent.t + 1e-6);
    const inside = (t: number) => t > arc.from + 1e-6 && t < arc.to - 1e-6;
    let start: { t: number; p: Vec3; scan: boolean } = { t: kickKey?.t ?? kickEvent?.t ?? arc.from, p: pitchToWorld(startSpot), scan: true };
    const segments: Segment[] = [];
    let endsBy: Flight["endsBy"] = "landing";
    let fit: Flight["fit"] = "clicks";
    let aimed: Flight["aim"] = null;
    // The touch keys placed on a player: the drawing does not bend off them (the ball sits on the player there).
    const anchored = new Set<number>();
    for (let guard = 0; guard < 8; guard += 1) {
      const nextTouch = touches.find((touch) => touch.t > start.t + (touch.key !== undefined ? 0.02 : TOUCH_GAP));
      const windowEnd = nextTouch?.t ?? Infinity;
      const anchor = nextTouch?.anchor !== undefined && nextTouch.t > start.t + 0.04 ? nextTouch.anchor : undefined;
      if (anchor !== undefined) anchored.add(nextTouch!.t);
      // The clicks of this piece: up to the touch that ends it (a touch key is the ball there too).
      const mine = clicks.filter((index) => {
        const t = keys[index]!.t;
        return t > start.t + 0.02 && (nextTouch?.key !== undefined ? t <= windowEnd + 1e-6 : t < windowEnd - 0.02);
      });
      const rays = mine.flatMap((index) => {
        // A touch placed on a player is where this piece ends exactly, not a click it is fitted to.
        if (anchor !== undefined && keys[index]!.t === nextTouch!.t) return [];
        const ray = this.rayOf(keys[index]!);
        return ray === null ? [] : [ray];
      });
      let launch: { t0: number; v: Vec3; drag: number } | null = null;
      const onGround = start.p[1] < 0.3;
      const scan = rays.length >= 3 && onGround && start.scan;
      const drags = rays.length >= DRAG_CLICKS ? DRAGS : [0];
      // A kick the person clicked happened then, give or take a frame or two; a kicker's feet only say who, around when.
      const late = kickKey !== undefined && segments.length === 0 ? KICK_EARLY : KICK_LATE;
      if (anchor !== undefined) {
        // The touch is a fixed point, like the kick spot: the piece ends exactly on the player, its kick time and drag fitted to the clicks.
        launch = anchoredLaunch(start.t, start.p, anchor, nextTouch!.t, rays, aspect, scan, drags, late);
        if (segments.length === 0) {
          const off = rays.length >= 2 && medianResidual(launch.t0, start.p, launch.v, rays, aspect, launch.drag) > MISFIT;
          if (rays.length < 2 || off) {
            fit = rays.length < 2 ? "aimed" : "disagree";
            aimed = { by: "touch", ...(nextTouch!.by !== null ? { track: nextTouch!.by } : {}) };
          }
        }
      } else if (rays.length >= 2) {
        // The ball is in the air at every click: a flight coming down before the last one is not the ball's.
        const minLanding = rays[rays.length - 1]!.t - 0.03;
        launch = scan ? scanKick(start.t, start.p, rays, aspect, null, 0, drags, minLanding, late) : fixedLaunch(start.t, start.p, rays, aspect, null, 0, drags, minLanding);
        // The rays leave the ball's distance from the camera loose; a touch-down the person keyed at the stretch's end
        // (or a player taking the ball there), or the player of the touch that ends this flight, fixes it, unless the
        // clicks disagree (a ground key the ball flies over).
        const endTarget = this.aimFor(arc, start.t, nextTouch);
        const anchors = endTarget !== null && (endTarget.by === "end" || (nextTouch !== undefined && endTarget.by !== "ground"));
        if (launch !== null && endTarget !== null && anchors && endTarget.aim.t > start.t + 0.04) {
          const free = medianResidual(launch.t0, start.p, launch.v, rays, aspect, launch.drag);
          const landing = Math.min(minLanding, endTarget.aim.t - 0.03);
          const landed = scan ? scanKick(start.t, start.p, rays, aspect, endTarget.aim, 1, drags, landing, late) : fixedLaunch(start.t, start.p, rays, aspect, endTarget.aim, 1, drags, landing);
          const residual = landed === null ? Infinity : medianResidual(landed.t0, start.p, landed.v, rays, aspect, landed.drag);
          if (landed !== null && residual <= Math.min(MISFIT, free + ROBUST)) launch = landed;
        }
        if (launch === null || medianResidual(launch.t0, start.p, launch.v, rays, aspect, launch.drag) > MISFIT) {
          const target = this.aimFor(arc, start.t, nextTouch);
          if (target !== null && target.aim.t > start.t + 0.04) {
            const landing = Math.min(minLanding, target.aim.t - 0.03);
            const both = scan ? scanKick(start.t, start.p, rays, aspect, target.aim, rays.length, drags, landing, late) : fixedLaunch(start.t, start.p, rays, aspect, target.aim, rays.length, drags, landing);
            if (both !== null) {
              launch = both;
              if (segments.length === 0) {
                fit = "disagree";
                aimed = target.track === undefined ? { by: target.by } : { by: target.by, track: target.track };
              }
            }
          }
          // Nothing to aim at either: the best flight through the clicks, said to disagree with them.
          if (launch !== null && segments.length === 0 && fit === "clicks") fit = "disagree";
        }
      }
      if (launch === null) {
        const target = this.aimFor(arc, start.t, nextTouch);
        if (target === null || target.aim.t <= start.t + 0.04) {
          if (segments.length === 0) return null;
          break;
        }
        const solved = rays.length > 0 ? fitLaunch(start.t, start.p, rays.slice(0, 1), target.aim, aspect) : null;
        launch = { t0: start.t, v: solved !== null && plausibleLaunch(start.t, start.p, solved.v) ? solved.v : aimedLaunch(start.t, start.p, target.aim), drag: 0 };
        if (segments.length === 0) {
          fit = "aimed";
          aimed = target.track === undefined ? { by: target.by } : { by: target.by, track: target.track };
        }
      }
      const t0 = launch.t0;
      const landsAt = landingTime(t0, start.p, launch.v, launch.drag);
      let end = Math.min(landsAt, t0 + MAX_FLIGHT);
      endsBy = landsAt <= t0 + MAX_FLIGHT ? "landing" : "limit";
      // A touch just after the ball comes down is still the touch (a header or volley off a dropping ball); a touch
      // placed on a player is where the piece was solved to end.
      if (nextTouch !== undefined && (anchor !== undefined || (nextTouch.t < end + TOUCH_GAP && nextTouch.t < t0 + MAX_FLIGHT))) {
        end = anchor !== undefined ? nextTouch.t : Math.min(end, nextTouch.t);
        endsBy = "touch";
      }
      const taker = this.with.find((range) => range.from > t0 + 0.05 && range.from < end);
      if (taker !== undefined) {
        end = taker.from;
        endsBy = "player";
      }
      const piece: Segment = { t0, p0: start.p, v: launch.v, end, landsAt, drag: launch.drag, bends: [] };
      // A ground key (not a click of this stretch) the flight is low at ends it there; one it passes high over is mid-air.
      const low = keys.find((key) => key.air !== true && !inside(key.t) && key.t > Math.max(t0, arc.from) + 0.05 && key.t < end - 1e-6 && segmentAt(piece, key.t)[1] < GROUND_FIT);
      if (low !== undefined) {
        end = low.t;
        endsBy = "ground-key";
      }
      segments.push({ ...piece, end });
      const last = segments[segments.length - 1]!;
      if (endsBy === "touch") {
        // A new flight from where the ball is at the touch (on the touch key's ray when it has one).
        let point = segmentAt(last, end);
        const ray = nextTouch?.key === undefined || (anchor !== undefined && end === nextTouch.t) ? null : this.rayOf(nextTouch.key);
        if (anchor !== undefined && end === nextTouch!.t) point = anchor;
        else if (ray !== null) {
          const s = Math.max(0, dot3(sub3(point, ray.origin), ray.direction));
          point = [ray.origin[0] + ray.direction[0] * s, ray.origin[1] + ray.direction[1] * s, ray.origin[2] + ray.direction[2] * s];
        }
        const more = clicks.some((index) => keys[index]!.t > end + 0.02) || arc.to > end + 0.1 || touches.some((touch) => touch.t > end + TOUCH_GAP && touch.t < arc.to);
        if (!more) break;
        start = { t: end, p: [point[0], Math.max(0, point[1]), point[2]], scan: false };
        continue;
      }
      break;
    }
    if (segments.length === 0) return null;
    for (const segment of segments) segment.bends = this.bendsOf(segment, keys, clicks.filter((index) => !anchored.has(keys[index]!.t)));
    const last = segments[segments.length - 1]!;
    const final = segmentAt(last, last.end);
    return {
      segments,
      kick: segments[0]!.t0,
      end: last.end,
      endsBy,
      landing: endsBy === "landing" || endsBy === "limit" || endsBy === "ground-key" ? worldToPitch(final) : null,
      clicks: clicks.length,
      fit,
      aim: aimed,
      kicker: kickEvent?.by ?? null,
    };
  }

  /** A segment's bends: at each click inside it, from the physical flight to the nearest point on the click's ray. */
  private bendsOf(segment: Segment, keys: readonly BallKey[], clicks: readonly number[]): { t: number; d: Vec3 }[] {
    const inner = clicks.flatMap((index) => {
      const key = keys[index]!;
      if (!(key.t > segment.t0 + 1e-6 && key.t <= segment.end + 1e-6)) return [];
      const ray = this.rayOf(key);
      if (ray === null) return [];
      const point = segmentAt(segment, key.t);
      const s = dot3(sub3(point, ray.origin), ray.direction);
      if (!(s > 0)) return [];
      const near: Vec3 = [ray.origin[0] + ray.direction[0] * s, ray.origin[1] + ray.direction[1] * s, ray.origin[2] + ray.direction[2] * s];
      return [{ t: key.t, d: sub3(near, point) }];
    });
    if (inner.length === 0) return [];
    const closing = inner[inner.length - 1]!.t >= segment.end - 1e-6 ? [] : [{ t: segment.end, d: [0, 0, 0] as Vec3 }];
    return [{ t: segment.t0, d: [0, 0, 0] }, ...inner, ...closing];
  }

  /** The flights solved (lazily: the ends and aims may wait for the players' feet). */
  private flights(): Flights {
    if (this.solved !== null) return this.solved;
    const aspect = this.input.aspect;
    const keys = this.given.map((key) => (key.air === true ? key : (this.ground.find((other) => other.t === key.t) ?? key)));
    const states: KeyState[] = keys.map(() => ({ kind: "ground" }) as KeyState);
    const refusals: (FlightRefusal | null)[] = keys.map(() => null);
    const arcs: Arc[] = [];
    const inside = (arc: { from: number; to: number }, t: number) => t > arc.from + 1e-6 && t < arc.to - 1e-6;
    for (const arc of this.plain) {
      const held = keys.flatMap((key, index) => (inside(arc, key.t) ? [index] : []));
      const clicks = held.filter((index) => keys[index]!.image !== undefined);
      const flight = clicks.length === 0 ? null : this.solveFlight(arc, keys, clicks);
      if (flight === null) {
        // No clicks: the stretch flies its plain parabola. Clicks but no start on the ground: the same, its in-air keys wait.
        for (const index of held) {
          if (keys[index]!.air === true) states[index] = { kind: "pending" };
          else if (keys[index]!.image !== undefined) states[index] = { kind: "air", height: arcHeight(arc, keys[index]!.t) };
        }
        arcs.push(arc);
        continue;
      }
      for (const index of clicks) {
        const key = keys[index]!;
        const point = flightAt(flight, key.t);
        const ray = this.rayOf(key);
        // How far the physical flight is from the click (the drawing bends to meet it).
        const residual = ray === null ? undefined : residualOf(ray, physicsAt(flight, key.t), aspect);
        keys[index] = { ...key, at: worldToPitch(point) };
        // A touch key: on its player (the click's distance from them is what the editor shows, not a misfit), or why not.
        const place = key.touch === true ? this.touchPlace(key, this.touchHint(key)) : null;
        const placed = place !== null && "toucher" in place ? place.toucher : null;
        states[index] = {
          kind: "air",
          height: point[1],
          ...(residual !== undefined ? { residual, ...(residual > MISFIT && placed === null ? { misfit: true } : {}) } : {}),
          ...(key.touch === true ? { touch: true } : {}),
          ...(placed !== null ? { toucher: placed } : {}),
          ...(place !== null && "alone" in place ? { alone: place.alone } : {}),
          ...(place !== null && "unseen" in place ? { unseen: true as const } : {}),
        };
        if (ray !== null && key.air === true) {
          // The ball on this click's ray nearest the flight: behind the camera, or higher than any ball, it cannot be the ball.
          const s = dot3(sub3(point, ray.origin), ray.direction);
          const height = ray.origin[1] + ray.direction[1] * s;
          if (!(s > 0)) refusals[index] = { reason: "behind" };
          else if (height > MAX_BALL_HEIGHT) refusals[index] = { reason: "too-high", height };
        }
      }
      // Ground keys the flight passes high over (it ends at the first it is low at): really mid-air.
      keys.forEach((key, index) => {
        if (key.air === true || inside(arc, key.t) || !(key.t > flight.kick + 0.05 && key.t < flight.end - 1e-6)) return;
        const point = flightAt(flight, key.t);
        const ray = this.rayOf(key);
        states[index] = { kind: "ground", midAir: point[1], ...(ray !== null ? { residual: residualOf(ray, point, aspect) } : {}) };
      });
      let peak = 0;
      for (const segment of flight.segments) peak = Math.max(peak, segmentPeak(segment));
      arcs.push({ from: arc.from, to: arc.to, peak: Math.round(peak * 100) / 100, auto: arc.auto, flight });
    }
    // In-air keys outside every stretch: their flight is not known yet.
    keys.forEach((key, index) => {
      if (key.air === true && !this.plain.some((arc) => inside(arc, key.t))) states[index] = { kind: "pending" };
    });
    // The ground the drawing glides on outside the flights: without the keys a flight passes over, with where it lands.
    const flown = arcs.flatMap((arc) => (arc.flight === undefined ? [] : [{ from: arc.from, to: arc.flight.end, landing: arc.flight.landing }]));
    const settled = this.ground.filter((key) => !flown.some((range) => key.t > range.from + 1e-6 && key.t < range.to - 1e-6));
    for (const range of flown) if (range.landing !== null && !settled.some((key) => Math.abs(key.t - range.to) < 1e-6)) settled.push({ t: range.to, at: range.landing });
    settled.sort((a, b) => a.t - b.t);
    this.solved = { keys, states, arcs, refusals, settled };
    return this.solved;
  }

  /** The solved flight at t (from its stretch's start to its end), if any. */
  private flightOver(t: number): Flight | undefined {
    return this.flights().arcs.find((arc) => arc.flight !== undefined && t > arc.from && t < arc.flight.end)?.flight;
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

  /** The ball on the ground by the given ground keys and the tracking alone (no flights, no feet stretches): where flights start and end. */
  private groundAt(t: number): Vec2 | null {
    return glide(this.ground, t, () => this.trackedAt(t));
  }

  /** The ball's spot on the ground by the keys and the tracking (no feet stretches): on a solved flight, beneath it. */
  baseAt(t: number): Vec2 | null {
    const flight = this.flightOver(t);
    return flight === undefined ? glide(this.flights().settled, t, () => this.trackedAt(t)) : worldToPitch(flightAt(flight, t));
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

  /** How high the ball is at t, metres (0 on the ground). */
  height(t: number): number {
    const flight = this.flightOver(t);
    if (flight !== undefined) return flightAt(flight, t)[1];
    const arc = this.flights().arcs.find((candidate) => candidate.flight === undefined && t > candidate.from && t < candidate.to);
    return arc === undefined ? 0 : arcHeight(arc, t);
  }
}

/**
 * The ball on the ground by keys and the tracking: between the first and the
 * last key it glides from key to key; outside them it is the tracked ball,
 * easing into the nearest key over BALL_HANDOVER so it cannot jump where the
 * keys take over.
 */
const glide = (keys: readonly BallKey[], t: number, tracked: () => Vec2 | null): Vec2 | null => {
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
  const seen = tracked();
  if (keys.length === 0 || seen === null) return seen;
  const first = keys[0]!;
  const last = keys[keys.length - 1]!;
  const near = t < first.t ? first : last;
  const share = 1 - Math.abs(t - near.t) / BALL_HANDOVER;
  if (share <= 0) return seen;
  return lerp(seen, near.at, share * share * (3 - 2 * share));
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
