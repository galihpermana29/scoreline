/**
 * The clip edit's drawings inside a 3D moment, on the pitch (ticket
 * scl-45d.2). A drawing made in the editor is a set of picture points
 * (normalised to the source frame) per keyframe; inside a 3D moment the
 * picture is replaced by the 3D pitch, so each drawing is carried there in
 * pitch metres:
 *
 * - every drawing, whatever its plane, goes through the camera of the
 *   frame at its keyframe's time - the picture the person drew on: the
 *   tracking's measured camera of that frame, a calibration set on that very
 *   frame, or (nothing tracked there) the clip edit's calibration then
 *   (shared/clip-ground.ts `groundMappingAt`, the same mapping the 2D
 *   overlay lays it on the grass with, ticket scl-7rb.9);
 * - each keyframe is converted at its own time (clamped into the drawing's
 *   span), and the 3D glides between the converted keyframes, so a camera
 *   pan never makes a drawing slide across the grass.
 *
 * Shapes become what they mean on the ground: arrows (straight or bent)
 * with heads, lines and pen strokes, chains with their markers (a closed
 * chain is an area), zones, rectangles and ellipses as translucent areas
 * (laid out along the pitch axes when drawn on the pitch, the picture's own
 * box carried down when drawn on the screen), spotlights as circles, tags
 * and text as label chips. Magnifier lenses are footage and are left out.
 *
 * The same conversion feeds the 3D state (shared/clip-scene3d-state.ts)
 * and the director agent's brief (server/clip-direct.ts), so the agent
 * reads exactly what the viewer sees.
 *
 * Pure data and pure functions only: imported by the app and the server.
 */

import { applyEase, attachedAt, clamp, type ClipEdit, type Ease, type EditItem, type ItemKind, type Plane, type Point } from "./clip-edit.js";
import { groundMappingAt } from "./clip-ground.js";
import { project, type Mat3, type Vec2 } from "./clip-pitch.js";
import type { BeatMoment } from "./clip-scene3d.js";
import type { ClipTracking } from "./clip-tracking.js";

/** What a drawing becomes on the 3D grass. */
export type GroundShape = "arrow" | "line" | "area" | "circle" | "label";

export type GroundKey = { t: number; points: Vec2[]; ease: Ease; /** arrow: the three control places (tail, bend, tip) in metres, when the arrow is curved. */ controls?: Vec2[] };

export type GroundDrawing = {
  /** The clip edit item's id. */
  id: string;
  /** The editor's kind ("zone", "rect", ...). */
  kind: ItemKind;
  shape: GroundShape;
  plane: Plane;
  from: number;
  to: number;
  /** The freeze moment it is attached to in the clip edit (from = to = a freeze's `at`), else null. */
  attached: number | null;
  /** Pitch metres per keyframe. arrow: tail, [bend,] tip (or the whole sampled path when `sampled`); line: the stroke; area: the outline; circle: [centre]; label: [where it points]. */
  keys: GroundKey[];
  /** arrow: `keys[].points` is the complete curved path sampled in the picture's own plane (a screen-plane curved arrow); draw it as it is instead of rebuilding a quadratic on the ground. */
  sampled: boolean;
  /** circle: radius in metres. */
  radius: number | null;
  /** chain: markers at its points. */
  markers: boolean;
  colour: string;
  /** Stroke width in pixels of a 720-high picture. */
  width: number;
  dashed: boolean;
  /** Area / circle fill colour and opacity. */
  fill: string | null;
  fillOpacity: number;
  opacity: number;
  /** Seconds of its fade in and out (the clip edit's `style.fade`); 0 = it pops in and out. */
  fade: number;
  /** The drawing's words: a tag's or a text's text, or the optional label of any other kind. */
  text: string | null;
  /** The person's note on this shape (ticket scl-7rb.13): an instruction to the director agent about it. */
  note: string | null;
  /** Whether the note also shows on screen, as a chip beside the shape on the grass. */
  noteOnScreen: boolean;
  /** Where the person dragged the on-screen note chip's centre (visible frame fraction), or null beside the shape. */
  noteAt: Point | null;
};

/** A drawing inside the moment that could not be carried into the 3D, and why (with its note, which still speaks to the agent). */
export type SkippedDrawing = { id: string; kind: ItemKind; from: number; to: number; reason: string; note: string | null; noteOnScreen: boolean };

