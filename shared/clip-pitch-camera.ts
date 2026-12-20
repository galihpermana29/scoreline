/**
 * The pitch calibration as a broadcast camera (ticket scl-45d.5): instead
 * of four hand-placed points on real markings, the analyst lines the whole
 * drawn pitch up with the footage by moving a camera - drag pans and tilts
 * it, scroll or pinch zooms, a few controls change how steeply it looks
 * down, where it stands round the pitch, how far away it is and its roll,
 * and pins hold chosen marking points where they were placed.
 *
 * A camera seeing a plane is exactly a homography, so every camera the
 * controls can reach is a valid, non-mirrored pitch. The stored shape stays
 * the four {image, pitch} pairs every consumer reads (drawings, tracking,
 * 3D, render): `calibrationFromCamera` picks four pitch points the camera
 * sees well inside the frame, and keeps the camera beside them so the next
 * edit continues from it exactly. An older four-point calibration is turned
 * into a camera by fitting one to its homography (`cameraFromCalibration`).
 *
 * Pitch frame: metres, x along the length from the left goal line, y
 * across from the far touchline (68 = the near one, where the main camera
 * stands), z up. Angles in degrees. Picture: normalised frame units ([0,0]
 * top-left, [1,1] bottom-right); the optical centre's `offset` is in
 * picture heights (x right, y down), as in clip-camera3d's CameraPose.
 *
 * Pure functions only: imported by the app and the server.
 */

import { poseFromHomography, rotate, type CameraPose } from "./clip-camera3d.js";
import {
  CAMERA_LIMITS,
  calibrationProblem,
  invert,
  PITCH_LENGTH,
  PITCH_WIDTH,
  pitchMapping,
  project,
  type Mat3,
  type PitchCalibration,
  type PitchCamera,
  type Vec2,
} from "./clip-pitch.js";

export type Vec3 = [number, number, number];

export type { PitchCamera };
export { CAMERA_LIMITS };

const rad = (degrees: number) => (degrees * Math.PI) / 180;
const deg = (radians: number) => (radians * 180) / Math.PI;
const clamp = (value: number, [min, max]: readonly [number, number]) => Math.min(max, Math.max(min, value));
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const add = (a: Vec3, b: Vec3, s = 1): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 1e-12 ? scale(a, 1 / l) : [0, 0, 0];
};
/** An angle wrapped into (-180, 180]. */
const wrap = (degrees: number) => {
  const w = ((((degrees + 180) % 360) + 360) % 360) - 180;
  return w === -180 ? 180 : w;
};

type Basis = { right: Vec3; up: Vec3; forward: Vec3 };

const basisOf = (camera: PitchCamera): Basis => {
  const p = rad(camera.pan);
  const t = rad(camera.tilt);
  const r = rad(camera.roll);
  const forward: Vec3 = [Math.sin(p) * Math.cos(t), -Math.cos(p) * Math.cos(t), -Math.sin(t)];
  const right0: Vec3 = [Math.cos(p), Math.sin(p), 0];
  const up0 = cross(forward, right0);
  return {
    forward,
    right: add(scale(right0, Math.cos(r)), up0, Math.sin(r)),
    up: add(scale(up0, Math.cos(r)), right0, -Math.sin(r)),
  };
};

const focal = (camera: PitchCamera) => 0.5 / Math.tan(rad(camera.fov) / 2);

/** The picture position of a direction seen from the camera; null when it points behind it. */
export const projectDirection = (camera: PitchCamera, direction: Vec3, basis = basisOf(camera)): Vec2 | null => {
  const z = dot(direction, basis.forward);
  if (!(z > 1e-9)) return null;
  const f = focal(camera);
  const [ox, oy] = camera.offset ?? [0, 0];
  return [0.5 + ((f * dot(direction, basis.right)) / z + ox) / camera.aspect, 0.5 - (f * dot(direction, basis.up)) / z + oy];
};

