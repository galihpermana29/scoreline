import type { Vec2 } from "./clip-pitch.js";

/**
 * Ground-plane ink for drawings that lie on the pitch.
 *
 * Both overlays - the 2D footage overlay (shared/clip-scene.ts) and the 3D
 * grass view (src/scene3d/view.ts) - draw pitch-plane strokes through this
 * module: every stroke is a ribbon in pitch metres (projected to the screen
 * afterwards), every dash is measured along the ground path, and an arrow's
 * head is a triangle laid on the grass. Perspective then does the rest: far
 * parts thin out, dashes foreshorten and heads flatten instead of standing up
 * like screen-space stickers.
 */

export type InkPolygon = Vec2[];

/** A stroke width in metres, or a function of the path point and unit tangent. */
export type InkWidth = number | ((point: Vec2, tangent: Vec2) => number);

const widthAt = (width: InkWidth, point: Vec2, tangent: Vec2): number => (typeof width === "number" ? width : width(point, tangent));

const EPS = 1e-6;

const signedArea = (poly: readonly Vec2[]): number => {
  let area = 0;
  for (let index = 0; index < poly.length; index += 1) {
    const a = poly[index]!;
    const b = poly[(index + 1) % poly.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area / 2;
};

/** Every polygon shares one winding, so overlapping union pieces fill once under the non-zero rule. */
const oriented = (poly: InkPolygon): InkPolygon => (signedArea(poly) < 0 ? [...poly].reverse() : poly);

const clean = (points: readonly Vec2[]): Vec2[] => {
  const out: Vec2[] = [];
  for (const point of points) {
    const last = out[out.length - 1];
    if (last === undefined || Math.hypot(point[0] - last[0], point[1] - last[1]) > EPS) out.push([point[0], point[1]]);
  }
  return out;
};

/** A point half way along a polyline (by length), with the path's direction there. */
export const inkFrame = (path: readonly Vec2[]): { at: Vec2; tangent: Vec2 } | null => {
  const cleanPath = clean(path);
  if (cleanPath.length === 0) return null;
  if (cleanPath.length === 1) return { at: cleanPath[0]!, tangent: [1, 0] };
  let length = 0;
  for (let index = 1; index < cleanPath.length; index += 1) length += Math.hypot(cleanPath[index]![0] - cleanPath[index - 1]![0], cleanPath[index]![1] - cleanPath[index - 1]![1]);
  let target = length / 2;
  for (let index = 1; index < cleanPath.length; index += 1) {
    const a = cleanPath[index - 1]!;
    const b = cleanPath[index]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segment = Math.hypot(dx, dy);
    if (segment >= target && segment > EPS) {
      const t = target / segment;
      return { at: [a[0] + dx * t, a[1] + dy * t], tangent: [dx / segment, dy / segment] };
    }
    target -= segment;
  }
  const last = cleanPath[cleanPath.length - 1]!;
  const before = cleanPath[cleanPath.length - 2]!;
  const dx = last[0] - before[0];
  const dy = last[1] - before[1];
  const norm = Math.hypot(dx, dy) || 1;
  return { at: last, tangent: [dx / norm, dy / norm] };
};

/** A point half way along a polyline (by length). */
export const inkMidpoint = (path: readonly Vec2[]): Vec2 | null => inkFrame(path)?.at ?? null;

/** The path cut `length` metres before its end (for a shaft that runs into its arrowhead). */
const trimEnd = (path: readonly Vec2[], length: number): Vec2[] => {
  const cleanPath = clean(path);
  if (cleanPath.length < 2 || length <= 0) return cleanPath;
  let total = 0;
  for (let index = 1; index < cleanPath.length; index += 1) total += Math.hypot(cleanPath[index]![0] - cleanPath[index - 1]![0], cleanPath[index]![1] - cleanPath[index - 1]![1]);
  if (total <= length) return [];
  let target = total - length;
  const out: Vec2[] = [cleanPath[0]!];
  for (let index = 1; index < cleanPath.length; index += 1) {
    const a = cleanPath[index - 1]!;
    const b = cleanPath[index]!;
    const segment = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (segment <= EPS) continue;
    if (target <= segment) {
      const t = Math.max(0, Math.min(1, target / segment));
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      break;
    }
    out.push(b);
    target -= segment;
  }
  return clean(out);
};

/** A ground disc approximated as a polygon. */
export const inkDisc = (centre: Vec2, radius: number, segments = 10): InkPolygon => {
  const out: InkPolygon = [];
  for (let index = 0; index < segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2;
    out.push([centre[0] + Math.cos(angle) * radius, centre[1] + Math.sin(angle) * radius]);
  }
  return oriented(out);
};

/** A circle on the pitch (metres), as a closed outline. */
export const inkCircle = (centre: Vec2, radius: number, segments = 48): Vec2[] => {
  const out: Vec2[] = [];
  for (let index = 0; index < segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2;
    out.push([centre[0] + Math.cos(angle) * radius, centre[1] + Math.sin(angle) * radius]);
  }
  return out;
};

/** An axis-aligned ellipse on the pitch inside the box with corners a and b, as a closed outline. */
export const inkEllipse = (a: Vec2, b: Vec2, segments = 48): Vec2[] => {
  const cx = (a[0] + b[0]) / 2;
  const cy = (a[1] + b[1]) / 2;
  const rx = Math.abs(b[0] - a[0]) / 2;
  const ry = Math.abs(b[1] - a[1]) / 2;
  const out: Vec2[] = [];
  for (let index = 0; index < segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2;
    out.push([cx + Math.cos(angle) * rx, cy + Math.sin(angle) * ry]);
  }
  return out;
};

/**
 * Splits a path into dash polylines measured in ground metres. The pattern
 * starts at the first point; on a closed loop it walks the whole perimeter.
 */
export const inkDashes = (path: readonly Vec2[], dash: number, gap: number, closed = false): Vec2[][] => {
  const base = clean(path);
  if (base.length < 2 || !(dash > EPS)) return [];
  if (!(gap >= 0)) gap = 0;
  const pts = closed ? [...base, base[0]!] : base;
  const period = dash + gap;
  if (!(period > EPS)) return [pts];
  const cumulative: number[] = [0];
  for (let index = 1; index < pts.length; index += 1) {
    const a = pts[index - 1]!;
    const b = pts[index]!;
    cumulative.push(cumulative[index - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const total = cumulative[cumulative.length - 1]!;
  if (!(total > EPS)) return [];
  /** The part of the path from arc distance `from` to `to`. */
  const subPath = (from: number, to: number): Vec2[] => {
    const out: Vec2[] = [];
    const at = (distance: number): Vec2 => {
      let index = 1;
      while (index < pts.length - 1 && cumulative[index]! < distance) index += 1;
      const a = pts[index - 1]!;
      const b = pts[index]!;
      const span = cumulative[index]! - cumulative[index - 1]!;
      const t = span <= EPS ? 0 : Math.min(1, Math.max(0, (distance - cumulative[index - 1]!) / span));
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    };
    out.push(at(from));
    for (let index = 1; index < pts.length - 1; index += 1) {
      if (cumulative[index]! > from + EPS && cumulative[index]! < to - EPS) out.push(pts[index]!);
    }
    out.push(at(to));
    return clean(out);
  };
  const out: Vec2[][] = [];
  const count = Math.floor(total / period) + 2;
  for (let index = 0; index < count; index += 1) {
    const from = index * period;
    if (from >= total - EPS) break;
    const to = Math.min(total, from + dash);
    if (to - from <= EPS) continue;
    const piece = subPath(from, to);
    if (piece.length >= 2) out.push(piece);
  }
  return out;
};

/** The convex pieces (quads along segments and discs at the joints/caps) of a stroke ribbon. */
const ribbonPolys = (path: readonly Vec2[], width: InkWidth, closed: boolean): InkPolygon[] => {
  const pts = clean(path);
  if (pts.length < 2) return [];
  const out: InkPolygon[] = [];
  const segments = closed ? pts.length : pts.length - 1;
  for (let index = 0; index < segments; index += 1) {
    const a = pts[index]!;
    const b = pts[(index + 1) % pts.length]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const length = Math.hypot(dx, dy);
    if (length <= EPS) continue;
    const tangent: Vec2 = [dx / length, dy / length];
    const ha = widthAt(width, a, tangent) / 2;
    const hb = widthAt(width, b, tangent) / 2;
    if (ha <= EPS && hb <= EPS) continue;
    const nx = -tangent[1];
    const ny = tangent[0];
    out.push(
      oriented([
        [a[0] - nx * ha, a[1] - ny * ha],
        [a[0] + nx * ha, a[1] + ny * ha],
        [b[0] + nx * hb, b[1] + ny * hb],
        [b[0] - nx * hb, b[1] - ny * hb],
      ]),
    );
  }
  for (let index = 0; index < pts.length; index += 1) {
    const point = pts[index]!;
    const prev = closed ? pts[(index - 1 + pts.length) % pts.length]! : pts[Math.max(0, index - 1)]!;
    const next = closed ? pts[(index + 1) % pts.length]! : pts[Math.min(pts.length - 1, index + 1)]!;
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const length = Math.hypot(dx, dy);
    const tangent: Vec2 = length > EPS ? [dx / length, dy / length] : [1, 0];
    const radius = widthAt(width, point, tangent) / 2;
    if (radius > EPS) out.push(inkDisc(point, radius, 10));
  }
  return out;
};

/**
 * A stroke laid on the grass: width in metres (or per point, for clamped
 * perspective widths), dashes in metres measured along the path, round
 * joints and caps made of small ground discs.
 */
export const inkStroke = (
  path: readonly Vec2[],
  width: InkWidth,
  options: { closed?: boolean; dash?: number; gap?: number } = {},
): InkPolygon[] => {
  const closed = options.closed === true;
  if (typeof width === "number" && width <= EPS) return [];
  if (options.dash !== undefined && options.dash > EPS) {
    const pieces = inkDashes(path, options.dash, options.gap ?? 0, closed);
    return pieces.flatMap((piece) => ribbonPolys(piece, width, false));
  }
  return ribbonPolys(path, width, closed);
};

export type InkArrow = {
  /** The shaft ribbons (trimmed before the head), colour width. */
  shaft: InkPolygon[];
  /** The wider halo ribbons under the shaft. */
  shaftHalo: InkPolygon[];
  /** The triangle head laid on the grass. */
  head: InkPolygon;
  /** The wider halo triangle under the head. */
  headHalo: InkPolygon;
};

/** An arrow on the grass: the shaft stops just inside the head, the head is a ground triangle. */
export const inkArrow = (
  path: readonly Vec2[],
  width: InkWidth,
  options: { haloWidth?: InkWidth; headLength?: number; headWidth?: number; dash?: number; gap?: number } = {},
): InkArrow | null => {
  const pts = clean(path);
  const defaultWidth = typeof width === "number" ? width : 0;
  if (pts.length < 2 || (typeof width === "number" && width <= EPS)) return null;
  let tipIndex = pts.length - 1;
  let tip = pts[tipIndex]!;
  let previous = pts[tipIndex - 1]!;
  while (Math.hypot(tip[0] - previous[0], tip[1] - previous[1]) <= EPS && tipIndex > 1) {
    tipIndex -= 1;
    previous = pts[tipIndex - 1]!;
    tip = pts[tipIndex]!;
  }
  const dx = tip[0] - previous[0];
  const dy = tip[1] - previous[1];
  const length = Math.hypot(dx, dy);
  if (length <= EPS) return null;
  const ux = dx / length;
  const uy = dy / length;
  const px = -uy;
  const py = ux;
  const tangent: Vec2 = [ux, uy];
  const colorAtTip = widthAt(width, tip, tangent);
  const haloAtTip = options.haloWidth === undefined ? Math.max(colorAtTip, defaultWidth) : widthAt(options.haloWidth, tip, tangent);
  const headLength = options.headLength ?? Math.max(colorAtTip, defaultWidth) * 3.6;
  const halfWidth = options.headWidth ?? headLength * 0.55;
  const pad = Math.max(0, (haloAtTip - colorAtTip) / 2);
  const head: InkPolygon = oriented([
    [tip[0], tip[1]],
    [tip[0] - ux * headLength + px * halfWidth, tip[1] - uy * headLength + py * halfWidth],
    [tip[0] - ux * headLength - px * halfWidth, tip[1] - uy * headLength - py * halfWidth],
  ]);
  const outerLength = headLength + pad * 2;
  const outerHalf = halfWidth + pad * 1.4;
  const haloHead: InkPolygon = oriented([
    [tip[0] + ux * pad, tip[1] + uy * pad],
    [tip[0] - ux * outerLength + px * outerHalf, tip[1] - uy * outerLength + py * outerHalf],
    [tip[0] - ux * outerLength - px * outerHalf, tip[1] - uy * outerLength - py * outerHalf],
  ]);
  const shaftPath = trimEnd(pts, headLength * 0.75);
  const dash = options.dash;
  const gap = options.gap;
  const haloWidth = options.haloWidth ?? width;
  return {
    shaft: shaftPath.length >= 2 ? inkStroke(shaftPath, width, { dash, gap }) : [],
    shaftHalo: shaftPath.length >= 2 ? inkStroke(shaftPath, haloWidth, { dash, gap }) : [],
    head,
    headHalo: haloHead,
  };
};
