/**
 * Camera geometry for 3D moments (ticket scl-99s.2): the broadcast camera
 * recovered from a frame's pitch homography, the analysis camera orbiting a
 * point of the pitch, and the flight between them. Pure math, no three.js:
 * the 3D view (src/scene3d/) turns a pose into a three.js camera.
 *
 * World coordinates (the 3D scene's, three.js convention): metres, X along
 * the pitch's length with 0 at the halfway line (pitch x - 52.5), Y up, Z
 * across with 0 at the middle and positive towards the NEAR touchline
 * (pitch y - 34).
 *
 * The broadcast pose: a homography H maps pitch metres (X, Y, 1) to the
 * picture. With square pixels and the principal point in the middle of the
 * picture, H = s K [r1 r2 t] with K = diag(f, f, 1) (f in picture heights).
 * The rotation's columns r1, r2 must be orthogonal and of equal length,
 * which gives two estimates of f; the better conditioned one is used, a
 * 20° field of view when neither is usable. Then r1, r2, t follow, r3 =
 * r1 x r2, and the camera sits at -R^T t.
 *
 * A homography from four hand-placed points (or carried by camera motion)
 * is rarely exactly such a camera, so that closed form is only the start:
 * the pose, focal length and optical centre are then fitted by least
 * squares (Levenberg-Marquardt) so the 3D pitch lands where the homography
 * puts it across the whole visible picture.
 */

import { applyEase, type CameraRect } from "./clip-edit.js";
import { multiply, PITCH_LENGTH, PITCH_WIDTH, type Mat3, type Vec2 } from "./clip-pitch.js";

export type Vec3 = [number, number, number];
/** x, y, z, w. */
export type Quat = [number, number, number, number];

/**
 * A camera: where it is, how it is turned (three.js convention: looks down its -Z, Y up), its vertical field
 * of view in degrees, and where its optical centre sits off the middle of the picture (`offset`, in picture
 * heights, x right and y down; [0, 0] when left out). A broadcast camera recovered from a hand-placed
 * calibration needs the offset to lie exactly on the picture's lines.
 */
export type CameraPose = { position: Vec3; quaternion: Quat; fov: number; offset?: Vec2 };

export const HALF_LENGTH = PITCH_LENGTH / 2;
export const HALF_WIDTH = PITCH_WIDTH / 2;

/** Pitch metres (and a height) to world coordinates. */
export const pitchToWorld = ([x, y]: Vec2, height = 0): Vec3 => [x - HALF_LENGTH, height, y - HALF_WIDTH];
export const worldToPitch = ([x, , z]: Vec3): Vec2 => [x + HALF_LENGTH, z + HALF_WIDTH];

const DEFAULT_FOV = 20;
export const ANALYSIS_FOV = 34;

// ---------- small vector math ----------

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const length = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const normalize = (a: Vec3): Vec3 => {
  const l = length(a);
  return l > 1e-12 ? scale(a, 1 / l) : [0, 0, 0];
};

/** The quaternion of a rotation whose columns are the camera's right, up and back axes. */
const quatFromBasis = (right: Vec3, up: Vec3, back: Vec3): Quat => {
  const [m11, m21, m31] = right;
  const [m12, m22, m32] = up;
  const [m13, m23, m33] = back;
  const trace = m11 + m22 + m33;
  let q: Quat;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    q = [(m32 - m23) * s, (m13 - m31) * s, (m21 - m12) * s, 0.25 / s];
  } else if (m11 > m22 && m11 > m33) {
    const s = 2 * Math.sqrt(1 + m11 - m22 - m33);
    q = [0.25 * s, (m12 + m21) / s, (m13 + m31) / s, (m32 - m23) / s];
  } else if (m22 > m33) {
    const s = 2 * Math.sqrt(1 + m22 - m11 - m33);
    q = [(m12 + m21) / s, 0.25 * s, (m23 + m32) / s, (m13 - m31) / s];
  } else {
    const s = 2 * Math.sqrt(1 + m33 - m11 - m22);
    q = [(m13 + m31) / s, (m23 + m32) / s, 0.25 * s, (m21 - m12) / s];
  }
  const l = Math.hypot(...q);
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
};