/** The picture position of a pitch point (metres, height 0 unless given); null behind the camera. */
export const cameraProject = (camera: PitchCamera, point: Vec2 | Vec3): Vec2 | null =>
  projectDirection(camera, sub([point[0], point[1], point[2] ?? 0], camera.position));

/** The direction (unit, pitch frame) the camera sees at a picture position. */
export const cameraRay = (camera: PitchCamera, image: Vec2, basis = basisOf(camera)): Vec3 => {
  const f = focal(camera);
  const [ox, oy] = camera.offset ?? [0, 0];
  const a = ((image[0] - 0.5) * camera.aspect - ox) / f;
  const b = -(image[1] - 0.5 - oy) / f;
  return norm(add(add(basis.forward, basis.right, a), basis.up, b));
};

/** Where on the grass (metres) a picture position lands; null above the horizon. */
export const cameraGround = (camera: PitchCamera, image: Vec2): Vec2 | null => {
  const ray = cameraRay(camera, image);
  if (!(ray[2] < -1e-9)) return null;
  const s = -camera.position[2] / ray[2];
  return [camera.position[0] + ray[0] * s, camera.position[1] + ray[1] * s];
};

/** The camera's homography: pitch metres -> picture (normalised frame units). */
export const cameraHomography = (camera: PitchCamera): Mat3 => {
  const { right, up, forward } = basisOf(camera);
  const c = camera.position;
  const f = focal(camera);
  const [ox, oy] = camera.offset ?? [0, 0];
  const row3 = [forward[0], forward[1], -dot(forward, c)] as const;
  const rowR = [right[0], right[1], -dot(right, c)] as const;
  const rowU = [up[0], up[1], -dot(up, c)] as const;
  const a = 0.5 + ox / camera.aspect;
  const b = 0.5 + oy;
  const k = f / camera.aspect;
  return [
    a * row3[0] + k * rowR[0], a * row3[1] + k * rowR[1], a * row3[2] + k * rowR[2],
    b * row3[0] - f * rowU[0], b * row3[1] - f * rowU[1], b * row3[2] - f * rowU[2],
    row3[0], row3[1], row3[2],
  ];
};

/** Keeps a camera inside the limits (pan wrapped). */
export const limitCamera = (camera: PitchCamera): PitchCamera => ({
  ...camera,
  position: [clamp(camera.position[0], CAMERA_LIMITS.x), clamp(camera.position[1], CAMERA_LIMITS.y), clamp(camera.position[2], CAMERA_LIMITS.height)],
  pan: wrap(camera.pan),
  tilt: clamp(camera.tilt, CAMERA_LIMITS.tilt),
  roll: clamp(camera.roll, CAMERA_LIMITS.roll),
  fov: clamp(camera.fov, CAMERA_LIMITS.fov),
});

// ---------- least squares ----------

const solveDense = (a: number[][], b: number[]): number[] | null => {
  const n = b.length;
  const m = a.map((row, index) => [...row, b[index]!]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) if (Math.abs(m[row]![col]!) > Math.abs(m[pivot]![col]!)) pivot = row;
    if (Math.abs(m[pivot]![col]!) < 1e-15) return null;
    [m[col], m[pivot]] = [m[pivot]!, m[col]!];
    for (let row = col + 1; row < n; row += 1) {
      const factor = m[row]![col]! / m[col]![col]!;
      for (let k = col; k <= n; k += 1) m[row]![k]! -= factor * m[col]![k]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row -= 1) {
    let sum = m[row]![n]!;
    for (let k = row + 1; k < n; k += 1) sum -= m[row]![k]! * x[k]!;
    x[row] = sum / m[row]![row]!;
  }
  return x;
};