/** How far off the pitch (metres) a converted point may lie before the drawing is judged to be off the grass (the stands, the sky). */
const OFF_PITCH = 15;
const PEN_POINTS = 120;
const ELLIPSE_POINTS = 48;
const ARROW_POINTS = 40;
const SPOTLIGHT_RADIUS = 0.035;

/** A mapping picture -> pitch metres for the frame at a time, or null when nothing maps that frame. */
export type ToPitchAt = (t: number) => Mat3 | null;

/** The standard mapping: the camera of the frame (shared/clip-ground.ts `groundMappingAt`), whatever the drawing's plane. */
export const toPitchFor = (edit: Pick<ClipEdit, "pitch" | "pitches">, tracking: Pick<ClipTracking, "frames"> | null): ToPitchAt => {
  const trackings = [tracking];
  return (t) => groundMappingAt(edit, trackings, t)?.toPitch ?? null;
};

/** Whether a drawing's span reaches into [from, to]; a zero-length drawing counts when its moment is inside. */
const overlaps = (item: Pick<EditItem, "from" | "to">, range: { from: number; to: number }): boolean =>
  item.to - item.from <= 1e-6 ? item.from >= range.from - 1e-6 && item.from <= range.to + 1e-6 : item.from < range.to - 1e-6 && item.to > range.from + 1e-6;

const ellipseOutline = (a: Point, b: Point): Point[] => {
  const cx = (a[0] + b[0]) / 2;
  const cy = (a[1] + b[1]) / 2;
  const rx = Math.abs(b[0] - a[0]) / 2;
  const ry = Math.abs(b[1] - a[1]) / 2;
  const out: Point[] = [];
  for (let index = 0; index < ELLIPSE_POINTS; index += 1) {
    const angle = (index / ELLIPSE_POINTS) * Math.PI * 2;
    out.push([cx + Math.cos(angle) * rx, cy + Math.sin(angle) * ry]);
  }
  return out;
};

const thin = (points: Point[], most: number): Point[] => {
  if (points.length <= most) return points;
  const out: Point[] = [];
  for (let index = 0; index < most; index += 1) out.push(points[Math.round((index * (points.length - 1)) / (most - 1))]!);
  return out;
};

/** Metres on the ground per frame width of horizontal picture distance at an image point. */
const groundScale = (toPitch: Mat3, image: Point): number | null => {
  const step = 0.01;
  const a = project(toPitch, image);
  const b = project(toPitch, [image[0] + step, image[1]]);
  if (a === null || b === null) return null;
  return Math.hypot(b[0] - a[0], b[1] - a[1]) / step;
};

const onPitch = (point: Vec2): boolean =>
  point[0] >= -OFF_PITCH && point[0] <= 105 + OFF_PITCH && point[1] >= -OFF_PITCH && point[1] <= 68 + OFF_PITCH;

type Converted = { points: Vec2[]; radius: number | null; sampled?: boolean; controls?: Vec2[] } | { reason: string };