/** Rotates a vector by a quaternion. */
export const rotate = ([x, y, z, w]: Quat, v: Vec3): Vec3 => {
  const u: Vec3 = [x, y, z];
  const t = scale(cross(u, v), 2);
  return [v[0] + w * t[0] + (u[1] * t[2] - u[2] * t[1]), v[1] + w * t[1] + (u[2] * t[0] - u[0] * t[2]), v[2] + w * t[2] + (u[0] * t[1] - u[1] * t[0])];
};

const slerp = (a: Quat, b: Quat, p: number): Quat => {
  let cos = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  let end = b;
  if (cos < 0) {
    cos = -cos;
    end = [-b[0], -b[1], -b[2], -b[3]];
  }
  if (cos > 0.9995) {
    const q: Quat = [a[0] + (end[0] - a[0]) * p, a[1] + (end[1] - a[1]) * p, a[2] + (end[2] - a[2]) * p, a[3] + (end[3] - a[3]) * p];
    const l = Math.hypot(...q);
    return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
  }
  const angle = Math.acos(cos);
  const sa = Math.sin(angle);
  const wa = Math.sin((1 - p) * angle) / sa;
  const wb = Math.sin(p * angle) / sa;
  return [a[0] * wa + end[0] * wb, a[1] * wa + end[1] * wb, a[2] * wa + end[2] * wb, a[3] * wa + end[3] * wb];
};

/** A camera at `position` looking at `target`, world Y up. */
export const lookAt = (position: Vec3, target: Vec3, fov: number): CameraPose => {
  const back = normalize(sub(position, target));
  let right = cross([0, 1, 0], back);
  if (length(right) < 1e-6) right = [1, 0, 0];
  right = normalize(right);
  const up = cross(back, right);
  return { position, quaternion: quatFromBasis(right, up, back), fov };
};

// ---------- the broadcast camera ----------

/**
 * The camera that sees the pitch through `toImage` (pitch metres -> the
 * picture's normalised units), for a picture `aspect` (width / height)
 * wide. `view`: the part of the picture that is shown (a clip edit's zoom
 * rectangle), whose top-left and size are in picture units; the whole
 * picture by default. Null when the homography is degenerate.
 */
const closedFormPose = (toImage: Mat3, aspect: number, view: CameraRect): CameraPose | null => {
  // Picture units -> centred units of the shown picture's height: x in [-aspect/2, aspect/2], y in [-1/2, 1/2], y down.
  const shown: Mat3 = [aspect / view.w, 0, -aspect * (view.x / view.w) - aspect / 2, 0, 1 / view.h, -(view.y / view.h) - 0.5, 0, 0, 1];
  const g = multiply(shown, toImage);
  const h1: Vec3 = [g[0], g[3], g[6]];
  const h2: Vec3 = [g[1], g[4], g[7]];
  const h3: Vec3 = [g[2], g[5], g[8]];
  // Two estimates of f^2, each with how well its denominator is conditioned.
  const estimates: { f2: number; weight: number }[] = [];
  const orthDen = h1[2] * h2[2];
  if (Math.abs(orthDen) > 1e-14) estimates.push({ f2: -(h1[0] * h2[0] + h1[1] * h2[1]) / orthDen, weight: Math.abs(orthDen) });
  const normDen = h1[2] * h1[2] - h2[2] * h2[2];
  if (Math.abs(normDen) > 1e-14) estimates.push({ f2: -(h1[0] * h1[0] + h1[1] * h1[1] - h2[0] * h2[0] - h2[1] * h2[1]) / normDen, weight: Math.abs(normDen) });
  // f between ~90° and ~1.5° of vertical field of view.
  const usable = estimates.filter((estimate) => Number.isFinite(estimate.f2) && estimate.f2 > 0.25 && estimate.f2 < 1600).sort((a, b) => b.weight - a.weight);
  const f = usable.length > 0 ? Math.sqrt(usable[0]!.f2) : 0.5 / Math.tan(((DEFAULT_FOV / 2) * Math.PI) / 180);

  const kinv = (v: Vec3): Vec3 => [v[0] / f, v[1] / f, v[2]];
  const a = kinv(h1);
  const b = kinv(h2);
  let lambda = 2 / (length(a) + length(b));
  if (!Number.isFinite(lambda)) return null;
  let t = scale(kinv(h3), lambda);
  // The pitch must lie in front of the camera.
  if (t[2] < 0) {
    lambda = -lambda;
    t = scale(t, -1);
  }
  const r1 = normalize(scale(a, lambda));
  const r2 = normalize(sub(scale(b, lambda), scale(r1, dot(r1, scale(b, lambda)))));
  const r3 = cross(r1, r2);
  // R maps pitch-frame vectors (X along, Y towards the near side, Z = X x Y = down) into the camera (x right, y down, z forward).
  // Its rows are the camera's axes written in the pitch frame.
  const rows: [Vec3, Vec3, Vec3] = [
    [r1[0], r2[0], r3[0]],
    [r1[1], r2[1], r3[1]],
    [r1[2], r2[2], r3[2]],
  ];
  // Camera centre in the pitch frame: -R^T t.
  const centre: Vec3 = [
    -(rows[0][0] * t[0] + rows[1][0] * t[1] + rows[2][0] * t[2]),
    -(rows[0][1] * t[0] + rows[1][1] * t[1] + rows[2][1] * t[2]),
    -(rows[0][2] * t[0] + rows[1][2] * t[1] + rows[2][2] * t[2]),
  ];
  // Pitch frame (x, y, z down) -> world (x, up, z).
  const toWorldDir = (v: Vec3): Vec3 => [v[0], -v[2], v[1]];
  const position: Vec3 = [centre[0] - HALF_LENGTH, -centre[2], centre[1] - HALF_WIDTH];
  if (!position.every(Number.isFinite) || position[1] <= 0) return null;
  const right = normalize(toWorldDir(rows[0]));
  const up = normalize(scale(toWorldDir(rows[1]), -1));
  const back = normalize(scale(toWorldDir(rows[2]), -1));
  const fov = (2 * Math.atan(0.5 / f) * 180) / Math.PI;
  return { position, quaternion: quatFromBasis(right, up, back), fov };
};