/** Levenberg-Marquardt over `params` (numerical Jacobian, steps per parameter); residuals null = an invalid state. */
const leastSquares = (start: number[], steps: number[], residuals: (p: number[]) => number[] | null, iterations = 40): number[] => {
  let params = [...start];
  let current = residuals(params);
  if (current === null) return params;
  const cost = (r: number[]) => r.reduce((sum, value) => sum + value * value, 0);
  let lambda = 1e-3;
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const jacobian: number[][] = [];
    for (let k = 0; k < params.length; k += 1) {
      const moved = [...params];
      moved[k]! += steps[k]!;
      const r = residuals(moved);
      if (r === null) {
        moved[k]! -= 2 * steps[k]!;
        const back = residuals(moved);
        if (back === null) return params;
        jacobian.push(back.map((value, index) => (current![index]! - value) / steps[k]!));
      } else jacobian.push(r.map((value, index) => (value - current![index]!) / steps[k]!));
    }
    const n = params.length;
    const jtj = Array.from({ length: n }, (_, a) => Array.from({ length: n }, (_, b) => jacobian[a]!.reduce((sum, value, index) => sum + value * jacobian[b]![index]!, 0)));
    const jtr = Array.from({ length: n }, (_, a) => -jacobian[a]!.reduce((sum, value, index) => sum + value * current![index]!, 0));
    let improved = false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const damped = jtj.map((row, a) => row.map((value, b) => (a === b ? value * (1 + lambda) + 1e-12 : value)));
      const delta = solveDense(damped, jtr);
      if (delta === null) break;
      const next = params.map((value, index) => value + delta[index]!);
      const r = residuals(next);
      if (r !== null && cost(r) < cost(current)) {
        params = next;
        current = r;
        lambda = Math.max(1e-9, lambda / 3);
        improved = true;
        break;
      }
      lambda *= 4;
    }
    if (!improved || cost(current) < 1e-20) break;
  }
  return params;
};

// ---------- gestures ----------

/** A picture-space difference in picture heights (x scaled by the aspect), so both axes weigh the same. */
const offBy = (camera: PitchCamera, at: Vec2, target: Vec2): [number, number] => [(at[0] - target[0]) * camera.aspect, at[1] - target[1]];

/**
 * Pans and tilts the camera (standing where it is) until `direction` -
 * a direction it saw at the start of a drag - sits at picture position
 * `image`: the drawn pitch follows the pointer.
 */
export const turnTowards = (camera: PitchCamera, direction: Vec3, image: Vec2): PitchCamera => {
  const at = (p: number[]): PitchCamera => ({ ...camera, pan: p[0]!, tilt: p[1]! });
  const solved = leastSquares(
    [camera.pan, camera.tilt],
    [1e-4, 1e-4],
    (p) => {
      const candidate = at(p);
      const seen = projectDirection(candidate, direction);
      return seen === null ? null : offBy(candidate, seen, image);
    },
    25,
  );
  return limitCamera(at(solved));
};

/** Zooms by `factor` (above 1 = closer) from `camera`, keeping `direction` (as the camera saw it) at picture position `image`: a pinch. */
export const zoomKeeping = (camera: PitchCamera, factor: number, direction: Vec3, image: Vec2): PitchCamera => {
  const fov = clamp(deg(2 * Math.atan(Math.tan(rad(camera.fov) / 2) / factor)), CAMERA_LIMITS.fov);
  return turnTowards({ ...camera, fov }, direction, image);
};

/** Zooms by `factor` (above 1 = closer) keeping what is under picture position `image` there: a scroll. */
export const zoomAt = (camera: PitchCamera, factor: number, image: Vec2): PitchCamera => zoomKeeping(camera, factor, cameraRay(camera, image), image);

/** Moves the pitch by `delta` (picture units) as a pan and tilt: a keyboard nudge. */
export const nudge = (camera: PitchCamera, delta: Vec2): PitchCamera => turnTowards(camera, cameraRay(camera, [0.5, 0.5]), [0.5 + delta[0], 0.5 + delta[1]]);

/**
 * The anchor the camera-position controls turn about: the grass at the
 * middle of the picture, or lower down when the middle shows sky.
 */