/** One keyframe's picture points -> what its shape needs on the pitch. */
const convertKey = (item: EditItem, image: Point[], toPitch: Mat3): Converted => {
  const all = (points: readonly Point[]): Vec2[] | null => {
    const out: Vec2[] = [];
    for (const point of points) {
      const ground = project(toPitch, point);
      if (ground === null || !onPitch(ground)) return null;
      out.push([ground[0], ground[1]]);
    }
    return out;
  };
  const off = { reason: "it lies off the pitch in the picture (above the touchline or in the stands), so it has no place on the grass" };
  switch (item.kind) {
    case "rect":
    case "ellipse": {
      const [a, b] = image;
      if (a === undefined || b === undefined) return { reason: "it has no corners" };
      if (item.plane === "pitch") {
        const corners = all([a, b]);
        if (corners === null) return off;
        const [pa, pb] = corners as [Vec2, Vec2];
        const outline = item.kind === "rect" ? [pa, [pb[0], pa[1]] as Vec2, pb, [pa[0], pb[1]] as Vec2] : ellipseOutline(pa, pb);
        return { points: outline, radius: null };
      }
      const outline = item.kind === "rect" ? [a, [b[0], a[1]] as Point, b, [a[0], b[1]] as Point] : ellipseOutline(a, b);
      const ground = all(outline);
      return ground === null ? off : { points: ground, radius: null };
    }
    case "spotlight": {
      const [feet] = image;
      if (feet === undefined) return { reason: "it has no point" };
      const centre = all([feet]);
      const scale = groundScale(toPitch, feet);
      if (centre === null || scale === null) return off;
      return { points: centre, radius: clamp((item.radius ?? SPOTLIGHT_RADIUS) * scale, 0.3, 30) };
    }
    case "text": {
      // The box itself usually floats over the stands; it is placed where its pointer points, else at its centre.
      const at = image[1] ?? image[0];
      if (at === undefined) return { reason: "it has no point" };
      const ground = all([at]);
      return ground === null ? off : { points: ground, radius: null };
    }
    case "pen": {
      const ground = all(thin(image, PEN_POINTS));
      return ground === null ? off : { points: ground, radius: null };
    }
    case "arrow": {
      // A screen-plane curved arrow is drawn as a picture-space quadratic (shared/clip-scene.ts drawItem). Sampling
      // it in the picture and carrying every sample down keeps that exact curve on the grass; rebuilding the
      // quadratic from the three ground points would bend differently under the broadcast camera's perspective.
      if (item.plane === "screen" && image.length >= 3) {
        const [a, b, c] = image as [Point, Point, Point];
        const control: Point = [2 * b[0] - (a[0] + c[0]) / 2, 2 * b[1] - (a[1] + c[1]) / 2];
        const samples: Point[] = [];
        for (let step = 0; step <= ARROW_POINTS; step += 1) {
          const t = step / ARROW_POINTS;
          const u = 1 - t;
          samples.push([u * u * a[0] + 2 * u * t * control[0] + t * t * c[0], u * u * a[1] + 2 * u * t * control[1] + t * t * c[1]]);
        }
        const ground = all(samples);
        const controls = all(image);
        return ground === null ? off : { points: ground, radius: null, sampled: true, ...(controls === null ? {} : { controls }) };
      }
      const ground = all(image);
      return ground === null ? off : { points: ground, radius: null, ...(image.length >= 3 ? { controls: ground } : {}) };
    }
    default: {
      const ground = all(image);
      return ground === null ? off : { points: ground, radius: null };
    }
  }
};

const shapeOf = (item: EditItem): GroundShape | null => {
  switch (item.kind) {
    case "arrow":
      return "arrow";
    case "line":
    case "pen":
      return "line";
    case "chain":
      return item.closed === true && item.keyframes.every((key) => key.points.length >= 3) ? "area" : "line";
    case "zone":
    case "rect":
    case "ellipse":
      return "area";
    case "spotlight":
      return "circle";
    case "tag":
    case "text":
      return "label";
    case "magnifier":
      return null;
  }
};

/**
 * The drawings of a clip edit that show inside the 3D moment [from, to],
 * converted to pitch metres, plus the ones that could not be and why.
 */