const quatMultiply = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

const quatFromRotationVector = (v: Vec3): Quat => {
  const angle = length(v);
  if (angle < 1e-12) return [v[0] / 2, v[1] / 2, v[2] / 2, 1];
  const s = Math.sin(angle / 2) / angle;
  return [v[0] * s, v[1] * s, v[2] * s, Math.cos(angle / 2)];
};

/** Solves the small dense system a x = b (Gaussian elimination, partial pivoting); null when singular. */
const solveDense = (a: number[][], b: number[]): number[] | null => {
  const n = b.length;
  const m = a.map((row, index) => [...row, b[index]!]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) if (Math.abs(m[row]![col]!) > Math.abs(m[pivot]![col]!)) pivot = row;
    if (Math.abs(m[pivot]![col]!) < 1e-14) return null;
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

/** Applies a homography to a point; null on or behind the horizon. */
const applyH = (m: Mat3, [x, y]: Vec2): Vec2 | null => {
  const w = m[6] * x + m[7] * y + m[8];
  if (!(w > 1e-9)) return null;
  return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
};

const invert3 = (m: Mat3): Mat3 | null => {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) return null;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
};

/**
 * The camera that sees the pitch through `toImage` (pitch metres -> the
 * picture's normalised units), for a picture `aspect` (width / height)
 * wide. `view`: the part of the picture that is shown (a clip edit's zoom
 * rectangle), whose top-left and size are in picture units; the whole
 * picture by default. Null when the homography is degenerate or shows no
 * ground.
 */