const anchorOf = (camera: PitchCamera): { ground: Vec2; image: Vec2 } | null => {
  for (let v = 0.5; v <= 0.98; v += 0.04) {
    const image: Vec2 = [0.5, v];
    const ground = cameraGround(camera, image);
    if (ground !== null && Math.hypot(ground[0] - camera.position[0], ground[1] - camera.position[1]) < 600) return { ground, image };
  }
  return null;
};

/** Where the camera stands relative to the anchor: how steeply it looks down at it, from which side, how far. */
export type CameraStance = { steepness: number; turn: number; distance: number };

export const stanceOf = (camera: PitchCamera): CameraStance | null => {
  const anchor = anchorOf(camera);
  if (anchor === null) return null;
  const dx = camera.position[0] - anchor.ground[0];
  const dy = camera.position[1] - anchor.ground[1];
  const flat = Math.hypot(dx, dy);
  return {
    steepness: deg(Math.atan2(camera.position[2], flat)),
    // 0 = from the near touchline's side, positive = from the right goal's side.
    turn: deg(Math.atan2(dx, dy)),
    distance: Math.hypot(flat, camera.position[2]),
  };
};

/**
 * Moves the camera round the anchor (the grass in the middle of the
 * picture) and aims it back so the anchor stays where it was: `steepness`
 * and `turn` in degrees, `distance` as a factor (the field of view follows,
 * so the anchor keeps its size). Null when nothing is anchored (the
 * camera looks at the sky) or the move would leave the limits.
 */
export const moveAround = (camera: PitchCamera, change: { steepness?: number; turn?: number; distance?: number }): PitchCamera | null => {
  const anchor = anchorOf(camera);
  const stance = stanceOf(camera);
  if (anchor === null || stance === null) return null;
  const steepness = clamp(stance.steepness + (change.steepness ?? 0), [2, 88]);
  const turn = stance.turn + (change.turn ?? 0);
  const distance = clamp(stance.distance * (change.distance ?? 1), [5, 600]);
  const flat = distance * Math.cos(rad(steepness));
  const position: Vec3 = [anchor.ground[0] + Math.sin(rad(turn)) * flat, anchor.ground[1] + Math.cos(rad(turn)) * flat, distance * Math.sin(rad(steepness))];
  // The anchor keeps its size: the focal length scales with the distance.
  const tangent = Math.tan(rad(camera.fov) / 2) * (distance / stance.distance);
  const fov = clamp(deg(2 * Math.atan(tangent)), CAMERA_LIMITS.fov);
  const target: Vec3 = [anchor.ground[0], anchor.ground[1], 0];
  const direction = norm(sub(target, position));
  // Aim straight at the anchor first (pan and tilt from the direction), then fine-turn it onto the anchor's picture position.
  const aimed: PitchCamera = {
    ...camera,
    position,
    fov,
    pan: deg(Math.atan2(direction[0], -direction[1])),
    tilt: deg(Math.asin(-direction[2])),
  };
  const moved = turnTowards(aimed, direction, anchor.image);
  const check = limitCamera(moved);
  return check.position.every((value, index) => Math.abs(value - moved.position[index]!) < 1e-9) ? moved : null;
};

/** Rolls the camera by `degrees` round its line of sight. */
export const rollBy = (camera: PitchCamera, degrees: number): PitchCamera => limitCamera({ ...camera, roll: camera.roll + degrees });

/** A pin: a pitch point held at a picture position. */
export type Pin = { pitch: Vec2; image: Vec2 };

/**
 * Solves the camera so every pin sits where it is held: one pin pans and
 * tilts, two also zoom and roll, three or more also move the camera. What
 * the pins leave free stays near where it was.
 */