export const groundDrawings = (
  edit: Pick<ClipEdit, "items" | "time">,
  range: { from: number; to: number },
  toPitchAt: ToPitchAt,
): { drawings: GroundDrawing[]; skipped: SkippedDrawing[] } => {
  const drawings: GroundDrawing[] = [];
  const skipped: SkippedDrawing[] = [];
  for (const item of edit.items) {
    if (!overlaps(item, range)) continue;
    const shape = shapeOf(item);
    const note = (item.note ?? "").trim();
    const skip = (reason: string) => skipped.push({ id: item.id, kind: item.kind, from: item.from, to: item.to, reason, note: note === "" ? null : note, noteOnScreen: note !== "" && item.noteOnScreen === true });
    if (shape === null) {
      skip("a magnifier enlarges the footage, which the 3D replaces");
      continue;
    }
    const keys: GroundKey[] = [];
    let radius: number | null = null;
    let sampled = false;
    let problem: string | null = null;
    for (const key of [...item.keyframes].sort((a, b) => a.t - b.t)) {
      // The picture the person drew on: the frame at the keyframe, inside the drawing's own span.
      const at = clamp(key.t, item.from, item.to);
      const toPitch = toPitchAt(at);
      if (toPitch === null) {
        problem = `the picture at ${Math.round(at * 100) / 100} s is not calibrated on the pitch (no pitch calibration and no tracked camera there)`;
        break;
      }
      const converted = convertKey(item, key.points, toPitch);
      if ("reason" in converted) {
        problem = converted.reason;
        break;
      }
      radius ??= converted.radius;
      if (converted.sampled === true) sampled = true;
      keys.push({ t: key.t, points: converted.points, ease: key.ease, ...(converted.controls === undefined ? {} : { controls: converted.controls }) });
    }
    if (problem !== null || keys.length === 0) {
      skip(problem ?? "it has no points");
      continue;
    }
    const label = (item.text ?? "").trim();
    drawings.push({
      id: item.id,
      kind: item.kind,
      shape,
      plane: item.plane,
      from: item.from,
      to: item.to,
      attached: attachedAt(edit, item),
      keys,
      sampled,
      radius,
      markers: item.kind === "chain",
      colour: item.style.color,
      width: item.style.width,
      dashed: item.style.dash,
      fill: shape === "area" ? (item.style.fill ?? (item.kind === "zone" || item.kind === "chain" ? item.style.color : null)) : shape === "circle" ? (item.style.fill ?? item.style.color) : null,
      fillOpacity: shape === "circle" && item.style.fill === null ? 0.22 : item.style.fillOpacity,
      opacity: item.style.opacity,
      fade: item.style.fade,
      text: label === "" ? null : label,
      note: note === "" ? null : note,
      noteOnScreen: note !== "" && item.noteOnScreen === true,
      noteAt: item.noteAt ?? null,
    });
  }
  return { drawings, skipped };
};

/** A ground drawing's points at a scene time: held before the first key and after the last, glided in between. */
export const groundPointsAt = (drawing: Pick<GroundDrawing, "keys">, t: number): Vec2[] => {
  const keys = drawing.keys;
  const first = keys[0];
  if (first === undefined) return [];
  if (keys.length === 1 || t <= first.t) return first.points;
  for (let index = 0; index < keys.length - 1; index += 1) {
    const a = keys[index]!;
    const b = keys[index + 1]!;
    if (t >= a.t && t <= b.t) {
      const p = b.t - a.t <= 0 ? 1 : applyEase(a.ease, (t - a.t) / (b.t - a.t));
      return a.points.map(([ax, ay], index2) => {
        const [bx, by] = b.points[index2] ?? [ax, ay];
        return [ax + (bx - ax) * p, ay + (by - ay) * p];
      });
    }
  }
  return keys[keys.length - 1]!.points;
};

/** A curved arrow's three control places (tail, bend, tip) at a scene time, glided between keyframes; null when it has none. */
export const groundControlsAt = (drawing: Pick<GroundDrawing, "keys">, t: number): Vec2[] | null => {
  const keys = drawing.keys;
  const first = keys[0]?.controls;
  if (first === undefined) return null;
  if (keys.length === 1 || t <= keys[0]!.t) return first;
  for (let index = 0; index < keys.length - 1; index += 1) {
    const a = keys[index]!;
    const b = keys[index + 1]!;
    const controlsA = a.controls ?? first;
    const controlsB = b.controls ?? controlsA;
    if (t >= a.t && t <= b.t) {
      const p = b.t - a.t <= 0 ? 1 : applyEase(a.ease, (t - a.t) / (b.t - a.t));
      return controlsA.map(([ax, ay], index2) => {
        const [bx, by] = controlsB[index2] ?? [ax, ay];
        return [ax + (bx - ax) * p, ay + (by - ay) * p];
      });
    }
  }
  return keys[keys.length - 1]!.controls ?? first;
};

/** An arrow's path on the ground: straight, or the curve through its bend point (the 2D overlay's own rule). */
export const arrowPath = (points: readonly Vec2[], steps = 40): Vec2[] => {
  const [a, b, c] = points;
  if (a === undefined || b === undefined) return [];
  if (c === undefined) return [a, b];
  const control: Vec2 = [2 * b[0] - (a[0] + c[0]) / 2, 2 * b[1] - (a[1] + c[1]) / 2];
  const out: Vec2[] = [];
  for (let step = 0; step <= steps; step += 1) {
    const t = step / steps;
    const u = 1 - t;
    out.push([u * u * a[0] + 2 * u * t * control[0] + t * t * c[0], u * u * a[1] + 2 * u * t * control[1] + t * t * c[1]]);
  }
  return out;
};

