/**
 * The scene renderer of a clip edit: (document, moment, output size) ->
 * the overlay as an SVG string, the camera rectangle, and the magnifier
 * lenses. The ONLY drawing code for clip edits: the editor preview puts
 * this SVG over the video and the server render rasterises the same SVG,
 * so the preview and the edited video cannot drift apart.
 *
 * Compositing order, the same for every consumer:
 *   1. the source frame, cropped to `camera` and scaled to the output size;
 *   2. each lens: the frame region `lens.source` scaled into the circle
 *      `lens.circle` (output pixels);
 *   3. the SVG overlay (output pixels, transparent background).
 *
 * Drawings are positioned through the camera but keep their size on
 * screen: a zoom enlarges the picture, not the line widths or the text.
 *
 * Drawings with plane "pitch" (ticket scl-lvy.8) keep their points where
 * they were clicked in the picture but build their shape on the grass,
 * through the camera of the frame on screen (shared/clip-ground.ts
 * `groundMappingAt`: a calibration set on that frame, else the tracking's
 * measured camera, else the document's calibration then - so a panned frame
 * builds its shapes on its own grass, as the 3D does, ticket scl-7rb.9): a ring
 * becomes a circle on the ground seen in perspective, a rectangle and an
 * ellipse are laid out along the pitch's own axes, an arrow's bend and head
 * lie flat. Straight strokes (lines, pen, zone edges) are already on the
 * ground - a straight line on the pitch stays straight in the picture - so
 * only their markers and heads change. Line widths stay screen pixels.
 *
 * Text uses one font, shipped in the repo (`CLIP_FONT_FILE`), loaded by the
 * browser through @font-face and by the server rasteriser as a font file;
 * text boxes are measured with that font's own advance widths below.
 */

import { cameraAt, clamp, FULL_FRAME, pointsAt, type CameraRect, type ClipEdit, type EditItem, type Point } from "./clip-edit.js";
import { groundMappingAt, type GroundTracking } from "./clip-ground.js";
import { inkArrow, inkCircle, inkEllipse, inkFrame, inkStroke, type InkPolygon, type InkWidth } from "./clip-ink.js";
import { groundCircle, groundScaleAt, project, type PitchMapping } from "./clip-pitch.js";
import { leaderEnd, leaderStart, NOTE_MAX_WIDTH, NOTE_SIZE, placeNote, shownNote, wrapNote, type NoteBox } from "./clip-note.js";
import { outputAtSource, type Moment, type Timeline } from "./clip-timeline.js";

export const CLIP_FONT_FAMILY = "Barlow";
export const CLIP_FONT_WEIGHT = 600;
/** Public path in the app build; the server reads the same file from public/ (or dist/). */
export const CLIP_FONT_FILE = "/font/clip-edit/Barlow-SemiBold.ttf";

/** Advance widths of Barlow SemiBold, 1/1000 em, for code points 32..255 (0 = no glyph). */
const ADVANCES = [
  200, 335, 325, 677, 567, 833, 688, 155, 316, 316, 398, 491, 265, 404, 273, 447, 568, 353, 551, 531, 585, 530, 529, 488, 533, 527,
  355, 314, 491, 491, 491, 500, 821, 648, 622, 608, 618, 592, 563, 613, 637, 262, 581, 620, 571, 715, 669, 621, 595, 587, 613, 591,
  579, 636, 610, 878, 616, 599, 554, 403, 447, 403, 465, 509, 219, 522, 559, 531, 559, 541, 376, 549, 544, 255, 251, 522, 239, 829,
  544, 556, 563, 563, 376, 493, 374, 541, 504, 761, 516, 489, 455, 350, 190, 350, 522, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 200, 335, 531, 610, 555, 687, 190, 479, 375, 835, 327, 520, 491, 404, 447,
  285, 378, 491, 337, 323, 219, 549, 608, 226, 159, 190, 358, 520, 819, 800, 911, 500, 648, 648, 648, 648, 648, 648, 946, 608, 592,
  592, 592, 592, 262, 262, 262, 262, 674, 669, 621, 621, 621, 621, 621, 437, 622, 636, 636, 636, 636, 599, 576, 568, 522, 522, 522,
  522, 522, 522, 836, 531, 540, 540, 540, 540, 228, 228, 228, 228, 543, 544, 545, 545, 545, 545, 545, 491, 532, 544, 544, 544, 544,
  489, 547, 489,
];
const FALLBACK_ADVANCE = 560;

/** The width of one line of text in the clip font, in pixels. */
export const measureText = (text: string, size: number): number => {
  let units = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 32;
    const advance = code >= 32 && code <= 255 ? (ADVANCES[code - 32] ?? 0) : 0;
    units += advance > 0 ? advance : FALLBACK_ADVANCE;
  }
  return (units / 1000) * size;
};

export type Size = { width: number; height: number };

/** A magnifier inset: the frame region `source` (frame units) drawn into `circle` (output pixels). */
export type Lens = { id: string; circle: { cx: number; cy: number; r: number }; source: { x: number; y: number; w: number; h: number }; opacity: number };

export type Scene = { svg: string; camera: CameraRect; lenses: Lens[] };

export type SceneOptions = {
  /** Ignore the document's camera (the editor shows the whole frame while a camera key or the pitch calibration is placed). */
  fullFrame?: boolean;
  /** Add invisible wide strokes so thin drawings are easy to click (editor only, never rendered). */
  hitAreas?: boolean;
  /** Item ids drawn faintly even outside their time (the editor's selected drawing). */
  ghost?: ReadonlySet<string>;
  /**
   * The tracking slices of the clip's 3D moments (the editor and the render
   * hold exactly these): where one measured the camera of the frame on
   * screen, pitch-plane shapes are built through it.
   */
  tracking?: readonly GroundTracking[];
  /**
   * The part of the frame on screen, replacing the clip edit's camera (frame
   * units; width and height may differ): the render passes the crop frame of
   * a cropped format (shared/clip-format.ts), which the output then fills.
   */
  frame?: CameraRect;
  /**
   * Where the edited video's picture lies in the output (output pixels):
   * the editor passes the crop frame on its stage. Text and line sizes scale
   * with its short side, and notes stay inside it. The whole output when
   * left out.
   */
  window?: { x: number; y: number; w: number; h: number };
};