export const solvePins = (camera: PitchCamera, pins: readonly Pin[]): PitchCamera => {
  if (pins.length === 0) return camera;
  const free = pins.length === 1 ? [3, 4] : pins.length === 2 ? [3, 4, 5, 6] : [0, 1, 2, 3, 4, 5, 6];
  const base = [camera.position[0], camera.position[1], camera.position[2], camera.pan, camera.tilt, camera.roll, Math.log(focal(camera))];
  const scales = [10, 10, 5, 5, 5, 5, 0.2];
  const of = (p: number[]): PitchCamera => {
    const full = [...base];
    free.forEach((slot, index) => (full[slot] = p[index]!));
    return { ...camera, position: [full[0]!, full[1]!, full[2]!], pan: full[3]!, tilt: full[4]!, roll: full[5]!, fov: deg(2 * Math.atan(0.5 / Math.exp(full[6]!))) };
  };
  const solved = leastSquares(
    free.map((slot) => base[slot]!),
    free.map((slot) => (slot < 3 ? 1e-3 : slot < 6 ? 1e-5 : 1e-6)),
    (p) => {
      const candidate = of(p);
      if (candidate.position[2] < CAMERA_LIMITS.height[0] || candidate.fov < CAMERA_LIMITS.fov[0] || candidate.fov > CAMERA_LIMITS.fov[1]) return null;
      const out: number[] = [];
      for (const pin of pins) {
        const seen = cameraProject(candidate, pin.pitch);
        if (seen === null) return null;
        out.push(...offBy(candidate, seen, pin.image));
      }
      // A weak pull back to where each free parameter was, so under-determined directions stay put.
      free.forEach((slot, index) => out.push((1e-4 * (p[index]! - base[slot]!)) / scales[slot]!));
      return out;
    },
    60,
  );
  return limitCamera(of(solved));
};

/**
 * Marking points worth pinning: pitch corners, the halfway line's ends and
 * the centre circle's crossings, the centre and penalty spots, box and
 * goal-area corners, goal posts, and where each penalty arc meets its box.
 */
export const PIN_POINTS: readonly { label: string; pitch: Vec2 }[] = (() => {
  const L = PITCH_LENGTH;
  const W = PITCH_WIDTH;
  const mid = W / 2;
  const out: { label: string; pitch: Vec2 }[] = [
    { label: "Centre spot", pitch: [L / 2, mid] },
    { label: "Halfway line, far touchline", pitch: [L / 2, 0] },
    { label: "Halfway line, near touchline", pitch: [L / 2, W] },
    { label: "Centre circle, far side", pitch: [L / 2, mid - 9.15] },
    { label: "Centre circle, near side", pitch: [L / 2, mid + 9.15] },
  ];
  const arcY = Math.sqrt(9.15 * 9.15 - (16.5 - 11) * (16.5 - 11));
  for (const [side, name] of [[0, "Left"], [1, "Right"]] as const) {
    const x = (depth: number) => (side === 0 ? depth : L - depth);
    out.push(
      { label: `${name} far corner flag`, pitch: [x(0), 0] },
      { label: `${name} near corner flag`, pitch: [x(0), W] },
      { label: `${name} penalty spot`, pitch: [x(11), mid] },
      { label: `${name} box, far goal-line corner`, pitch: [x(0), mid - 20.16] },
      { label: `${name} box, far front corner`, pitch: [x(16.5), mid - 20.16] },
      { label: `${name} box, near front corner`, pitch: [x(16.5), mid + 20.16] },
      { label: `${name} box, near goal-line corner`, pitch: [x(0), mid + 20.16] },
      { label: `${name} goal area, far goal-line corner`, pitch: [x(0), mid - 9.16] },
      { label: `${name} goal area, far front corner`, pitch: [x(5.5), mid - 9.16] },
      { label: `${name} goal area, near front corner`, pitch: [x(5.5), mid + 9.16] },
      { label: `${name} goal area, near goal-line corner`, pitch: [x(0), mid + 9.16] },
      { label: `${name} goal, far post`, pitch: [x(0), mid - 3.66] },
      { label: `${name} goal, near post`, pitch: [x(0), mid + 3.66] },
      { label: `${name} arc meets the box, far side`, pitch: [x(16.5), mid - arcY] },
      { label: `${name} arc meets the box, near side`, pitch: [x(16.5), mid + arcY] },
    );
  }
  return out;
})();