// ---------- when a carried drawing shows ----------

/** A drawing that is a single moment (attached to a freeze, or zero-length) shows this long in the 3D play when nothing holds its moment. */
export const MOMENT_DRAWING_SECONDS = 1;
const SLACK = 0.0015;

/**
 * What decides when drawings show inside one 3D moment: its range, the
 * source instants its 3D play holds (`momentFreezes`: the scene's pacing
 * freezes and the clip edit's freezes inside it), and whether a clip-edit
 * freeze sits exactly at its `from` (the footage holds there first: "freeze
 * into 3D").
 */
export type DrawingTimes = { from: number; to: number; freezes: readonly number[]; heldStart: boolean };

/**
 * How visible a carried drawing is at one beat of its 3D moment, 0..1
 * (ticket scl-45d.4). The rules, shared by the 3D picture and the director
 * agent's brief:
 *
 * - A drawing is on screen for the same source times as in 2D (the scene
 *   clock against its `from`..`to`).
 * - A drawing of a single moment at the moment's `from`, where a clip-edit
 *   freeze holds the footage before the 3D, stays on the grass at full
 *   opacity through the fade in and the fly in (and any 3D freeze at that
 *   instant), and leaves as the play starts running.
 * - Any other drawing of a single moment shows while the 3D play holds its
 *   moment, or - when nothing holds it - for MOMENT_DRAWING_SECONDS of the
 *   play from it.
 * - It fades in and out over its own `fade` (scene seconds; 0 pops), except
 *   where it begins or ends on a 3D freeze or at the moment's own edges
 *   (the whole 3D fades there).
 */
export const groundDrawingOpacity = (
  drawing: Pick<GroundDrawing, "from" | "to" | "fade">,
  at: Pick<BeatMoment, "scene" | "beat">,
  times: DrawingTimes,
): number => {
  const t = at.scene;
  const frozenAt = (instant: number) => times.freezes.some((freeze) => Math.abs(freeze - instant) <= SLACK);
  const from = drawing.from;
  const single = drawing.to - from <= SLACK;
  if (single && times.heldStart && Math.abs(from - times.from) <= SLACK) {
    const beat = at.beat;
    return beat.kind === "fade-in" || beat.kind === "fly-in" || (beat.kind === "hold" && Math.abs(beat.at - from) <= SLACK) ? 1 : 0;
  }
  const to = single && !frozenAt(from) ? Math.min(times.to, from + MOMENT_DRAWING_SECONDS) : drawing.to;
  if (t < from - SLACK || t > to + SLACK) return 0;
  const fade = drawing.fade;
  if (fade <= 0 || to - from < fade * 2) return 1;
  const fadeIn = from <= times.from + SLACK || frozenAt(from) ? 1 : (t - from) / fade;
  const fadeOut = to >= times.to - SLACK || frozenAt(to) ? 1 : (to - t) / fade;
  return Math.max(0, Math.min(1, fadeIn, fadeOut));
};

/** When a carried drawing shows in the 3D play, in words (the director agent's brief); the rule is `groundDrawingOpacity`. */
export const describeShows = (drawing: Pick<GroundDrawing, "from" | "to" | "attached">, times: DrawingTimes): string => {
  const round = (value: number) => Math.round(value * 1000) / 1000;
  const single = drawing.to - drawing.from <= SLACK;
  if (!single) return `from ${round(Math.max(drawing.from, times.from))} to ${round(Math.min(drawing.to, times.to))} s`;
  if (times.heldStart && Math.abs(drawing.from - times.from) <= SLACK) {
    return `attached to the freeze at the moment's start (${drawing.from} s): on the frozen footage, then on the grass through the fade in and the fly in; it leaves as the play starts`;
  }
  if (times.freezes.some((freeze) => Math.abs(freeze - drawing.from) <= SLACK)) return `during the 3D freeze at ${drawing.from} s`;
  return `at ${drawing.from} s, a single moment${drawing.attached !== null ? " (attached to a freeze in the clip edit)" : ""}: with nothing holding that moment it shows for ${MOMENT_DRAWING_SECONDS} s of the play; add a 3D freeze at ${drawing.from} s to hold it`;
};