export const poseFromHomography = (toImage: Mat3, aspect: number, view: CameraRect = { x: 0, y: 0, w: 1, h: 1 }): CameraPose | null => {
  const toPitch = invert3(toImage);
  if (toPitch === null) return null;
  // The fit's targets: a grid over the shown picture, each point on the ground and where it must appear.
  const targets: { ground: Vec3; at: Vec2 }[] = [];
  for (let gy = 0; gy <= 6; gy += 1) {
    for (let gx = 0; gx <= 6; gx += 1) {
      const shown: Vec2 = [0.04 + (gx / 6) * 0.92, 0.04 + (gy / 6) * 0.92];
      const picture: Vec2 = [view.x + shown[0] * view.w, view.y + shown[1] * view.h];
      const ground = applyH(toPitch, picture);
      // Ground points beyond ~250 m are the horizon's noise, not the pitch.
      if (ground === null || Math.hypot(ground[0] - HALF_LENGTH, ground[1] - HALF_WIDTH) > 250) continue;
      targets.push({ ground: pitchToWorld(ground), at: shown });
    }
  }
  if (targets.length < 8) return null;
  const start = closedFormPose(toImage, aspect, view) ?? fallbackPose(targets.map((target) => worldToPitch(target.ground)));

  // Parameters: position (3), rotation vector applied to the start (3), log of f, optical centre (2).
  const f0 = 0.5 / Math.tan(((start.fov / 2) * Math.PI) / 180);
  const poseOf = (p: readonly number[]): CameraPose => ({
    position: [p[0]!, p[1]!, p[2]!],
    quaternion: quatMultiply(start.quaternion, quatFromRotationVector([p[3]!, p[4]!, p[5]!])),
    fov: (2 * Math.atan(0.5 / Math.exp(p[6]!)) * 180) / Math.PI,
    offset: [p[7]!, p[8]!],
  });
  const residuals = (p: readonly number[]): number[] | null => {
    const pose = poseOf(p);
    const out: number[] = [];
    for (const target of targets) {
      const at = projectPoint(pose, aspect, target.ground);
      if (at === null) return null;
      out.push((at[0] - target.at[0]) * aspect, at[1] - target.at[1]);
    }
    return out;
  };
  const cost = (r: readonly number[]): number => r.reduce((sum, value) => sum + value * value, 0);
  let params = [...start.position, 0, 0, 0, Math.log(f0), 0, 0];
  let current = residuals(params);
  if (current === null) return start;
  let lambda = 1e-3;
  for (let iteration = 0; iteration < 60; iteration += 1) {
    const steps = [0.05, 0.05, 0.05, 1e-4, 1e-4, 1e-4, 1e-4, 1e-4, 1e-4];
    const jacobian: number[][] = [];
    for (let k = 0; k < params.length; k += 1) {
      const moved = [...params];
      moved[k]! += steps[k]!;
      const r = residuals(moved);
      if (r === null) return poseOf(params);
      jacobian.push(r.map((value, index) => (value - current![index]!) / steps[k]!));
    }
    const n = params.length;
    const jtj = Array.from({ length: n }, (_, a) => Array.from({ length: n }, (_, b) => jacobian[a]!.reduce((sum, value, index) => sum + value * jacobian[b]![index]!, 0)));
    const jtr = Array.from({ length: n }, (_, a) => -jacobian[a]!.reduce((sum, value, index) => sum + value * current![index]!, 0));
    let improved = false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const damped = jtj.map((row, a) => row.map((value, b) => (a === b ? value * (1 + lambda) + 1e-12 : value)));
      const delta = solveDense(damped, jtr);
      if (delta === null) break;
      const next = params.map((value, index) => value + delta[index]!);
      const r = next[1]! > 0.5 ? residuals(next) : null;
      if (r !== null && cost(r) < cost(current)) {
        params = next;
        current = r;
        lambda = Math.max(1e-7, lambda / 3);
        improved = true;
        break;
      }
      lambda *= 4;
    }
    if (!improved || cost(current) < 1e-12) break;
  }
  return poseOf(params);
};

/** A plausible broadcast camera looking at the middle of some ground points: the fit's start when the closed form fails. */
const fallbackPose = (ground: Vec2[]): CameraPose => {
  const cx = ground.reduce((sum, point) => sum + point[0], 0) / ground.length;
  const cy = ground.reduce((sum, point) => sum + point[1], 0) / ground.length;
  return lookAt(pitchToWorld([cx, cy + 60], 20), pitchToWorld([cx, cy]), DEFAULT_FOV);
};

/** Where on the pitch (metres) a camera's line of sight meets the ground; null when it looks above the horizon. */
export const groundTarget = (pose: CameraPose): Vec2 | null => {
  const forward = rotate(pose.quaternion, [0, 0, -1]);
  if (forward[1] >= -1e-3) return null;
  const s = -pose.position[1] / forward[1];
  return worldToPitch([pose.position[0] + forward[0] * s, 0, pose.position[2] + forward[2] * s]);
};

/** The horizontal direction (world, unit) of a camera's right axis: the plane stick figures are drawn on faces this camera. */
export const groundRight = (pose: CameraPose): Vec3 => {
  const right = rotate(pose.quaternion, [1, 0, 0]);
  const flat = normalize([right[0], 0, right[2]]);
  return length(flat) > 0 ? flat : [1, 0, 0];
};

// ---------- the analysis camera ----------

export type Orbit = { target: Vec2; distance: number; height: number; angle: number };