// ---------- starting views ----------

export const STARTING_VIEWS = ["centre-circle", "left-box", "right-box", "left-goal-area", "right-goal-area", "whole-pitch"] as const;
export type StartingView = (typeof STARTING_VIEWS)[number];

export const STARTING_VIEW_LABEL: Record<StartingView, string> = {
  "centre-circle": "Centre circle",
  "left-box": "Left box",
  "right-box": "Right box",
  "left-goal-area": "Left goal area",
  "right-goal-area": "Right goal area",
  "whole-pitch": "Whole pitch",
};

/** The main broadcast camera: level with the halfway line, high in the stand behind the near touchline. */
const MAIN_CAMERA: Vec3 = [PITCH_LENGTH / 2, PITCH_WIDTH + 36, 22];

const VIEW_TARGET: Record<StartingView, { target: Vec2; fov: number }> = {
  "centre-circle": { target: [PITCH_LENGTH / 2, PITCH_WIDTH / 2], fov: 18 },
  "left-box": { target: [10, PITCH_WIDTH / 2], fov: 17 },
  "right-box": { target: [PITCH_LENGTH - 10, PITCH_WIDTH / 2], fov: 17 },
  "left-goal-area": { target: [4, PITCH_WIDTH / 2], fov: 9 },
  "right-goal-area": { target: [PITCH_LENGTH - 4, PITCH_WIDTH / 2], fov: 9 },
  "whole-pitch": { target: [PITCH_LENGTH / 2, PITCH_WIDTH / 2 - 4], fov: 40 },
};

/** The main camera looking at a starting view's part of the pitch. */
export const startingCamera = (view: StartingView, aspect: number): PitchCamera => {
  const { target, fov } = VIEW_TARGET[view];
  const direction = norm(sub([target[0], target[1], 0], MAIN_CAMERA));
  return {
    position: [...MAIN_CAMERA],
    pan: deg(Math.atan2(direction[0], -direction[1])),
    tilt: deg(Math.asin(-direction[2])),
    roll: 0,
    fov,
    aspect,
  };
};

// ---------- to and from the stored four points ----------

const round = (value: number, places: number) => {
  const k = 10 ** places;
  const out = Math.round(value * k) / k;
  return Object.is(out, -0) ? 0 : out;
};

const roundCamera = (camera: PitchCamera): PitchCamera => {
  const out: PitchCamera = {
    position: [round(camera.position[0], 3), round(camera.position[1], 3), round(camera.position[2], 3)],
    pan: round(wrap(camera.pan), 4),
    tilt: round(camera.tilt, 4),
    roll: round(camera.roll, 4),
    fov: round(camera.fov, 4),
    aspect: round(camera.aspect, 4),
  };
  if (camera.offset !== undefined && (camera.offset[0] !== 0 || camera.offset[1] !== 0)) out.offset = [round(camera.offset[0], 6), round(camera.offset[1], 6)];
  return out;
};

/** True when a camera is inside every limit. */
export const cameraInLimits = (camera: PitchCamera): boolean => {
  const within = (value: number, [min, max]: readonly [number, number]) => Number.isFinite(value) && value >= min && value <= max;
  return (
    within(camera.position[0], CAMERA_LIMITS.x) &&
    within(camera.position[1], CAMERA_LIMITS.y) &&
    within(camera.position[2], CAMERA_LIMITS.height) &&
    within(camera.pan, CAMERA_LIMITS.pan) &&
    within(camera.tilt, CAMERA_LIMITS.tilt) &&
    within(camera.roll, CAMERA_LIMITS.roll) &&
    within(camera.fov, CAMERA_LIMITS.fov) &&
    within(camera.aspect, CAMERA_LIMITS.aspect) &&
    (camera.offset === undefined || (within(camera.offset[0], CAMERA_LIMITS.offset) && within(camera.offset[1], CAMERA_LIMITS.offset)))
  );
};

