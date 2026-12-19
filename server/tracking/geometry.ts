/**
 * Small geometry for the tracking: a weighted least-squares homography over
 * any number of point pairs (the clip edit's four-point solve lives in
 * shared/clip-pitch.ts), and conversions between normalised frame units and
 * pixel grids.
 */

import { invert, multiply, project, type Mat3, type Vec2 } from "../../shared/clip-pitch.js";

/** Solves A x = b (n x n, partial pivoting); null when singular. */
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

const normaliser = (points: readonly Vec2[], weights: readonly number[]): Mat3 => {
  let sw = 0;
  let cx = 0;
  let cy = 0;
  points.forEach(([x, y], index) => {
    const w = weights[index]!;
    sw += w;
    cx += w * x;
    cy += w * y;
  });
  cx /= sw || 1;
  cy /= sw || 1;
  let spread = 0;
  points.forEach(([x, y], index) => {
    spread += weights[index]! * Math.hypot(x - cx, y - cy);
  });
  spread = spread / (sw || 1) || 1;
  const s = Math.SQRT2 / spread;
  return [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1];
};

/**
 * The homography taking each `from` point to its `to` point, minimising the
 * weighted algebraic error (normalised DLT with h33 = 1, solved through the
 * normal equations). At least four pairs; null when degenerate.
 */
export const fitHomography = (from: readonly Vec2[], to: readonly Vec2[], weights?: readonly number[]): Mat3 | null => {
  const n = from.length;
  if (n < 4 || to.length !== n) return null;
  const w = weights ?? new Array<number>(n).fill(1);
  const tFrom = normaliser(from, w);
  const tTo = normaliser(to, w);
  const ata = Array.from({ length: 8 }, () => new Array<number>(8).fill(0));
  const atb = new Array<number>(8).fill(0);
  const addRow = (row: number[], rhs: number, weight: number) => {
    for (let i = 0; i < 8; i += 1) {
      if (row[i] === 0) continue;
      atb[i]! += weight * row[i]! * rhs;
      for (let j = 0; j < 8; j += 1) ata[i]![j]! += weight * row[i]! * row[j]!;
    }
  };
  for (let index = 0; index < n; index += 1) {
    const weight = w[index]!;
    if (!(weight > 0)) continue;
    const [x, y] = affine(tFrom, from[index]!);
    const [u, v] = affine(tTo, to[index]!);
    addRow([x, y, 1, 0, 0, 0, -u * x, -u * y], u, weight);
    addRow([0, 0, 0, x, y, 1, -v * x, -v * y], v, weight);
  }
  const h = solve(ata, atb);
  if (h === null || h.some((value) => !Number.isFinite(value))) return null;
  const inverseTo = invert(tTo);
  if (inverseTo === null) return null;
  const out = multiply(multiply(inverseTo, [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!, 1]), tFrom);
  return scaleToUnit(out);
};

const affine = (m: Mat3, [x, y]: Vec2): Vec2 => [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]];

/** The same homography scaled so h33 = 1 (when it is not ~0). */
export const scaleToUnit = (m: Mat3): Mat3 => {
  const k = Math.abs(m[8]) > 1e-12 ? m[8] : 1;
  return m.map((value) => value / k) as Mat3;
};

/** diag(sx, sy, 1): normalised frame units -> pixels of a sx x sy grid. */
export const scaleMat = (sx: number, sy: number): Mat3 => [sx, 0, 0, 0, sy, 0, 0, 0, 1];

/** A homography between pixel grids re-expressed in normalised units on both sides. */
export const pixelToNormalised = (h: Mat3, width: number, height: number): Mat3 | null => {
  const inverse = invert(scaleMat(width, height));
  return inverse === null ? null : scaleToUnit(multiply(multiply(inverse, h), scaleMat(width, height)));
};

/** Rounds a matrix for the document (8 significant digits). */
export const roundMat = (m: Mat3): Mat3 => scaleToUnit(m).map((value) => Number(value.toPrecision(8))) as Mat3;

export { invert, multiply, project };
