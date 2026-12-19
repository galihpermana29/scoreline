/**
 * Pitch perspective for clip edits (ticket scl-lvy.8): a four-point
 * calibration maps known pitch markings (metres on a 105 x 68 pitch) to
 * where they sit in the picture (normalised frame units), and the
 * homography between the two planes lets drawings lie flat on the grass -
 * a spotlight ring becomes an ellipse in perspective, a rectangle follows
 * the painted lines, an arrow's curve and head bend with the ground.
 *
 * Pitch coordinates: metres, X along the length from the LEFT goal line
 * (0..105), Y across from the FAR touchline (0 = the touchline furthest
 * from the main camera, 68 = the near one). Only the four calibration
 * points must be real markings; everything else follows from them.
 *
 * Pure functions only: imported by the app (bundler) and the server render
 * (NodeNext), so no DOM and no Node APIs here.
 */

export type Vec2 = [number, number];

/** 3x3 matrix, row major. */
export type Mat3 = [number, number, number, number, number, number, number, number, number];

export const PITCH_LENGTH = 105;
export const PITCH_WIDTH = 68;

export type PitchPoint = { image: Vec2; pitch: Vec2 };

export const PITCH_PRESETS = ["left-box", "right-box", "left-goal-area", "right-goal-area", "custom"] as const;
export type PitchPreset = (typeof PITCH_PRESETS)[number];

export type PitchCalibration = {
  /** Which markings the four points are on (the editor's names for them); "custom" = any four known points. */
  preset: PitchPreset;
  /** Exactly four: where each known pitch point sits in the picture. */
  points: PitchPoint[];
  /**
   * The source second the points were set at (the frame they match). Optional on the
   * first calibration of a document (older documents have none); required on the others.
   */
  at?: number;
};

const BOX_DEPTH = 16.5;
const BOX_HALF = 20.16;
const GOAL_AREA_DEPTH = 5.5;
const GOAL_AREA_HALF = 9.16;
const MID_Y = PITCH_WIDTH / 2;

/**
 * The four markings of each preset, in the order the editor asks for them,
 * with the image position a fresh calibration starts from (a plausible
 * broadcast view, to be dragged onto the real lines).
 */
export const PRESET_POINTS: Record<Exclude<PitchPreset, "custom">, { label: string; pitch: Vec2; start: Vec2 }[]> = {
  "left-box": [
    { label: "Far goal-line corner", pitch: [0, MID_Y - BOX_HALF], start: [0.12, 0.34] },
    { label: "Far front corner", pitch: [BOX_DEPTH, MID_Y - BOX_HALF], start: [0.42, 0.34] },
    { label: "Near front corner", pitch: [BOX_DEPTH, MID_Y + BOX_HALF], start: [0.58, 0.76] },
    { label: "Near goal-line corner", pitch: [0, MID_Y + BOX_HALF], start: [0.06, 0.76] },
  ],
  "right-box": [
    { label: "Far goal-line corner", pitch: [PITCH_LENGTH, MID_Y - BOX_HALF], start: [0.88, 0.34] },
    { label: "Far front corner", pitch: [PITCH_LENGTH - BOX_DEPTH, MID_Y - BOX_HALF], start: [0.58, 0.34] },
    { label: "Near front corner", pitch: [PITCH_LENGTH - BOX_DEPTH, MID_Y + BOX_HALF], start: [0.42, 0.76] },
    { label: "Near goal-line corner", pitch: [PITCH_LENGTH, MID_Y + BOX_HALF], start: [0.94, 0.76] },
  ],
  "left-goal-area": [
    { label: "Far goal-line corner", pitch: [0, MID_Y - GOAL_AREA_HALF], start: [0.12, 0.42] },
    { label: "Far front corner", pitch: [GOAL_AREA_DEPTH, MID_Y - GOAL_AREA_HALF], start: [0.3, 0.42] },
    { label: "Near front corner", pitch: [GOAL_AREA_DEPTH, MID_Y + GOAL_AREA_HALF], start: [0.3, 0.64] },
    { label: "Near goal-line corner", pitch: [0, MID_Y + GOAL_AREA_HALF], start: [0.08, 0.64] },
  ],
  "right-goal-area": [
    { label: "Far goal-line corner", pitch: [PITCH_LENGTH, MID_Y - GOAL_AREA_HALF], start: [0.88, 0.42] },
    { label: "Far front corner", pitch: [PITCH_LENGTH - GOAL_AREA_DEPTH, MID_Y - GOAL_AREA_HALF], start: [0.7, 0.42] },
    { label: "Near front corner", pitch: [PITCH_LENGTH - GOAL_AREA_DEPTH, MID_Y + GOAL_AREA_HALF], start: [0.7, 0.64] },
    { label: "Near goal-line corner", pitch: [PITCH_LENGTH, MID_Y + GOAL_AREA_HALF], start: [0.92, 0.64] },
  ],
};