const EPSILON = 1e-6;
/** Visibility tolerance in source seconds: well under one frame, above any rounding of times to milliseconds. */
const VISIBLE_SLACK = 0.0015;

const f = (value: number): string => {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
};

const escapeXml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** Black or white text on a coloured box, whichever reads. */
const inkOn = (hex: string): string => {
  const value = Number.parseInt(hex.slice(1), 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 150 ? "#111111" : "#ffffff";
};

/** Whether a drawing is on screen at a source time (its window, plus a sub-frame tolerance). */
export const isVisibleAt = (item: EditItem, source: number): boolean =>
  source >= item.from - VISIBLE_SLACK && source <= item.to + VISIBLE_SLACK;

/**
 * How visible an item is at a moment, 0..1. Visibility is decided in
 * source time (from <= source <= to); the fades run in OUTPUT time, so a
 * drawing that starts exactly at a freeze fades in during that freeze, and
 * one that ends at a freeze stays through it and fades at its end.
 */
export const itemOpacity = (item: EditItem, timeline: Timeline, moment: Moment): number => {
  if (!isVisibleAt(item, moment.source)) return 0;
  const fade = item.style.fade;
  const inside = moment.source >= timeline.trim.start - EPSILON && moment.source <= timeline.trim.end + EPSILON;
  if (fade <= 0 || !inside) return 1;
  const appear = outputAtSource(timeline, item.from, "first");
  const vanish = outputAtSource(timeline, item.to, "last");
  const fadeIn = item.from <= timeline.trim.start + EPSILON ? 1 : (moment.output - appear) / fade;
  const fadeOut = item.to >= timeline.trim.end - EPSILON ? 1 : (vanish - moment.output) / fade;
  return clamp(Math.min(fadeIn, fadeOut), 0, 1);
};

type Ctx = {
  width: number;
  height: number;
  /** Where the edited video's picture lies in the output: notes stay inside it. */
  window: { x: number; y: number; w: number; h: number };
  camera: CameraRect;
  /** One "pixel of a 720-high output" in output pixels. */
  u: number;
  defs: string[];
  hitAreas: boolean;
  /** The mapping of the calibration that applies at this moment, when the document has a usable one. */
  ground: PitchMapping | null;
};

const toScreen = (ctx: Ctx, [x, y]: Point): Point => [
  ((x - ctx.camera.x) / ctx.camera.w) * ctx.width,
  ((y - ctx.camera.y) / ctx.camera.h) * ctx.height,
];

/** A frame-width length in output pixels. */
const frameLength = (ctx: Ctx, length: number): number => (length / ctx.camera.w) * ctx.width;

const strokeAttrs = (item: EditItem, ctx: Ctx, width = item.style.width * ctx.u): string => {
  const dash = item.style.dash ? ` stroke-dasharray="${f(width * 2.4)} ${f(width * 1.8)}"` : "";
  return `stroke="${item.style.color}" stroke-width="${f(width)}" stroke-linecap="round" stroke-linejoin="round"${dash}`;
};

/** A soft dark halo under a stroke, so yellow and white lines read on grass and on stands alike. */
const halo = (d: string, item: EditItem, ctx: Ctx): string =>
  `<path d="${d}" fill="none" stroke="#000000" stroke-opacity="0.35" stroke-width="${f(item.style.width * ctx.u + 3 * ctx.u)}" stroke-linecap="round" stroke-linejoin="round"/>`;

const hit = (d: string, ctx: Ctx): string =>
  ctx.hitAreas ? `<path d="${d}" fill="none" stroke="#000000" stroke-opacity="0" stroke-width="${f(Math.max(18, 14 * ctx.u))}" pointer-events="stroke"/>` : "";

const polyline = (points: Point[], closed = false): string =>
  points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${f(x)} ${f(y)}`).join(" ") + (closed ? " Z" : "");

const fillOf = (item: EditItem, fallback = false): string => {
  const fill = item.style.fill ?? (fallback ? item.style.color : null);
  return fill === null ? `fill="none"` : `fill="${fill}" fill-opacity="${f(item.style.fillOpacity)}"`;
};

/** A label pill (tags, and the optional label of every other kind) whose bottom-centre sits at (x, y). */
const pill = (text: string, x: number, y: number, color: string, size: number, ctx: Ctx, pointer: boolean): string => {
  const padX = size * 0.45;
  const boxH = size * 1.3;
  const width = measureText(text, size) + padX * 2;
  const tip = pointer ? size * 0.45 : 0;
  const left = x - width / 2;
  const top = y - tip - boxH;
  const tail = pointer
    ? `<path d="M${f(x - tip)} ${f(top + boxH - 0.5)} L${f(x)} ${f(y)} L${f(x + tip)} ${f(top + boxH - 0.5)} Z" fill="${color}"/>`
    : "";
  return (
    `<rect x="${f(left)}" y="${f(top)}" width="${f(width)}" height="${f(boxH)}" rx="${f(size * 0.28)}" fill="${color}" stroke="#000000" stroke-opacity="0.25" stroke-width="${f(ctx.u)}"/>` +
    tail +
    `<text x="${f(x)}" y="${f(top + boxH / 2 + size * 0.36)}" text-anchor="middle" font-family="${CLIP_FONT_FAMILY}" font-weight="${CLIP_FONT_WEIGHT}" font-size="${f(size)}" fill="${inkOn(color)}">${escapeXml(text)}</text>`
  );
};

const arrowHead = (tip: Point, from: Point, item: EditItem, ctx: Ctx): { head: string; base: Point } => {
  const sw = item.style.width * ctx.u;
  const length = Math.max(sw * 3.6, 14 * ctx.u);
  const dx = tip[0] - from[0];
  const dy = tip[1] - from[1];
  const norm = Math.hypot(dx, dy) || 1;
  const ux = dx / norm;
  const uy = dy / norm;
  const half = length * 0.55;
  const base: Point = [tip[0] - ux * length, tip[1] - uy * length];
  const left: Point = [base[0] - uy * half, base[1] + ux * half];
  const right: Point = [base[0] + uy * half, base[1] - ux * half];
  return {
    head: `<path d="M${f(tip[0])} ${f(tip[1])} L${f(left[0])} ${f(left[1])} L${f(right[0])} ${f(right[1])} Z" fill="${item.style.color}" stroke="#000000" stroke-opacity="0.35" stroke-width="${f(ctx.u * 1.5)}" stroke-linejoin="round"/>`,
    base: [tip[0] - ux * length * 0.75, tip[1] - uy * length * 0.75],
  };
};

const labelBelow = (text: string | undefined, x: number, y: number, item: EditItem, ctx: Ctx): string =>
  text !== undefined && text.trim() !== "" ? pill(text.trim(), x, y, item.style.color, 18 * ctx.u, ctx, false) : "";

/** The box `pill` draws for `text` at (x, y) (its tail included), for keeping a note clear of it. */
const pillBox = (text: string, x: number, y: number, size: number, pointer: boolean): NoteBox => {
  const boxH = size * 1.3;
  const width = measureText(text, size) + size * 0.9;
  const tip = pointer ? size * 0.45 : 0;
  return { x: x - width / 2, y: y - tip - boxH, w: width, h: boxH + tip };
};

/** The box of a shape's optional label (`labelBelow`), or none. */
const labelBoxes = (text: string | undefined, x: number, y: number, ctx: Ctx): NoteBox[] =>
  text !== undefined && text.trim() !== "" ? [pillBox(text.trim(), x, y, 18 * ctx.u, false)] : [];

/** Where a shape's note may attach (output pixels): its anchor, the end points it must not cover, and its own label. */
type NoteSpot = { anchor: Point; ends: Point[]; avoid: NoteBox[] };

type Drawn = { body: string; lens: Lens | null; spot?: NoteSpot };

/** The lowest point of an outline (where an area's note hangs, away from its label on top). */
const lowest = (points: readonly Point[]): Point => points.reduce((best, point) => (point[1] > best[1] ? point : best), points[0] ?? [0, 0]);

/**
 * A drawing's note on screen (ticket scl-7rb.13): a dark chip with the
 * shape's colour down its left edge, beside the shape and joined to it by a
 * leader (placement in shared/clip-note.ts, the 3D's own rule).
 */
const noteChip = (note: string, color: string, spot: NoteSpot, others: readonly NoteBox[], ctx: Ctx, noteAt?: Point | null): { svg: string; box: NoteBox | null } => {
  const size = NOTE_SIZE * ctx.u;
  const lines = wrapNote(note, NOTE_MAX_WIDTH * ctx.u, (text) => measureText(text, size));
  if (lines.length === 0) return { svg: "", box: null };
  const padX = size * 0.55;
  const padY = size * 0.4;
  const lineH = size * 1.2;
  const accent = size * 0.22;
  const w = Math.max(...lines.map((line) => measureText(line, size))) + padX * 2 + accent;
  const h = lines.length * lineH + padY * 2;
  // Placed inside the window, in the window's own coordinates.
  const { x: ox, y: oy } = ctx.window;
  const shift = ([x, y]: Point): Point => [x - ox, y - oy];
  const center: Point | undefined = noteAt == null ? undefined : [noteAt[0] * ctx.window.w, noteAt[1] * ctx.window.h];
  const local = placeNote(shift(spot.anchor), { w, h }, { width: ctx.window.w, height: ctx.window.h }, {
    gap: 26 * ctx.u,
    margin: 8 * ctx.u,
    ends: spot.ends.map(shift),
    avoid: [...spot.avoid, ...others].map((other) => ({ ...other, x: other.x - ox, y: other.y - oy })),
    ...(center === undefined ? {} : { center }),
  });
  if (local === null) return { svg: "", box: null };
  const box: NoteBox = { ...local, x: local.x + ox, y: local.y + oy };
  const start = leaderStart(box, spot.anchor);
  const end = leaderEnd(start, spot.anchor, 5 * ctx.u);
  const leader = `M${f(start[0])} ${f(start[1])} L${f(end[0])} ${f(end[1])}`;
  const svg =
    `<g data-note="1">` +
    `<path d="${leader}" fill="none" stroke="#000000" stroke-opacity="0.35" stroke-width="${f(5 * ctx.u)}" stroke-linecap="round"/>` +
    `<path d="${leader}" fill="none" stroke="${color}" stroke-width="${f(2 * ctx.u)}" stroke-linecap="round"/>` +
    `<rect data-note-box="1" x="${f(box.x)}" y="${f(box.y)}" width="${f(box.w)}" height="${f(box.h)}" rx="${f(size * 0.25)}" fill="#0c0c0e" fill-opacity="0.86" stroke="#000000" stroke-opacity="0.3" stroke-width="${f(ctx.u)}"/>` +
    `<rect x="${f(box.x)}" y="${f(box.y)}" width="${f(accent)}" height="${f(box.h)}" fill="${color}"/>` +
    lines
      .map(
        (line, index) =>
          `<text x="${f(box.x + accent + padX)}" y="${f(box.y + padY + index * lineH + size * 0.92)}" font-family="${CLIP_FONT_FAMILY}" font-weight="${CLIP_FONT_WEIGHT}" font-size="${f(size)}" fill="#ffffff">${escapeXml(line)}</text>`,
      )
      .join("") +
    `</g>`;
  return { svg, box };
};

/** Image point (frame units) -> pitch metres; null past the horizon. */
const onGround = (ctx: Ctx, point: Point): Point | null => (ctx.ground === null ? null : project(ctx.ground.toPitch, point));

/** Pitch metres -> output pixels; null past the horizon. */
const groundToScreen = (ctx: Ctx, point: Point): Point | null => {
  if (ctx.ground === null) return null;
  const image = project(ctx.ground.toImage, point);
  return image === null ? null : toScreen(ctx, image);
};

/** Ground metres per output pixel around an image point. */
const metresPerPixel = (ctx: Ctx, image: Point): number | null => {
  if (ctx.ground === null) return null;
  const perFrame = groundScaleAt(ctx.ground, image);
  return perFrame === null ? null : (perFrame * ctx.camera.w) / ctx.width;
};

const imagePolygonToScreen = (ctx: Ctx, points: readonly Point[]): Point[] => points.map((point) => toScreen(ctx, point));

const smoothClosed = (points: readonly Point[]): string => polyline([...points], true);

/**
 * A drawing on the grass. Null when its shape cannot be built (a point past
 * the horizon, a kind whose strokes are already ground-true) - the caller
 * then draws it on the screen plane.
 */
type InkMetrics = {
  /** The nominal width in metres at the path's middle. */
  widthM: number;
  /** Per-point widths in metres: true ground perspective, clamped so a stroke never gets too thin to read or too fat up close. */
  widthAt: InkWidth;
  haloAt: InkWidth;
  headM: number;
  headHalfM: number;
  dashM: number;
  gapM: number;
};

/** A shape's style width (in 720-height pixels) converted to ground metres across the path at its middle. */
const inkMetrics = (ctx: Ctx, item: EditItem, path: readonly Point[]): InkMetrics | null => {
  const frame = inkFrame(path);
  if (frame === null) return null;
  const nx = -frame.tangent[1];
  const ny = frame.tangent[0];
  const a = groundToScreen(ctx, frame.at);
  const across = groundToScreen(ctx, [frame.at[0] + nx * 0.5, frame.at[1] + ny * 0.5]);
  const along = groundToScreen(ctx, [frame.at[0] + frame.tangent[0] * 0.5, frame.at[1] + frame.tangent[1] * 0.5]);
  if (a === null || across === null || along === null) return null;
  const pxAcross = Math.hypot(across[0] - a[0], across[1] - a[1]) / 0.5;
  const pxAlong = Math.hypot(along[0] - a[0], along[1] - a[1]) / 0.5;
  if (!(pxAcross > 1e-6) || !(pxAlong > 1e-6)) return null;
  const mppAcross = 1 / pxAcross;
  const mppAlong = 1 / pxAlong;
  const widthPx = item.style.width * ctx.u;
  const headPx = Math.max(item.style.width * 3.6, 14) * ctx.u;
  const widthM = widthPx * mppAcross;
  if (!(widthM > 0)) return null;
  const minPx = Math.max(widthPx * 0.75, 1.25 * ctx.u);
  const maxPx = Math.max(minPx, widthPx * 1.35);
  const mppAt = (point: Point, tangent: Point): number => {
    const px = -tangent[1];
    const py = tangent[0];
    const p0 = groundToScreen(ctx, point);
    const p1 = groundToScreen(ctx, [point[0] + px * 0.5, point[1] + py * 0.5]);
    if (p0 === null || p1 === null) return mppAcross;
    const scale = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) / 0.5;
    return scale > 1e-6 ? 1 / scale : mppAcross;
  };
  const widthAt: InkWidth = (point, tangent) => {
    const mpp = mppAt(point, tangent);
    return Math.min(maxPx * mpp, Math.max(minPx * mpp, widthM));
  };
  const haloAt: InkWidth = (point, tangent) => widthAt(point, tangent) + 3 * ctx.u * mppAt(point, tangent);
  return {
    widthM,
    widthAt,
    haloAt,
    headM: headPx * mppAlong,
    headHalfM: headPx * 0.55 * mppAcross,
    dashM: widthPx * 2.4 * mppAlong,
    gapM: widthPx * 1.8 * mppAlong,
  };
};

/** Ground polygons projected to one SVG path string (polygons past the horizon are skipped). */
const inkPath = (ctx: Ctx, polygons: readonly InkPolygon[]): string => {
  let d = "";
  for (const polygon of polygons) {
    if (polygon.length < 3) continue;
    const screen: Point[] = [];
    let ok = true;
    for (const point of polygon) {
      const projected = groundToScreen(ctx, point);
      if (projected === null) {
        ok = false;
        break;
      }
      screen.push(projected);
    }
    if (ok) d += `${polyline(screen, true)} `;
  }
  return d.trim();
};

/** A ground polygon's outline in screen pixels, or null past the horizon. */
const groundPolyScreen = (ctx: Ctx, points: readonly Point[]): Point[] | null => {
  const out: Point[] = [];
  for (const point of points) {
    const screen = groundToScreen(ctx, point);
    if (screen === null) return null;
    out.push(screen);
  }
  return out;
};

const drawOnPitch = (item: EditItem, points: Point[], ctx: Ctx): Drawn | null => {
  const ground = ctx.ground;
  if (ground === null) return null;
  const sw = item.style.width * ctx.u;
  const label = item.text;
  const toGround = (list: readonly Point[]): Point[] | null => {
    const out: Point[] = [];
    for (const point of list) {
      const p = onGround(ctx, point);
      if (p === null) return null;
      out.push(p);
    }
    return out;
  };
  const strokeBody = (path: readonly Point[], closed = false): { body: string; metrics: InkMetrics } | null => {
    const metrics = inkMetrics(ctx, item, path);
    if (metrics === null) return null;
    const dash = item.style.dash ? { dash: metrics.dashM, gap: metrics.gapM } : {};
    const halo = inkPath(ctx, inkStroke(path, metrics.haloAt, { closed, ...dash }));
    const colour = inkPath(ctx, inkStroke(path, metrics.widthAt, { closed, ...dash }));
    if (colour === "") return null;
    return {
      body: `${halo !== "" ? `<path d="${halo}" fill="#000000" fill-opacity="0.35"/>` : ""}<path d="${colour}" fill="${item.style.color}"/>`,
      metrics,
    };
  };
  switch (item.kind) {
    case "arrow": {
      const feet = toGround(points);
      if (feet === null || feet.length < 2) return null;
      const [a, b, c] = feet as [Point, Point, Point?];
      if (c !== undefined) {
        // Curved arrows keep the production look: the ground-space bend projected to the screen, with the
        // original screen-space stroke, dashes and head. A ground ribbon distorted the curve's clean shape.
        const control: Point = [2 * b[0] - (a[0] + c[0]) / 2, 2 * b[1] - (a[1] + c[1]) / 2];
        const path: Point[] = [];
        for (let step = 0; step <= 40; step += 1) {
          const t = step / 40;
          const u = 1 - t;
          path.push([u * u * a[0] + 2 * u * t * control[0] + t * t * c[0], u * u * a[1] + 2 * u * t * control[1] + t * t * c[1]]);
        }
        const screenPath = groundPolyScreen(ctx, path);
        if (screenPath === null || screenPath.length < 2) return null;
        const tipImage = points[points.length - 1]!;
        const tip = screenPath[screenPath.length - 1]!;
        const length = Math.max(sw * 3.6, 14 * ctx.u);
        let back = screenPath.length - 2;
        while (back > 0 && Math.hypot(tip[0] - screenPath[back]![0], tip[1] - screenPath[back]![1]) < length) back -= 1;
        const { head: headPath, base } = arrowHead(tip, screenPath[Math.max(0, back)]!, item, ctx);
        const cut = length * 0.75;
        const bodyScreen = screenPath.filter((point) => Math.hypot(tip[0] - point[0], tip[1] - point[1]) > cut);
        bodyScreen.push(base);
        const d = polyline(bodyScreen);
        const end = toScreen(ctx, tipImage);
        return {
          body: halo(d, item, ctx) + `<path d="${d}" fill="none" ${strokeAttrs(item, ctx)}/>` + headPath + hit(d, ctx) + labelBelow(label, end[0], end[1] - sw * 3, item, ctx),
          lens: null,
          spot: { anchor: tip, ends: [screenPath[0]!, tip], avoid: labelBoxes(label, end[0], end[1] - sw * 3, ctx) },
        };
      }
      const path: Point[] = [a, b];
      const metrics = inkMetrics(ctx, item, path);
      if (metrics === null) return null;
      const arrow = inkArrow(path, metrics.widthAt, {
        haloWidth: metrics.haloAt,
        headLength: metrics.headM,
        headWidth: metrics.headHalfM,
        ...(item.style.dash ? { dash: metrics.dashM, gap: metrics.gapM } : {}),
      });
      if (arrow === null) return null;
      const colour = inkPath(ctx, [...arrow.shaft, arrow.head]);
      if (colour === "") return null;
      const haloPath = inkPath(ctx, [...arrow.shaftHalo, arrow.headHalo]);
      const head = inkPath(ctx, [arrow.head]);
      const screenPath = groundPolyScreen(ctx, path);
      if (screenPath === null || screenPath.length < 2) return null;
      const tip = screenPath[screenPath.length - 1]!;
      const start = screenPath[0]!;
      const d = polyline(screenPath);
      const avoid = labelBoxes(label, tip[0], tip[1] - sw * 3, ctx);
      return {
        body:
          (haloPath !== "" ? `<path d="${haloPath}" fill="#000000" fill-opacity="0.35"/>` : "") +
          `<path d="${colour}" fill="${item.style.color}"/>` +
          (head !== ""
            ? `<path d="${head}" fill="${item.style.color}" stroke="#000000" stroke-opacity="0.35" stroke-width="${f(ctx.u * 1.5)}" stroke-linejoin="round"/>`
            : "") +
          hit(d, ctx) +
          labelBelow(label, tip[0], tip[1] - sw * 3, item, ctx),
        lens: null,
        spot: { anchor: tip, ends: [start, tip], avoid },
      };
    }
    case "line": {
      const path = toGround(points);
      if (path === null || path.length < 2) return null;
      const ink = strokeBody(path);
      const screen = groundPolyScreen(ctx, path);
      if (ink === null || screen === null || screen.length < 2) return null;
      const last = screen[screen.length - 1]!;
      const first = screen[0]!;
      return {
        body: ink.body + hit(polyline(screen), ctx) + labelBelow(label, last[0], last[1] - sw * 2, item, ctx),
        lens: null,
        spot: { anchor: last, ends: [first, last], avoid: labelBoxes(label, last[0], last[1] - sw * 2, ctx) },
      };
    }
    case "pen":
      // Freehand pen curves keep the production screen-space stroke: a ribbon distorted their clean look.
      return null;
    case "chain": {
      const path = toGround(points);
      if (path === null || path.length < 2) return null;
      const closed = item.closed === true && path.length >= 3;
      const screen = groundPolyScreen(ctx, path);
      const ink = strokeBody(path, closed);
      if (screen === null || ink === null) return null;
      let body = "";
      if (closed) body += `<path d="${polyline(screen, true)}" ${fillOf(item, true)}/>`;
      body += ink.body;
      const markerPx = Math.max(sw * 1.6, 7 * ctx.u);
      for (const point of points) {
        const foot = onGround(ctx, point);
        const mpp = metresPerPixel(ctx, point);
        if (foot === null || mpp === null) return null;
        const ring = groundCircle(ground, foot, markerPx * mpp, 32);
        if (ring.length < 8) return null;
        body += `<path d="${smoothClosed(imagePolygonToScreen(ctx, ring))}" fill="${item.style.color}" stroke="#000000" stroke-opacity="0.45" stroke-width="${f(ctx.u * 1.5)}"/>`;
      }
      const lastPoint = screen[screen.length - 1]!;
      return {
        body: body + hit(polyline(screen, closed), ctx) + labelBelow(label, lastPoint[0], lastPoint[1] - sw * 3, item, ctx),
        lens: null,
        spot: { anchor: lastPoint, ends: [screen[0] ?? lastPoint, lastPoint], avoid: labelBoxes(label, lastPoint[0], lastPoint[1] - sw * 3, ctx) },
      };
    }
    case "ellipse":
    case "rect": {
      const corners = toGround(points);
      if (corners === null || corners.length < 2) return null;
      const [a, b] = corners as [Point, Point];
      const outline = item.kind === "rect" ? [a, [b[0], a[1]] as Point, b, [a[0], b[1]] as Point] : inkEllipse(a, b, 72);
      const screen = groundPolyScreen(ctx, outline);
      const ink = strokeBody(outline, true);
      if (screen === null || ink === null) return null;
      const d = polyline(screen, true);
      const top = screen.reduce((best, point) => (point[1] < best[1] ? point : best), screen[0]!);
      return {
        body: `<path d="${d}" ${fillOf(item)}/>` + ink.body + hit(d, ctx) + labelBelow(label, top[0], top[1] - sw, item, ctx),
        lens: null,
        spot: { anchor: lowest(screen), ends: [], avoid: labelBoxes(label, top[0], top[1] - sw, ctx) },
      };
    }
    case "zone": {
      const path = toGround(points);
      if (path === null || path.length < 3) return null;
      const screen = groundPolyScreen(ctx, path);
      const ink = strokeBody(path, true);
      if (screen === null || ink === null) return null;
      const d = polyline(screen, true);
      const top = screen.reduce((best, point) => (point[1] < best[1] ? point : best), screen[0]!);
      return {
        body: `<path d="${d}" ${fillOf(item, true)}/>` + ink.body + hit(d, ctx) + labelBelow(label, top[0], top[1] - sw, item, ctx),
        lens: null,
        spot: { anchor: lowest(screen), ends: [], avoid: labelBoxes(label, top[0], top[1] - sw, ctx) },
      };
    }
    case "spotlight": {
      const [feetImage] = points;
      if (feetImage === undefined) return null;
      const feet = onGround(ctx, feetImage);
      const perFrame = groundScaleAt(ground, feetImage);
      if (feet === null || perFrame === null) return null;
      const ringPitch = inkCircle(feet, (item.radius ?? 0.035) * perFrame, 64);
      const ringScreen = groundPolyScreen(ctx, ringPitch);
      const ink = strokeBody(ringPitch, true);
      if (ringScreen === null || ringScreen.length < 24 || ink === null) return null;
      const [cx, cy] = toScreen(ctx, feetImage);
      const xs = ringScreen.map(([x]) => x);
      const left = Math.min(...xs);
      const right = Math.max(...xs);
      const rx = (right - left) / 2;
      let body = "";
      const dim = item.dim ?? 0;
      if (dim > 0) {
        const maskId = `dim-${item.id}`;
        ctx.defs.push(
          `<mask id="${maskId}" maskUnits="userSpaceOnUse" x="0" y="0" width="${f(ctx.width)}" height="${f(ctx.height)}"><rect x="0" y="0" width="${f(ctx.width)}" height="${f(ctx.height)}" fill="#ffffff"/><ellipse cx="${f(cx)}" cy="${f(cy - rx * 1.7)}" rx="${f(rx * 1.45)}" ry="${f(rx * 2.6)}" fill="#000000"/></mask>`,
        );
        body += `<rect x="0" y="0" width="${f(ctx.width)}" height="${f(ctx.height)}" fill="#000000" fill-opacity="${f(dim)}" mask="url(#${maskId})"/>`;
      }
      if (item.beam === true) {
        const gradientId = `beam-${item.id}`;
        ctx.defs.push(
          `<linearGradient id="${gradientId}" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${item.style.color}" stop-opacity="0.45"/><stop offset="1" stop-color="${item.style.color}" stop-opacity="0"/></linearGradient>`,
        );
        const height = rx * 5;
        body += `<path d="M${f(left)} ${f(cy)} L${f(cx - rx * 0.8)} ${f(cy - height)} L${f(cx + rx * 0.8)} ${f(cy - height)} L${f(right)} ${f(cy)} Z" fill="url(#${gradientId})"/>`;
      }
      const ring = polyline(ringScreen, true);
      body +=
        `<path d="${ring}" fill="${item.style.fill ?? item.style.color}" fill-opacity="${f(item.style.fill === null ? 0.22 : item.style.fillOpacity)}"/>` +
        ink.body +
        hit(ring, ctx) +
        labelBelow(label, cx, cy - (item.beam === true ? rx * 5 : rx * 3.4), item, ctx);
      return {
        body,
        lens: null,
        spot: { anchor: lowest(ringScreen), ends: [], avoid: labelBoxes(label, cx, cy - (item.beam === true ? rx * 5 : rx * 3.4), ctx) },
      };
    }
    default:
      return null;
  }
};