/** The analysis camera: `distance` metres from `target` along the ground, `height` up, from `angle` degrees (0 = from the near touchline side, positive turning towards the right goal). */
export const poseFromOrbit = (orbit: Orbit, fov = ANALYSIS_FOV): CameraPose => {
  const a = (orbit.angle * Math.PI) / 180;
  const position = pitchToWorld([orbit.target[0] + Math.sin(a) * orbit.distance, orbit.target[1] + Math.cos(a) * orbit.distance], orbit.height);
  return lookAt(position, pitchToWorld(orbit.target, 0), fov);
};

/** The orbit angle (degrees) from which a camera at `position` sees `target`. */
export const orbitAngleOf = (position: Vec3, target: Vec2): number => {
  const at = worldToPitch(position);
  return (Math.atan2(at[0] - target[0], at[1] - target[1]) * 180) / Math.PI;
};

/**
 * Whether a recovered broadcast camera is a camera a broadcast could have
 * filmed with. A homography that is not quite a pinhole (an older hand
 * calibration, a camera carried across a cut) can still be matched on the
 * ground by an absurd camera: a lens wider than a fisheye with its optical
 * centre far off the picture (measured: a 142° lens 36 m up looking almost
 * level, optical centre 1.4 picture heights left). The grass then lands
 * right but anything standing up - the players - collapses into streaks.
 * Such a pose must never be used as the broadcast camera.
 */
export const plausibleBroadcast = (pose: CameraPose): boolean => {
  if (!pose.position.every(Number.isFinite) || !pose.quaternion.every(Number.isFinite)) return false;
  if (!(pose.fov >= 1 && pose.fov <= 75)) return false;
  if (pose.position[1] < 1) return false;
  const f = 0.5 / Math.tan(((pose.fov / 2) * Math.PI) / 180);
  const [ox, oy] = pose.offset ?? [0, 0];
  // The optical axis at most 45° away from the picture's middle.
  return Math.hypot(ox, oy) <= f;
};

/** A camera as an orbit round the ground point its optical axis meets: the shape every camera move interpolates in. */
export type OrbitView = Orbit & { fov: number };

/** The orbit a camera sits on (its optical axis's ground point as the target), or null when that axis misses the ground within 600 m. */
export const orbitOfPose = (pose: CameraPose): OrbitView | null => {
  const forward = rotate(pose.quaternion, [0, 0, -1]);
  if (forward[1] >= -1e-4) return null;
  const s = -pose.position[1] / forward[1];
  const hit: Vec3 = [pose.position[0] + forward[0] * s, 0, pose.position[2] + forward[2] * s];
  const distance = Math.hypot(hit[0] - pose.position[0], hit[2] - pose.position[2]);
  if (!(distance <= 600) || distance < 1e-3) return null;
  const target = worldToPitch(hit);
  return { target, distance, height: pose.position[1], angle: orbitAngleOf(pose.position, target), fov: pose.fov };
};

const quatInverse = ([x, y, z, w]: Quat): Quat => [-x, -y, -z, w];

/** The shortest turn (degrees) from angle a to angle b. */
export const angleDelta = (a: number, b: number): number => ((((b - a + 180) % 360) + 360) % 360) - 180;

/**
 * Moves from one camera to another in orbit space (ticket scl-7rb.1): the
 * ground point looked at, the distance to it (in log space, so a push-in
 * slows as it closes), the height, the orbit angle (the short way round)
 * and the field of view all glide together, so whatever both cameras look
 * at stays in the middle of the picture through the whole move. `p` is
 * already eased. Both ends are exact: a camera's roll and optical centre
 * (a fitted broadcast camera has both) are carried as a small correction
 * that blends from one end's to the other's. Falls back to `blendPose` when
 * either camera looks above the horizon.
 */