export const PRESET_LABEL: Record<PitchPreset, string> = {
  "left-box": "Left penalty box",
  "right-box": "Right penalty box",
  "left-goal-area": "Left goal area",
  "right-goal-area": "Right goal area",
  custom: "Custom points",
};

/** A fresh calibration of a preset, at the preset's starting positions. */
export const starterCalibration = (preset: Exclude<PitchPreset, "custom">): PitchCalibration => ({
  preset,
  points: PRESET_POINTS[preset].map(({ pitch, start }) => ({ image: [start[0], start[1]], pitch: [pitch[0], pitch[1]] })),
});

/** The marking names of a calibration's points (custom points are numbered). */
export const pointLabels = (calibration: PitchCalibration): string[] =>
  calibration.preset === "custom"
    ? calibration.points.map((point, index) => `Point ${index + 1} (${round2(point.pitch[0])} m, ${round2(point.pitch[1])} m)`)
    : PRESET_POINTS[calibration.preset].map((point) => point.label);

const round2 = (value: number): number => Math.round(value * 100) / 100;

// ---------- linear algebra ----------

/** Solves A x = b (n x n, Gaussian elimination with partial pivoting); null when singular. */
const solve = (a: number[][], b: number[]): number[] | null => {
  const n = b.length;
  const m = a.map((row, index) => [...row, b[index]!]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) if (Math.abs(m[row]![col]!) > Math.abs(m[pivot]![col]!)) pivot = row;
    if (Math.abs(m[pivot]![col]!) < 1e-12) return null;
    [m[col], m[pivot]] = [m[pivot]!, m[col]!];
    for (let row = 0; row < n; row += 1) {
      if (row === col) continue;
      const factor = m[row]![col]! / m[col]![col]!;
      if (factor === 0) continue;
      for (let k = col; k <= n; k += 1) m[row]![k]! -= factor * m[col]![k]!;
    }
  }
  return m.map((row, index) => row[n]! / row[index]!);
};

/** The homography taking each `from` point to its `to` point (4 pairs); null when degenerate. */
export const homography = (from: readonly Vec2[], to: readonly Vec2[]): Mat3 | null => {
  if (from.length !== 4 || to.length !== 4) return null;
  // Normalise both point sets for numerical stability (metres vs 0..1).
  const norm = (points: readonly Vec2[]): Mat3 => {
    const cx = points.reduce((sum, [x]) => sum + x, 0) / points.length;
    const cy = points.reduce((sum, [, y]) => sum + y, 0) / points.length;
    const spread = points.reduce((sum, [x, y]) => sum + Math.hypot(x - cx, y - cy), 0) / points.length || 1;
    const s = Math.SQRT2 / spread;
    return [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1];
  };
  const tFrom = norm(from);
  const tTo = norm(to);
  const a: number[][] = [];
  const b: number[] = [];
  for (let index = 0; index < 4; index += 1) {
    const [x, y] = applyAffine(tFrom, from[index]!);
    const [u, v] = applyAffine(tTo, to[index]!);
    a.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    a.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solve(a, b);
  if (h === null || h.some((value) => !Number.isFinite(value))) return null;
  const core: Mat3 = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!, 1];
  const inverseTo = invert(tTo);
  if (inverseTo === null) return null;
  return multiply(multiply(inverseTo, core), tFrom);
};

const applyAffine = (m: Mat3, [x, y]: Vec2): Vec2 => [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]];

export const multiply = (a: Mat3, b: Mat3): Mat3 => {
  const out = new Array<number>(9).fill(0);
  for (let row = 0; row < 3; row += 1)
    for (let col = 0; col < 3; col += 1)
      for (let k = 0; k < 3; k += 1) out[row * 3 + col]! += a[row * 3 + k]! * b[k * 3 + col]!;
  return out as Mat3;
};