const drawItem = (item: EditItem, points: Point[], ctx: Ctx): Drawn => {
  if (item.plane === "pitch") {
    const onPitch = drawOnPitch(item, points, ctx);
    if (onPitch !== null) return onPitch;
  }
  const screen = points.map((point) => toScreen(ctx, point));
  const sw = item.style.width * ctx.u;
  const label = item.kind === "tag" || item.kind === "text" ? undefined : item.text;
  const lastPoint = screen[screen.length - 1] ?? [0, 0];
  switch (item.kind) {
    case "arrow": {
      const [a, b, c] = screen;
      if (a === undefined || b === undefined) return { body: "", lens: null };
      if (c === undefined) {
        const { head, base } = arrowHead(b, a, item, ctx);
        const d = `M${f(a[0])} ${f(a[1])} L${f(base[0])} ${f(base[1])}`;
        return {
          body: halo(d, item, ctx) + `<path d="${d}" fill="none" ${strokeAttrs(item, ctx)}/>` + head + hit(polyline([a, b]), ctx) + labelBelow(label, b[0], b[1] - sw * 3, item, ctx),
          lens: null,
          spot: { anchor: b, ends: [a, b], avoid: labelBoxes(label, b[0], b[1] - sw * 3, ctx) },
        };
      }
      // Curved: the bend handle is a point the curve passes through.
      const control: Point = [2 * b[0] - (a[0] + c[0]) / 2, 2 * b[1] - (a[1] + c[1]) / 2];
      const { head, base } = arrowHead(c, control, item, ctx);
      const d = `M${f(a[0])} ${f(a[1])} Q${f(control[0])} ${f(control[1])} ${f(base[0])} ${f(base[1])}`;
      return {
        body: halo(d, item, ctx) + `<path d="${d}" fill="none" ${strokeAttrs(item, ctx)}/>` + head + hit(d, ctx) + labelBelow(label, c[0], c[1] - sw * 3, item, ctx),
        lens: null,
        spot: { anchor: c, ends: [a, c], avoid: labelBoxes(label, c[0], c[1] - sw * 3, ctx) },
      };
    }
    case "line":
    case "pen": {
      const d = polyline(screen);
      return {
        body: halo(d, item, ctx) + `<path d="${d}" fill="none" ${strokeAttrs(item, ctx)}/>` + hit(d, ctx) + labelBelow(label, lastPoint[0], lastPoint[1] - sw * 2, item, ctx),
        lens: null,
        spot: { anchor: lastPoint, ends: [screen[0] ?? lastPoint, lastPoint], avoid: labelBoxes(label, lastPoint[0], lastPoint[1] - sw * 2, ctx) },
      };
    }
    case "chain": {
      const closed = item.closed === true && screen.length >= 3;
      const d = polyline(screen, closed);
      const fill = closed ? `<path d="${d}" ${fillOf(item, true)} stroke="none"/>` : "";
      const markers = screen
        .map(([x, y]) => `<circle cx="${f(x)}" cy="${f(y)}" r="${f(Math.max(sw * 1.6, 7 * ctx.u))}" fill="${item.style.color}" stroke="#000000" stroke-opacity="0.45" stroke-width="${f(ctx.u * 1.5)}"/>`)
        .join("");
      return {
        body: fill + halo(d, item, ctx) + `<path d="${d}" fill="none" ${strokeAttrs(item, ctx)}/>` + markers + hit(d, ctx) + labelBelow(label, lastPoint[0], lastPoint[1] - sw * 3, item, ctx),
        lens: null,
        spot: { anchor: lastPoint, ends: [screen[0] ?? lastPoint, lastPoint], avoid: labelBoxes(label, lastPoint[0], lastPoint[1] - sw * 3, ctx) },
      };
    }
    case "ellipse":
    case "rect": {
      const [a, b] = screen;
      if (a === undefined || b === undefined) return { body: "", lens: null };
      const x = Math.min(a[0], b[0]);
      const y = Math.min(a[1], b[1]);
      const w = Math.abs(b[0] - a[0]);
      const h = Math.abs(b[1] - a[1]);
      const d =
        item.kind === "rect"
          ? `M${f(x)} ${f(y)} H${f(x + w)} V${f(y + h)} H${f(x)} Z`
          : `M${f(x)} ${f(y + h / 2)} A${f(w / 2)} ${f(h / 2)} 0 1 0 ${f(x + w)} ${f(y + h / 2)} A${f(w / 2)} ${f(h / 2)} 0 1 0 ${f(x)} ${f(y + h / 2)} Z`;
      return {
        body: halo(d, item, ctx) + `<path d="${d}" ${fillOf(item)} ${strokeAttrs(item, ctx)}/>` + hit(d, ctx) + labelBelow(label, x + w / 2, y - sw, item, ctx),
        lens: null,
        spot: { anchor: [x + w / 2, y + h], ends: [], avoid: labelBoxes(label, x + w / 2, y - sw, ctx) },
      };
    }
    case "zone": {
      const d = polyline(screen, true);
      const top = screen.reduce((best, point) => (point[1] < best[1] ? point : best), screen[0] ?? [0, 0]);
      return {
        body: `<path d="${d}" ${fillOf(item, true)} ${strokeAttrs(item, ctx)}/>` + hit(d, ctx) + labelBelow(label, top[0], top[1] - sw, item, ctx),
        lens: null,
        spot: { anchor: lowest(screen), ends: [], avoid: labelBoxes(label, top[0], top[1] - sw, ctx) },
      };
    }
    case "spotlight": {
      const [center] = screen;
      if (center === undefined) return { body: "", lens: null };
      const rx = frameLength(ctx, item.radius ?? 0.035);
      const ry = rx * 0.38;
      const [cx, cy] = center;
      let body = "";
      const dim = item.dim ?? 0;
      if (dim > 0) {
        const maskId = `dim-${item.id}`;
        ctx.defs.push(
          `<mask id="${maskId}" maskUnits="userSpaceOnUse" x="0" y="0" width="${f(ctx.width)}" height="${f(ctx.height)}"><rect x="0" y="0" width="${f(ctx.width)}" height="${f(ctx.height)}" fill="#ffffff"/><ellipse cx="${f(cx)}" cy="${f(cy - rx * 1.7)}" rx="${f(rx * 1.45)}" ry="${f(rx * 2.6)}" fill="#000000"/></mask>`,
        );
        body += `<rect x="0" y="0" width="${f(ctx.width)}" height="${f(ctx.height)}" fill="#000000" fill-opacity="${f(dim)}" mask="url(#${maskId})"/>`;
      }
      if (item.beam === true) {
        const gradientId = `beam-${item.id}`;
        ctx.defs.push(
          `<linearGradient id="${gradientId}" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${item.style.color}" stop-opacity="0.45"/><stop offset="1" stop-color="${item.style.color}" stop-opacity="0"/></linearGradient>`,
        );
        const height = rx * 5;
        body += `<path d="M${f(cx - rx)} ${f(cy)} L${f(cx - rx * 0.8)} ${f(cy - height)} L${f(cx + rx * 0.8)} ${f(cy - height)} L${f(cx + rx)} ${f(cy)} Z" fill="url(#${gradientId})"/>`;
      }
      const ring = `M${f(cx - rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx + rx)} ${f(cy)} A${f(rx)} ${f(ry)} 0 1 0 ${f(cx - rx)} ${f(cy)} Z`;
      body +=
        halo(ring, item, ctx) +
        `<path d="${ring}" fill="${item.style.fill ?? item.style.color}" fill-opacity="${f(item.style.fill === null ? 0.22 : item.style.fillOpacity)}" ${strokeAttrs(item, ctx)}/>` +
        hit(ring, ctx) +
        labelBelow(label, cx, cy - (item.beam === true ? rx * 5 : rx * 3.4), item, ctx);
      return { body, lens: null, spot: { anchor: [cx, cy + ry], ends: [], avoid: labelBoxes(label, cx, cy - (item.beam === true ? rx * 5 : rx * 3.4), ctx) } };
    }
    case "tag": {
      const [anchor] = screen;
      if (anchor === undefined) return { body: "", lens: null };
      const words = (item.text ?? "").trim() || " ";
      return {
        body: pill(words, anchor[0], anchor[1], item.style.color, 22 * ctx.u, ctx, true),
        lens: null,
        spot: { anchor, ends: [], avoid: [pillBox(words, anchor[0], anchor[1], 22 * ctx.u, true)] },
      };
    }
    case "text": {
      const [anchor, target] = screen;
      if (anchor === undefined) return { body: "", lens: null };
      const size = 24 * ctx.u;
      const lines = (item.text ?? "").split("\n").map((line) => line.trimEnd());
      const lineH = size * 1.2;
      const padX = size * 0.6;
      const padY = size * 0.45;
      const accent = size * 0.22;
      const width = Math.max(...lines.map((line) => measureText(line, size)), size) + padX * 2 + accent;
      const height = lines.length * lineH + padY * 2;
      // The anchor is the box's centre.
      const left = anchor[0] - width / 2;
      const top = anchor[1] - height / 2;
      let body = "";
      if (target !== undefined) {
        const d = `M${f(anchor[0])} ${f(anchor[1])} L${f(target[0])} ${f(target[1])}`;
        body +=
          halo(d, item, ctx) +
          `<path d="${d}" fill="none" ${strokeAttrs(item, ctx, Math.max(2 * ctx.u, sw * 0.5))}/>` +
          `<circle cx="${f(target[0])}" cy="${f(target[1])}" r="${f(Math.max(5 * ctx.u, sw))}" fill="${item.style.color}" stroke="#000000" stroke-opacity="0.4" stroke-width="${f(ctx.u * 1.5)}"/>`;
      }
      body +=
        `<rect x="${f(left)}" y="${f(top)}" width="${f(width)}" height="${f(height)}" rx="${f(size * 0.25)}" fill="#0c0c0e" fill-opacity="0.82"/>` +
        `<rect x="${f(left)}" y="${f(top)}" width="${f(accent)}" height="${f(height)}" fill="${item.style.color}"/>` +
        lines
          .map(
            (line, index) =>
              `<text x="${f(left + accent + padX)}" y="${f(top + padY + index * lineH + size * 0.92)}" font-family="${CLIP_FONT_FAMILY}" font-weight="${CLIP_FONT_WEIGHT}" font-size="${f(size)}" fill="#ffffff">${escapeXml(line)}</text>`,
          )
          .join("");
      return { body, lens: null, spot: { anchor: [anchor[0], top + height], ends: target === undefined ? [] : [target], avoid: [{ x: left, y: top, w: width, h: height }] } };
    }
    case "magnifier": {
      const [region, lensCenter] = screen;
      const [regionPoint] = points;
      if (region === undefined || lensCenter === undefined || regionPoint === undefined) return { body: "", lens: null };
      const radius = item.radius ?? 0.09;
      const zoom = item.zoom ?? 2;
      const r = frameLength(ctx, radius);
      const sourceR = radius / zoom;
      // The picture's own width / height (the output's may differ: a cropped format).
      const aspect = ctx.width / ctx.camera.w / (ctx.height / ctx.camera.h);
      const regionR = r / zoom;
      const dx = lensCenter[0] - region[0];
      const dy = lensCenter[1] - region[1];
      const distance = Math.hypot(dx, dy);
      let connector = "";
      if (distance > r + regionR) {
        const ux = dx / distance;
        const uy = dy / distance;
        connector = `<path d="M${f(region[0] + ux * regionR)} ${f(region[1] + uy * regionR)} L${f(lensCenter[0] - ux * r)} ${f(lensCenter[1] - uy * r)}" fill="none" ${strokeAttrs(item, ctx, Math.max(2 * ctx.u, sw * 0.4))}/>`;
      }
      const ring = `<circle cx="${f(lensCenter[0])}" cy="${f(lensCenter[1])}" r="${f(r)}" fill="none" stroke="#000000" stroke-opacity="0.35" stroke-width="${f(sw + 3 * ctx.u)}"/><circle cx="${f(lensCenter[0])}" cy="${f(lensCenter[1])}" r="${f(r)}" fill="none" ${strokeAttrs({ ...item, style: { ...item.style, dash: false } }, ctx)}/>`;
      const regionRing = `<circle cx="${f(region[0])}" cy="${f(region[1])}" r="${f(regionR)}" fill="none" ${strokeAttrs(item, ctx, Math.max(2 * ctx.u, sw * 0.4))}/>`;
      const hitLens = ctx.hitAreas ? `<circle cx="${f(lensCenter[0])}" cy="${f(lensCenter[1])}" r="${f(r)}" fill="#000000" fill-opacity="0" pointer-events="all"/>` : "";
      return {
        body: connector + regionRing + ring + hitLens + labelBelow(label, lensCenter[0], lensCenter[1] - r - sw, item, ctx),
        lens: {
          id: item.id,
          circle: { cx: lensCenter[0], cy: lensCenter[1], r },
          source: { x: regionPoint[0] - sourceR, y: regionPoint[1] - sourceR * aspect, w: sourceR * 2, h: sourceR * 2 * aspect },
          opacity: 1,
        },
      };
    }
  }
};