export const orbitBlend = (from: CameraPose, to: CameraPose, p: number): CameraPose => {
  if (p <= 0) return from;
  if (p >= 1) return to;
  const a = orbitOfPose(from);
  const b = orbitOfPose(to);
  if (a === null || b === null) return blendPose(from, to, p);
  const orbit: OrbitView = {
    target: [a.target[0] + (b.target[0] - a.target[0]) * p, a.target[1] + (b.target[1] - a.target[1]) * p],
    distance: Math.exp(Math.log(a.distance) + (Math.log(b.distance) - Math.log(a.distance)) * p),
    height: a.height + (b.height - a.height) * p,
    angle: a.angle + angleDelta(a.angle, b.angle) * p,
    fov: a.fov + (b.fov - a.fov) * p,
  };
  const base = poseFromOrbit(orbit, orbit.fov);
  const fix = (pose: CameraPose, view: OrbitView): Quat => quatMultiply(quatInverse(poseFromOrbit(view, view.fov).quaternion), pose.quaternion);
  return {
    position: base.position,
    quaternion: quatMultiply(base.quaternion, slerp(fix(from, a), fix(to, b), p)),
    fov: orbit.fov,
    offset: [(from.offset?.[0] ?? 0) * (1 - p) + (to.offset?.[0] ?? 0) * p, (from.offset?.[1] ?? 0) * (1 - p) + (to.offset?.[1] ?? 0) * p],
  };
};

/** Glides from one camera to another: position along a gentle arc (it rises mid-flight), rotation slerped, field of view blended. */
export const blendPose = (from: CameraPose, to: CameraPose, p: number): CameraPose => {
  const e = applyEase("linear", p);
  const lift = Math.sin(Math.PI * e) * 0.12 * length(sub(to.position, from.position));
  return {
    position: [
      from.position[0] + (to.position[0] - from.position[0]) * e,
      from.position[1] + (to.position[1] - from.position[1]) * e + lift,
      from.position[2] + (to.position[2] - from.position[2]) * e,
    ],
    quaternion: slerp(from.quaternion, to.quaternion, e),
    fov: from.fov + (to.fov - from.fov) * e,
    offset: [((from.offset?.[0] ?? 0) * (1 - e)) + (to.offset?.[0] ?? 0) * e, ((from.offset?.[1] ?? 0) * (1 - e)) + (to.offset?.[1] ?? 0) * e],
  };
};

/** A window of a picture: top-left and size as fractions of the picture (a cropped format's frame). */
export type PictureWindow = { x: number; y: number; w: number; h: number };

/**
 * The camera that shows exactly `window` of what `pose` shows in a picture
 * `aspect` wide (ticket scl-7rb.21): the same position and turn, a narrower
 * field of view and its optical centre moved, so a picture drawn at the
 * window's own ratio through it is that window of the wider one, at native
 * resolution. A whole-picture window answers the pose unchanged.
 */
export const windowPose = (pose: CameraPose, aspect: number, window: PictureWindow): CameraPose => {
  if (window.x === 0 && window.y === 0 && window.w === 1 && window.h === 1) return pose;
  const f = 0.5 / Math.tan(((pose.fov / 2) * Math.PI) / 180) / window.h;
  const [ox, oy] = pose.offset ?? [0, 0];
  const cx = window.x + window.w / 2;
  const cy = window.y + window.h / 2;
  return { ...pose, fov: (2 * Math.atan(0.5 / f) * 180) / Math.PI, offset: [(ox - (cx - 0.5) * aspect) / window.h, (oy + 0.5 - cy) / window.h] };
};

/** Projects a world point through a pose into picture units of a picture `aspect` wide ([0,0] top-left, [1,1] bottom-right); null behind the camera. */
export const projectPoint = (pose: CameraPose, aspect: number, point: Vec3): Vec2 | null => {
  const [x, y, z, w] = pose.quaternion;
  const inverse: Quat = [-x, -y, -z, w];
  const v = rotate(inverse, sub(point, pose.position));
  if (v[2] >= -1e-6) return null;
  const f = 0.5 / Math.tan(((pose.fov / 2) * Math.PI) / 180);
  const [ox, oy] = pose.offset ?? [0, 0];
  return [0.5 + ((f * v[0]) / -v[2] + ox) / aspect, 0.5 - (f * v[1]) / -v[2] + oy];
};

/**
 * The camera ray through a picture point (the inverse of `projectPoint`): where it starts (the camera) and its
 * direction in world coordinates (not normalised). Picture units of a picture `aspect` wide.
 */
export const pictureRay = (pose: CameraPose, aspect: number, [u, v]: Vec2): { origin: Vec3; direction: Vec3 } => {
  const f = 0.5 / Math.tan(((pose.fov / 2) * Math.PI) / 180);
  const [ox, oy] = pose.offset ?? [0, 0];
  const camera: Vec3 = [((u - 0.5) * aspect - ox) / f, (0.5 + oy - v) / f, -1];
  return { origin: pose.position, direction: rotate(pose.quaternion, camera) };
};