export const invert = (m: Mat3): Mat3 | null => {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) return null;
  return [
    A / det,
    -(b * i - c * h) / det,
    (b * f - c * e) / det,
    B / det,
    (a * i - c * g) / det,
    -(a * f - c * d) / det,
    C / det,
    -(a * h - b * g) / det,
    (a * e - b * d) / det,
  ];
};

/** Applies a homography; null when the point falls on or behind the horizon (w <= 0). */
export const project = (m: Mat3, [x, y]: Vec2): Vec2 | null => {
  const w = m[6] * x + m[7] * y + m[8];
  if (!(w > 1e-9)) return null;
  return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w];
};

// ---------- calibration ----------

export type PitchMapping = {
  /** pitch metres -> image (normalised frame units). */
  toImage: Mat3;
  /** image -> pitch metres. */
  toPitch: Mat3;
};

const cross = (o: Vec2, a: Vec2, b: Vec2): number => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** +1 / -1 for a convex quadrilateral's winding, 0 when it is not convex (or has three points in a line). */
export const quadWinding = (points: readonly Vec2[]): number => {
  if (points.length !== 4) return 0;
  const signs = points.map((point, index) => cross(point, points[(index + 1) % 4]!, points[(index + 2) % 4]!));
  const scale = Math.max(...points.flat().map(Math.abs), 1);
  if (signs.some((value) => Math.abs(value) < 1e-6 * scale * scale)) return 0;
  if (signs.every((value) => value > 0)) return 1;
  if (signs.every((value) => value < 0)) return -1;
  return 0;
};

/**
 * Why a calibration's four points cannot define the pitch plane, or null
 * when they can: both quadrilaterals must be convex, wound the same way
 * (a camera never mirrors the pitch), and the mapping must be solvable.
 */
export const calibrationProblem = (calibration: Pick<PitchCalibration, "points">): string | null => {
  const image = calibration.points.map((point) => point.image);
  const pitch = calibration.points.map((point) => point.pitch);
  const imageWinding = quadWinding(image);
  const pitchWinding = quadWinding(pitch);
  if (pitchWinding === 0) return "the four pitch points must form a convex shape (no three in a line)";
  if (imageWinding === 0) return "the four image points must form a convex shape (no three in a line, no crossing)";
  if (imageWinding !== pitchWinding) return "the image points are in a different order than the pitch points (the shape is mirrored)";
  return pitchMapping(calibration) === null ? "these four points do not define a pitch plane" : null;
};

const mappingCache = new WeakMap<object, PitchMapping | null>();

/** The two homographies of a calibration; null when it is degenerate. Cached per calibration object. */
export const pitchMapping = (calibration: Pick<PitchCalibration, "points">): PitchMapping | null => {
  const cached = mappingCache.get(calibration);
  if (cached !== undefined) return cached;
  const toImage = homography(
    calibration.points.map((point) => point.pitch),
    calibration.points.map((point) => point.image),
  );
  const toPitch = toImage === null ? null : invert(toImage);
  const mapping = toImage === null || toPitch === null ? null : { toImage, toPitch };
  mappingCache.set(calibration, mapping);
  return mapping;
};

// ---------- geometry on the ground ----------

/** Ground metres per frame unit of horizontal picture distance at an image point (for sizing rings and heads). */
export const groundScaleAt = (mapping: PitchMapping, image: Vec2, step = 0.01): number | null => {
  const a = project(mapping.toPitch, image);
  const b = project(mapping.toPitch, [image[0] + step, image[1]]);
  if (a === null || b === null) return null;
  return Math.hypot(b[0] - a[0], b[1] - a[1]) / step;
};

/** A circle on the ground around `center` (metres), as image points; points past the horizon are dropped. */
export const groundCircle = (mapping: PitchMapping, center: Vec2, radius: number, segments = 64): Vec2[] => {
  const out: Vec2[] = [];
  for (let index = 0; index < segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2;
    const point = project(mapping.toImage, [center[0] + Math.cos(angle) * radius, center[1] + Math.sin(angle) * radius]);
    if (point !== null) out.push(point);
  }
  return out;
};