/**
 * The overlay, camera and lenses of a clip edit at one moment, for an
 * output of `size` pixels. Items are drawn in document order (later items
 * on top).
 */
export const renderScene = (edit: ClipEdit, timeline: Timeline, moment: Moment, size: Size, options: SceneOptions = {}): Scene => {
  const camera = options.frame ?? (options.fullFrame === true ? FULL_FRAME : cameraAt(edit, moment.source));
  // The camera of the frame on screen: its own calibration, the tracking's measured camera, else the calibration then.
  const ground = groundMappingAt(edit, options.tracking ?? [], moment.source);
  const window = options.window ?? { x: 0, y: 0, w: size.width, h: size.height };
  // One "pixel of a 720-high output": a landscape output's height, a portrait one's width.
  const u = Math.min(window.w, window.h) / 720;
  const ctx: Ctx = { width: size.width, height: size.height, window, camera, u, defs: [], hitAreas: options.hitAreas === true, ground };
  const groups: string[] = [];
  const lenses: Lens[] = [];
  const shown: { item: EditItem; drawn: Drawn; alpha: number }[] = [];
  for (const item of edit.items) {
    let opacity = itemOpacity(item, timeline, moment);
    if (opacity <= 0 && options.ghost?.has(item.id) === true) opacity = 0.35;
    if (opacity <= 0) continue;
    const points = pointsAt(item, moment.source);
    const drawn = drawItem(item, points, ctx);
    if (drawn.body === "") continue;
    shown.push({ item, drawn, alpha: opacity * item.style.opacity });
  }
  // A note the person chose to show sits beside its shape and fades with it (ticket scl-7rb.13),
  // clear of every shape's label and of the notes placed before it.
  const taken: NoteBox[] = shown.flatMap(({ drawn }) => drawn.spot?.avoid ?? []);
  for (const { item, drawn, alpha } of shown) {
    const note = item.kind === "magnifier" ? null : shownNote(item);
    let body = drawn.body;
    if (note !== null && drawn.spot !== undefined) {
      const chip = noteChip(note, item.style.color, drawn.spot, taken, ctx, item.noteAt);
      body += chip.svg;
      if (chip.box !== null) taken.push(chip.box);
    }
    groups.push(`<g data-item="${escapeXml(item.id)}" opacity="${f(alpha)}">${body}</g>`);
    if (drawn.lens !== null) lenses.push({ ...drawn.lens, opacity: alpha });
  }
  const defs = ctx.defs.length > 0 ? `<defs>${ctx.defs.join("")}</defs>` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${f(size.width)}" height="${f(size.height)}" viewBox="0 0 ${f(size.width)} ${f(size.height)}">${defs}${groups.join("")}</svg>`;
  return { svg, camera, lenses };
};