/** The validator's range for stored pitch points (the pitch and 20 m of run-off). */
const STORABLE = { x: [-20, PITCH_LENGTH + 20], y: [-20, PITCH_WIDTH + 20] } as const;
const MARGIN = 0.5;

/**
 * A picture position is usable as a stored point when the camera sees the
 * grass there, inside the storable area (with half a metre to spare).
 */
const usableAt = (camera: PitchCamera, image: Vec2): Vec2 | null => {
  const ground = cameraGround(camera, image);
  if (ground === null) return null;
  const inside =
    ground[0] >= STORABLE.x[0] + MARGIN && ground[0] <= STORABLE.x[1] - MARGIN && ground[1] >= STORABLE.y[0] + MARGIN && ground[1] <= STORABLE.y[1] - MARGIN;
  return inside ? ground : null;
};

/**
 * Four pitch points the camera sees well inside the frame, as a stored
 * calibration (preset "camera", the camera kept beside them); null when the
 * camera sees too little of the pitch to store. Any four points of a
 * camera give the same homography; large, well-spread ones keep the
 * rounding of the stored numbers from mattering.
 */
export const calibrationFromCamera = (camera: PitchCamera, at?: number): PitchCalibration | null => {
  if (!cameraInLimits(limitCamera(camera))) return null;
  const rounded = roundCamera(limitCamera(camera));
  if (!cameraInLimits(rounded)) return null;
  const inset = 0.1;
  const corners: Vec2[] = [
    [inset, inset],
    [1 - inset, inset],
    [1 - inset, 1 - inset],
    [inset, 1 - inset],
  ];
  // An interior point that sees the storable pitch: from the lower middle outwards.
  let centre: Vec2 | null = null;
  search: for (const v of [0.7, 0.6, 0.8, 0.5, 0.9, 0.4, 0.3, 0.2, 0.1]) {
    for (const u of [0.5, 0.35, 0.65, 0.2, 0.8, 0.1, 0.9]) {
      if (usableAt(rounded, [u, v]) !== null) {
        centre = [u, v];
        break search;
      }
    }
  }
  if (centre === null) return null;
  const c = centre;
  const along = (corner: Vec2, s: number): Vec2 => [c[0] + (corner[0] - c[0]) * s, c[1] + (corner[1] - c[1]) * s];
  // How far towards each corner the usable area reaches (it is convex: the frame and the storable pitch seen through a camera both are).
  const reach = corners.map((corner) => {
    if (usableAt(rounded, corner) !== null) return 1;
    let lo = 0;
    let hi = 1;
    for (let step = 0; step < 30; step += 1) {
      const mid = (lo + hi) / 2;
      if (usableAt(rounded, along(corner, mid)) !== null) lo = mid;
      else hi = mid;
    }
    return lo * 0.98;
  });
  const build = (shares: number[]): PitchCalibration | null => {
    const points = corners.map((corner, index) => {
      const image = along(corner, shares[index]!);
      const ground = usableAt(rounded, image);
      return ground === null ? null : { image: [round(image[0], 6), round(image[1], 6)] as Vec2, pitch: [round(ground[0], 4), round(ground[1], 4)] as Vec2 };
    });
    if (points.some((point) => point === null)) return null;
    const calibration: PitchCalibration = { preset: "camera", points: points as PitchCalibration["points"], camera: rounded };
    if (at !== undefined) calibration.at = at;
    return calibrationProblem(calibration) === null ? calibration : null;
  };
  // Each corner as far out as it reaches; the same share for all (a shrunken rectangle, always convex) when that shape folds.
  return build(reach) ?? build(reach.map(() => Math.min(...reach)));
};