/** An axis-aligned ellipse on the ground inside the box (metres) with corners a and b, as image points. */
export const groundEllipse = (mapping: PitchMapping, a: Vec2, b: Vec2, segments = 72): Vec2[] => {
  const cx = (a[0] + b[0]) / 2;
  const cy = (a[1] + b[1]) / 2;
  const rx = Math.abs(b[0] - a[0]) / 2;
  const ry = Math.abs(b[1] - a[1]) / 2;
  const out: Vec2[] = [];
  for (let index = 0; index < segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2;
    const point = project(mapping.toImage, [cx + Math.cos(angle) * rx, cy + Math.sin(angle) * ry]);
    if (point !== null) out.push(point);
  }
  return out;
};

/** Samples a polyline in metres into image polylines, split where it crosses the horizon. */
export const groundPolyline = (mapping: PitchMapping, points: readonly Vec2[], perSegment = 12): Vec2[][] => {
  const runs: Vec2[][] = [];
  let run: Vec2[] = [];
  const push = (point: Vec2 | null) => {
    if (point === null) {
      if (run.length >= 2) runs.push(run);
      run = [];
      return;
    }
    run.push(point);
  };
  for (let index = 0; index < points.length - 1; index += 1) {
    const [ax, ay] = points[index]!;
    const [bx, by] = points[index + 1]!;
    for (let step = index === 0 ? 0 : 1; step <= perSegment; step += 1) {
      const t = step / perSegment;
      push(project(mapping.toImage, [ax + (bx - ax) * t, ay + (by - ay) * t]));
    }
  }
  if (run.length >= 2) runs.push(run);
  return runs;
};

const arc = (cx: number, cy: number, r: number, from: number, to: number, segments = 48): Vec2[] => {
  const out: Vec2[] = [];
  for (let index = 0; index <= segments; index += 1) {
    const angle = from + ((to - from) * index) / segments;
    out.push([cx + Math.cos(angle) * r, cy + Math.sin(angle) * r]);
  }
  return out;
};

/**
 * The pitch's painted markings as polylines in pitch metres: touchlines and
 * goal lines, the halfway line, the centre circle, both penalty boxes, goal
 * areas and penalty arcs. Arcs come as many points, straight lines as their
 * corners only.
 */
export const pitchMarkings = (): Vec2[][] => {
  const L = PITCH_LENGTH;
  const W = PITCH_WIDTH;
  const lines: Vec2[][] = [
    [[0, 0], [L, 0], [L, W], [0, W], [0, 0]],
    [[L / 2, 0], [L / 2, W]],
    arc(L / 2, MID_Y, 9.15, 0, Math.PI * 2, 64),
  ];
  for (const side of [0, 1]) {
    const x = (depth: number) => (side === 0 ? depth : L - depth);
    lines.push([[x(0), MID_Y - BOX_HALF], [x(BOX_DEPTH), MID_Y - BOX_HALF], [x(BOX_DEPTH), MID_Y + BOX_HALF], [x(0), MID_Y + BOX_HALF]]);
    lines.push([[x(0), MID_Y - GOAL_AREA_HALF], [x(GOAL_AREA_DEPTH), MID_Y - GOAL_AREA_HALF], [x(GOAL_AREA_DEPTH), MID_Y + GOAL_AREA_HALF], [x(0), MID_Y + GOAL_AREA_HALF]]);
    // The penalty arc: the part of the 9.15 m circle around the spot outside the box.
    const spot = x(11);
    const half = Math.acos((BOX_DEPTH - 11) / 9.15);
    lines.push(side === 0 ? arc(spot, MID_Y, 9.15, -half, half, 24) : arc(spot, MID_Y, 9.15, Math.PI - half, Math.PI + half, 24));
  }
  return lines;
};

/**
 * The pitch's painted markings and a faint 5-metre grid, projected into the
 * picture (image polylines) - the editor draws them over the frame so the
 * analyst can see whether the calibration sits on the real lines.
 */
export const pitchGuides = (mapping: PitchMapping): { markings: Vec2[][]; grid: Vec2[][] } => {
  const L = PITCH_LENGTH;
  const W = PITCH_WIDTH;
  const markings: Vec2[][] = [];
  const add = (points: Vec2[], target: Vec2[][] = markings, perSegment = 12) => target.push(...groundPolyline(mapping, points, perSegment));
  for (const line of pitchMarkings()) add(line, markings, line.length > 6 ? 1 : 24);
  const grid: Vec2[][] = [];
  for (let gx = 5; gx < L; gx += 5) add([[gx, 0], [gx, W]], grid, 16);
  for (let gy = 4; gy < W; gy += 5) add([[0, gy], [L, gy]], grid, 24);
  return { markings, grid };
};