/** How far apart two mappings put the grass of the frame: the largest gap, in picture heights, over a grid of the picture. */
export const mappingGap = (a: Mat3, b: Mat3, aspect: number): number => {
  const aInverse = invert(a);
  if (aInverse === null) return Infinity;
  let worst = 0;
  for (let gy = 0; gy <= 8; gy += 1) {
    for (let gx = 0; gx <= 8; gx += 1) {
      const image: Vec2 = [0.04 + (gx / 8) * 0.92, 0.04 + (gy / 8) * 0.92];
      const ground = project(aInverse, image);
      if (ground === null || Math.hypot(ground[0] - PITCH_LENGTH / 2, ground[1] - PITCH_WIDTH / 2) > 250) continue;
      const other = project(b, ground);
      if (other === null) return Infinity;
      worst = Math.max(worst, Math.hypot((other[0] - image[0]) * aspect, other[1] - image[1]));
    }
  }
  return worst;
};

/** A camera recovered for a calibration: how far its pitch lies from the calibration's own (picture heights). */
export type CameraFit = { camera: PitchCamera; gap: number; /** The calibration's own stored camera (not a fit). */ stored: boolean };

/** A clip-camera3d pose (world coordinates) as a pitch camera. */
const fromPose = (pose: CameraPose, aspect: number): PitchCamera => {
  const toPitchDir = (v: Vec3): Vec3 => [v[0], v[2], v[1]];
  const forward = toPitchDir(rotate(pose.quaternion, [0, 0, -1]));
  const right = toPitchDir(rotate(pose.quaternion, [1, 0, 0]));
  const pan = deg(Math.atan2(forward[0], -forward[1]));
  const tilt = deg(Math.asin(Math.max(-1, Math.min(1, -forward[2]))));
  const right0: Vec3 = [Math.cos(rad(pan)), Math.sin(rad(pan)), 0];
  const up0 = cross(forward, right0);
  const roll = deg(Math.atan2(dot(right, up0), dot(right, right0)));
  const camera: PitchCamera = {
    position: [pose.position[0] + PITCH_LENGTH / 2, pose.position[2] + PITCH_WIDTH / 2, pose.position[1]],
    pan,
    tilt,
    roll,
    fov: pose.fov,
    aspect,
  };
  if (pose.offset !== undefined) camera.offset = [pose.offset[0], pose.offset[1]];
  return camera;
};

const fitCache = new WeakMap<object, Map<number, CameraFit | null>>();

/** How close a stored camera must reproduce its own points to be trusted (picture heights; ~0.7 px at 720 lines). */
const TRUSTED = 1e-3;

/**
 * The camera of a calibration: the stored one when it still reproduces the
 * stored points on a picture this shape, else one fitted to the points'
 * homography (an older four-point calibration, or one edited by hand).
 * Null when no camera fits. Cached per calibration object and aspect.
 */
export const cameraFromCalibration = (calibration: PitchCalibration, aspect: number): CameraFit | null => {
  const key = round(aspect, 4);
  let byAspect = fitCache.get(calibration);
  if (byAspect === undefined) {
    byAspect = new Map();
    fitCache.set(calibration, byAspect);
  }
  if (byAspect.has(key)) return byAspect.get(key)!;
  const fit = computeFit(calibration, aspect);
  byAspect.set(key, fit);
  return fit;
};

const computeFit = (calibration: PitchCalibration, aspect: number): CameraFit | null => {
  const stored = calibration.camera;
  if (stored !== undefined && Math.abs(stored.aspect - aspect) < 1e-3 && cameraInLimits(stored)) {
    const gap = Math.max(
      ...calibration.points.map((point) => {
        const seen = cameraProject(stored, point.pitch);
        return seen === null ? Infinity : Math.hypot((seen[0] - point.image[0]) * aspect, seen[1] - point.image[1]);
      }),
    );
    if (gap < TRUSTED) return { camera: { ...stored, aspect }, gap, stored: true };
  }
  const mapping = pitchMapping(calibration);
  if (mapping === null) return null;
  const pose = poseFromHomography(mapping.toImage, aspect);
  if (pose === null) return null;
  const camera = limitCamera(fromPose(pose, aspect));
  if (!cameraInLimits(camera)) return null;
  return { camera, gap: mappingGap(mapping.toImage, cameraHomography(camera), aspect), stored: false };
};
