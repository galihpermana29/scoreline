/**
 * The clip edit document (epic scl-lvy, ticket scl-lvy.4): the drawings,
 * zoom moves, freezes, slow stretches, trim and notes laid over one clip.
 * It is the source of truth for the editor and for the render, and an
 * agent may write it by hand - `docs/clip-edit-format.md` documents every
 * field for that reader, and `validateClipEdit` is the authority both the
 * server (PUT answers 422 with its list) and the editor use.
 *
 * Units, everywhere:
 * - times are SOURCE clip seconds (0 = the clip's first frame), never
 *   output seconds - the output timeline is derived (clip-timeline.ts);
 * - coordinates are normalised to the source frame: [0, 0] top-left,
 *   [1, 1] bottom-right;
 * - pixel sizes (line width, text size) are pixels of a 720-high output and
 *   scale with the output height.
 *
 * Pure data and pure functions only: imported by the app (bundler) and the
 * self-hosted server (NodeNext), so no DOM and no Node APIs here.
 */

import { validateFormat, type ClipFormat } from "./clip-format.js";
import { MAX_NOTE } from "./clip-note.js";
import { CAMERA_LIMITS, calibrationProblem, PITCH_LENGTH, PITCH_PRESETS, PITCH_WIDTH, type PitchCalibration } from "./clip-pitch.js";

export const CLIP_EDIT_VERSION = 1;

export const ITEM_KINDS = [
  "arrow",
  "line",
  "pen",
  "chain",
  "ellipse",
  "rect",
  "zone",
  "spotlight",
  "tag",
  "text",
  "magnifier",
] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export const EASES = ["linear", "ease"] as const;
export type Ease = (typeof EASES)[number];

/** "screen" = drawn flat on the picture; "pitch" = lying on the grass in perspective (needs the document's pitch calibration). */
export type Plane = "screen" | "pitch";
export const PLANES = ["screen", "pitch"] as const;

/** The kinds that can lie on the pitch; labels, callouts and lenses always face the viewer. */
export const PITCH_KINDS: ReadonlySet<ItemKind> = new Set(["arrow", "line", "pen", "chain", "ellipse", "rect", "zone", "spotlight"]);

export type Point = [number, number];

export type Keyframe = { t: number; points: Point[]; ease: Ease };

export type Style = {
  /** `#rrggbb`. */
  color: string;
  /** Stroke width in pixels of a 720-high output. */
  width: number;
  dash: boolean;
  /** Fill colour `#rrggbb`, or null for no fill. */
  fill: string | null;
  /** Opacity of the fill alone, 0..1. */
  fillOpacity: number;
  /** Opacity of the whole drawing, 0..1. */
  opacity: number;
  /** Seconds of fade in after `from` and fade out before `to`, in output time. */
  fade: number;
};

export type EditItem = {
  id: string;
  kind: ItemKind;
  from: number;
  to: number;
  style: Style;
  /** The words of a tag or text callout; an optional label on every other kind. */
  text?: string;
  plane: Plane;
  keyframes: Keyframe[];
  /** chain: join the last marker back to the first and fill the shape. */
  closed?: boolean;
  /** spotlight ring / magnifier lens radius, in frame widths. */
  radius?: number;
  /** spotlight: a vertical beam of light above the ring. */
  beam?: boolean;
  /** spotlight: how dark the rest of the frame gets, 0..0.85. */
  dim?: number;
  /** magnifier: how much the lens enlarges, 1.5..4. */
  zoom?: number;
  /**
   * arrow: a path through the air (a lofted ball) instead of a line on the
   * grass (ticket scl-hyt.8, shared/clip-air.ts). `peak`: its highest point
   * in metres; left out, it follows the drawn bend.
   */
  air?: { peak?: number };
  /**
   * What the person means by this shape (ticket scl-7rb.13): an instruction
   * the director agent reads about it, and - with `noteOnScreen` - a label
   * stuck to it on the footage and on the 3D grass. Every kind but magnifier.
   */
  note?: string;
  /** Shows `note` on screen beside the shape; off (or left out) keeps it for the agent only. */
  noteOnScreen?: boolean;
};

/** The visible rectangle at a time: top-left x/y and width, in frame units; height = width. */
export type CameraKeyframe = { t: number; x: number; y: number; w: number; ease: Ease };

export type Freeze = { kind: "freeze"; at: number; hold: number };
export type Slow = { kind: "slow"; from: number; to: number; rate: SlowRate };
/**
 * A 3D moment: inside [from, to] the edited video turns into the 3D scene
 * of that stretch (docs/clip-scene3d-format.md), with a camera move in and
 * out. The 3D scene owns the pacing there, so no slow stretch or other 3D
 * moment may overlap it. A freeze inside it holds the 3D play at its
 * instant; one at its `from` holds the footage before the 3D (ticket
 * scl-45d.4).
 */
export type Moment3d = { kind: "3d"; from: number; to: number };
export type TimeEffect = Freeze | Slow | Moment3d;

/**
 * Drawings attached to a freeze (ticket scl-45d.1). A drawing whose `from`
 * and `to` are both exactly a freeze's `at` is on screen for exactly that
 * freeze (it appears as the picture stops and is gone as play resumes), so
 * the format needs no extra field: the editor calls such a drawing
 * "attached" and moves it with its freeze. Several freezes at one moment add
 * up, and a drawing attached there stays through all of them.
 */
const SAME_MOMENT = 0.0005;

/** The playhead counts as "on a freeze" within this many source seconds of its moment (the scene's own visibility slack). */
export const ON_FREEZE_SECONDS = 0.0015;

/** Every freeze set at source time `at` (within `slack`), in document order, with its index in `time`. */
export const freezesAt = (doc: Pick<ClipEdit, "time">, at: number, slack = SAME_MOMENT): { index: number; freeze: Freeze }[] =>
  doc.time.flatMap((effect, index) => (effect.kind === "freeze" && Math.abs(effect.at - at) <= slack ? [{ index, freeze: effect }] : []));

/** The freeze moment a drawing is attached to, or null for an ordinary drawing. */
export const attachedAt = (doc: Pick<ClipEdit, "time">, item: Pick<EditItem, "from" | "to">): number | null => {
  if (Math.abs(item.to - item.from) > SAME_MOMENT) return null;
  return freezesAt(doc, item.from)[0]?.freeze.at ?? null;
};

/** The output seconds the freezes at one moment hold, together. */
export const holdAt = (doc: Pick<ClipEdit, "time">, at: number): number => freezesAt(doc, at).reduce((sum, entry) => sum + entry.freeze.hold, 0);

/** A 3D moment's length in source seconds: [min, max]. */
export const MOMENT3D_SECONDS: [number, number] = [1, 30];

/** The document's 3D moments, in time order. */
export const moments3dOf = (doc: Pick<ClipEdit, "time">): Moment3d[] =>
  doc.time.filter((effect): effect is Moment3d => effect.kind === "3d").sort((a, b) => a.from - b.from);
/** How high (metres) the top of an arrow in the air may be. */
export const AIR_PEAK_RANGE = [0.5, 20] as const;
export const SLOW_RATES = [0.5, 0.25] as const;
export type SlowRate = (typeof SLOW_RATES)[number];

export type Note = { t: number; text: string; tags: string[] };

export type ClipEdit = {
  version: typeof CLIP_EDIT_VERSION;
  clipId: string;
  trim: { start: number; end: number };
  camera: CameraKeyframe[];
  time: TimeEffect[];
  items: EditItem[];
  notes: Note[];
  /** Four picture points on known pitch markings; drawings with plane "pitch" lie on the grass through it. */
  pitch?: PitchCalibration;
  /** More calibrations, each set at its own moment (`at`), for a camera that pans, zooms or cuts. */
  pitches?: PitchCalibration[];
  /** The edited video's ratio and how its crop frame moves (shared/clip-format.ts); left out = the clip's own frame. */
  format?: ClipFormat;
};

/** At most this many calibrations per document (`pitch` plus `pitches`). */
export const MAX_CALIBRATIONS = 40;

/** Every calibration of a document, in time order (one without `at` first). */
export const calibrationsOf = (doc: Pick<ClipEdit, "pitch" | "pitches">): PitchCalibration[] =>
  doc.pitch === undefined ? [] : [doc.pitch, ...(doc.pitches ?? [])].sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity));

/**
 * The calibration that applies at source time `t`: the latest one set at
 * or before `t`, else the earliest. A document with one calibration uses
 * it throughout, exactly as before calibrations had times.
 */
export const calibrationAt = (doc: Pick<ClipEdit, "pitch" | "pitches">, t: number): PitchCalibration | undefined => {
  const all = calibrationsOf(doc);
  let found = all[0];
  for (const calibration of all) if ((calibration.at ?? -Infinity) <= t + 1e-6) found = calibration;
  return found;
};

// ---------- limits ----------

export const MIN_CAMERA_W = 0.25;
export const MAX_FREEZE_HOLD = 30;
export const MAX_ITEMS = 400;
export const MAX_POINTS = 2000;
export const MAX_TEXT = 500;
export const MIN_TRIM_SECONDS = 0.5;

/** How many points each kind takes per keyframe: [min, max]. */
export const POINT_COUNTS: Record<ItemKind, [number, number]> = {
  arrow: [2, 3],
  line: [2, 2],
  pen: [2, MAX_POINTS],
  chain: [2, 64],
  ellipse: [2, 2],
  rect: [2, 2],
  zone: [3, 64],
  spotlight: [1, 1],
  tag: [1, 1],
  text: [1, 2],
  magnifier: [2, 2],
};

/** Football telestration conventions: yellow for the attack, red for threats, white for neutral marks. */
export const PALETTE = ["#ffd60a", "#ffffff", "#ff453a", "#0a84ff", "#30d158", "#bf5af2"] as const;

export const defaultStyle = (kind: ItemKind): Style => {
  const filled = kind === "zone";
  return {
    color: kind === "spotlight" ? "#ffffff" : "#ffd60a",
    width: kind === "pen" ? 5 : 6,
    dash: false,
    fill: filled ? "#ffd60a" : null,
    fillOpacity: 0.3,
    opacity: 1,
    // New drawings pop in and out; a fade is opt-in per drawing (ticket scl-45d.4).
    fade: 0,
  };
};

/** The document a clip with no edit yet starts from: the whole clip, nothing drawn. */
export const starterEdit = (clipId: string, durationSeconds: number): ClipEdit => ({
  version: CLIP_EDIT_VERSION,
  clipId,
  trim: { start: 0, end: round3(Math.max(0, durationSeconds)) },
  camera: [],
  time: [],
  items: [],
  notes: [],
});

// ---------- small numeric helpers ----------

export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
export const round3 = (value: number): number => Math.round(value * 1000) / 1000;
export const round4 = (value: number): number => Math.round(value * 10000) / 10000;

/** Easing between keyframes: linear, or a smooth ease-in-out (cubic). */
export const applyEase = (ease: Ease, progress: number): number => {
  const p = clamp(progress, 0, 1);
  if (ease === "linear") return p;
  return p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2;
};

const byTime = <T extends { t: number }>(list: readonly T[]): T[] => [...list].sort((a, b) => a.t - b.t);

/**
 * An item's points at a source time: held at the first keyframe before it,
 * held at the last after it, and glided in between with the earlier
 * keyframe's ease.
 */
export const pointsAt = (item: EditItem, t: number): Point[] => {
  const keys = byTime(item.keyframes);
  const first = keys[0];
  if (first === undefined) return [];
  if (keys.length === 1 || t <= first.t) return first.points.map(([x, y]) => [x, y]);
  for (let index = 0; index < keys.length - 1; index += 1) {
    const a = keys[index]!;
    const b = keys[index + 1]!;
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      const p = span <= 0 ? 1 : applyEase(a.ease, (t - a.t) / span);
      return a.points.map(([ax, ay], point) => {
        const [bx, by] = b.points[point] ?? [ax, ay];
        return [ax + (bx - ax) * p, ay + (by - ay) * p];
      });
    }
  }
  return keys[keys.length - 1]!.points.map(([x, y]) => [x, y]);
};

export type CameraRect = { x: number; y: number; w: number; h: number };

export const FULL_FRAME: CameraRect = { x: 0, y: 0, w: 1, h: 1 };

/** Keeps a camera rectangle legal: at least a quarter of the frame wide, inside the frame. */
export const clampCamera = (rect: { x: number; y: number; w: number }): CameraRect => {
  const w = clamp(rect.w, MIN_CAMERA_W, 1);
  return { x: clamp(rect.x, 0, 1 - w), y: clamp(rect.y, 0, 1 - w), w, h: w };
};

/** The visible rectangle at a source time; the full frame when there are no camera keyframes. */
export const cameraAt = (edit: Pick<ClipEdit, "camera">, t: number): CameraRect => {
  const keys = byTime(edit.camera);
  const first = keys[0];
  if (first === undefined) return FULL_FRAME;
  if (keys.length === 1 || t <= first.t) return clampCamera(first);
  for (let index = 0; index < keys.length - 1; index += 1) {
    const a = keys[index]!;
    const b = keys[index + 1]!;
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      const p = span <= 0 ? 1 : applyEase(a.ease, (t - a.t) / span);
      return clampCamera({ x: a.x + (b.x - a.x) * p, y: a.y + (b.y - a.y) * p, w: a.w + (b.w - a.w) * p });
    }
  }
  return clampCamera(keys[keys.length - 1]!);
};

// ---------- validation ----------

export type EditProblem = { path: string; message: string };

const COLOR = /^#[0-9a-fA-F]{6}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{1,40}$/;

type Ctx = { problems: EditProblem[]; duration: number | null; hasPitch: boolean };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const num = (ctx: Ctx, value: unknown, path: string, min: number, max: number): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    ctx.problems.push({ path, message: "must be a number" });
    return null;
  }
  if (value < min || value > max) {
    ctx.problems.push({ path, message: `must be between ${min} and ${max}` });
    return null;
  }
  return value;
};

/** A clip time: 0..duration (a hair of slack for rounding), or 0..3600 when the duration is unknown. */
const time = (ctx: Ctx, value: unknown, path: string): number | null =>
  num(ctx, value, path, 0, ctx.duration === null ? 3600 : round3(ctx.duration + 0.05));

const oneOf = <T extends string | number>(ctx: Ctx, value: unknown, path: string, options: readonly T[]): T | null => {
  if (!options.includes(value as T)) {
    ctx.problems.push({ path, message: `must be one of ${options.map((option) => JSON.stringify(option)).join(", ")}` });
    return null;
  }
  return value as T;
};

const list = (ctx: Ctx, value: unknown, path: string, max: number): unknown[] | null => {
  if (!Array.isArray(value)) {
    ctx.problems.push({ path, message: "must be an array" });
    return null;
  }
  if (value.length > max) {
    ctx.problems.push({ path, message: `must have at most ${max} entries` });
    return null;
  }
  return value;
};

const optionalBool = (ctx: Ctx, value: unknown, path: string): void => {
  if (value !== undefined && typeof value !== "boolean") ctx.problems.push({ path, message: "must be true or false" });
};

const validateStyle = (ctx: Ctx, value: unknown, path: string): void => {
  if (!isObject(value)) {
    ctx.problems.push({ path, message: "must be an object" });
    return;
  }
  if (typeof value["color"] !== "string" || !COLOR.test(value["color"])) {
    ctx.problems.push({ path: `${path}.color`, message: 'must be a colour like "#ffd60a"' });
  }
  num(ctx, value["width"], `${path}.width`, 1, 40);
  if (typeof value["dash"] !== "boolean") ctx.problems.push({ path: `${path}.dash`, message: "must be true or false" });
  const fill = value["fill"];
  if (fill !== null && (typeof fill !== "string" || !COLOR.test(fill))) {
    ctx.problems.push({ path: `${path}.fill`, message: 'must be null or a colour like "#ffd60a"' });
  }
  num(ctx, value["fillOpacity"], `${path}.fillOpacity`, 0, 1);
  num(ctx, value["opacity"], `${path}.opacity`, 0, 1);
  num(ctx, value["fade"], `${path}.fade`, 0, 5);
};

const validatePoint = (ctx: Ctx, value: unknown, path: string): void => {
  if (!Array.isArray(value) || value.length !== 2) {
    ctx.problems.push({ path, message: "must be a point [x, y]" });
    return;
  }
  // A little outside the frame is allowed: an arrow may point off screen.
  num(ctx, value[0], `${path}[0]`, -0.5, 1.5);
  num(ctx, value[1], `${path}[1]`, -0.5, 1.5);
};

const article = (word: string | null): string => (word !== null && /^[aeiou]/.test(word) ? `an ${word}` : `a ${word ?? "drawing"}`);

const validateItem = (ctx: Ctx, value: unknown, path: string, ids: Set<string>): void => {
  if (!isObject(value)) {
    ctx.problems.push({ path, message: "must be an object" });
    return;
  }
  const id = value["id"];
  if (typeof id !== "string" || !ITEM_ID.test(id)) {
    ctx.problems.push({ path: `${path}.id`, message: "must be 1-40 letters, digits, - or _" });
  } else if (ids.has(id)) {
    ctx.problems.push({ path: `${path}.id`, message: `duplicates another item's id "${id}"` });
  } else ids.add(id);
  const kind = oneOf(ctx, value["kind"], `${path}.kind`, ITEM_KINDS);
  const from = time(ctx, value["from"], `${path}.from`);
  const to = time(ctx, value["to"], `${path}.to`);
  if (from !== null && to !== null && to < from) ctx.problems.push({ path: `${path}.to`, message: "must not be before from" });
  validateStyle(ctx, value["style"], `${path}.style`);
  const plane = oneOf(ctx, value["plane"], `${path}.plane`, PLANES);
  if (plane === "pitch") {
    if (kind !== null && !PITCH_KINDS.has(kind)) {
      ctx.problems.push({ path: `${path}.plane`, message: `${article(kind)} always faces the viewer; use "screen"` });
    } else if (!ctx.hasPitch) {
      ctx.problems.push({ path: `${path}.plane`, message: '"pitch" needs the document\'s pitch calibration (the top-level "pitch" field)' });
    }
  }
  const textValue = value["text"];
  if (textValue !== undefined && (typeof textValue !== "string" || textValue.length > MAX_TEXT)) {
    ctx.problems.push({ path: `${path}.text`, message: `must be a string of at most ${MAX_TEXT} characters` });
  }
  if ((kind === "tag" || kind === "text") && (typeof textValue !== "string" || textValue.trim() === "")) {
    ctx.problems.push({ path: `${path}.text`, message: `${article(kind)} needs its words` });
  }
  const noteValue = value["note"];
  if (noteValue !== undefined && (typeof noteValue !== "string" || noteValue.length > MAX_NOTE)) {
    ctx.problems.push({ path: `${path}.note`, message: `must be a string of at most ${MAX_NOTE} characters` });
  }
  optionalBool(ctx, value["noteOnScreen"], `${path}.noteOnScreen`);
  if (kind === "magnifier") {
    for (const field of ["note", "noteOnScreen"] as const) {
      if (value[field] !== undefined) ctx.problems.push({ path: `${path}.${field}`, message: "a magnifier takes no note" });
    }
  }
  optionalBool(ctx, value["closed"], `${path}.closed`);
  optionalBool(ctx, value["beam"], `${path}.beam`);
  if (value["radius"] !== undefined) num(ctx, value["radius"], `${path}.radius`, 0.005, 0.5);
  if (value["dim"] !== undefined) num(ctx, value["dim"], `${path}.dim`, 0, 0.85);
  if (value["zoom"] !== undefined) num(ctx, value["zoom"], `${path}.zoom`, 1.5, 4);
  const air = value["air"];
  if (air !== undefined) {
    if (!isObject(air)) ctx.problems.push({ path: `${path}.air`, message: "must be an object {peak}, or left out" });
    else if (air["peak"] !== undefined) num(ctx, air["peak"], `${path}.air.peak`, ...AIR_PEAK_RANGE);
    if (kind !== null && kind !== "arrow") ctx.problems.push({ path: `${path}.air`, message: "only an arrow can be in the air" });
    else if (!ctx.hasPitch) ctx.problems.push({ path: `${path}.air`, message: 'needs the document\'s pitch calibration (the top-level "pitch" field)' });
  }

  const keyframes = list(ctx, value["keyframes"], `${path}.keyframes`, 200);
  if (keyframes === null) return;
  if (keyframes.length === 0) ctx.problems.push({ path: `${path}.keyframes`, message: "needs at least one keyframe" });
  const [minPoints, maxPoints] = kind === null ? [1, MAX_POINTS] : POINT_COUNTS[kind];
  const needPoints = kind === "chain" && value["closed"] === true ? Math.max(3, minPoints) : minPoints;
  let pointCount: number | null = null;
  let lastT = -Infinity;
  keyframes.forEach((key, index) => {
    const keyPath = `${path}.keyframes[${index}]`;
    if (!isObject(key)) {
      ctx.problems.push({ path: keyPath, message: "must be an object" });
      return;
    }
    const t = time(ctx, key["t"], `${keyPath}.t`);
    if (t !== null) {
      if (t <= lastT) ctx.problems.push({ path: `${keyPath}.t`, message: "keyframes must be in increasing time order" });
      lastT = t;
    }
    oneOf(ctx, key["ease"], `${keyPath}.ease`, EASES);
    const points = list(ctx, key["points"], `${keyPath}.points`, MAX_POINTS);
    if (points === null) return;
    points.forEach((point, pointIndex) => validatePoint(ctx, point, `${keyPath}.points[${pointIndex}]`));
    if (points.length < needPoints || points.length > maxPoints) {
      ctx.problems.push({
        path: `${keyPath}.points`,
        message:
          needPoints === maxPoints
            ? `${article(kind)} takes exactly ${needPoints} point${needPoints === 1 ? "" : "s"}`
            : `${article(kind)}${kind === "chain" && needPoints === 3 ? " (closed)" : ""} takes ${needPoints} to ${maxPoints} points`,
      });
    }
    if (pointCount === null) pointCount = points.length;
    else if (points.length !== pointCount) {
      ctx.problems.push({ path: `${keyPath}.points`, message: "every keyframe of an item needs the same number of points" });
    }
  });
};

/** Checks a calibration's optional camera (the one the calibration tool lined up; the four points stay the truth). */
const validateCamera = (ctx: Ctx, value: unknown, path: string): void => {
  if (!isObject(value)) {
    ctx.problems.push({ path, message: "must be an object {position, pan, tilt, roll, fov, aspect, offset}" });
    return;
  }
  const position = value["position"];
  if (!Array.isArray(position) || position.length !== 3) ctx.problems.push({ path: `${path}.position`, message: "must be [x, y, height] in metres" });
  else {
    num(ctx, position[0], `${path}.position[0]`, ...CAMERA_LIMITS.x);
    num(ctx, position[1], `${path}.position[1]`, ...CAMERA_LIMITS.y);
    num(ctx, position[2], `${path}.position[2]`, ...CAMERA_LIMITS.height);
  }
  for (const field of ["pan", "tilt", "roll", "fov", "aspect"] as const) {
    const [min, max] = CAMERA_LIMITS[field];
    num(ctx, value[field], `${path}.${field}`, min, max);
  }
  const offset = value["offset"];
  if (offset !== undefined) {
    if (!Array.isArray(offset) || offset.length !== 2) ctx.problems.push({ path: `${path}.offset`, message: "must be [x, y] in picture heights" });
    else {
      num(ctx, offset[0], `${path}.offset[0]`, ...CAMERA_LIMITS.offset);
      num(ctx, offset[1], `${path}.offset[1]`, ...CAMERA_LIMITS.offset);
    }
  }
  for (const key of Object.keys(value)) {
    if (!["position", "pan", "tilt", "roll", "fov", "aspect", "offset"].includes(key)) ctx.problems.push({ path: `${path}.${key}`, message: "is not a camera field" });
  }
};

/** Checks one calibration at `path`; true when it is usable. `needsAt`: the calibration must say when it was set. */
const validateCalibration = (ctx: Ctx, value: unknown, path: string, needsAt: boolean): boolean => {
  if (!isObject(value)) {
    ctx.problems.push({ path, message: "must be an object {preset, points, at, camera} (or left out)" });
    return false;
  }
  const before = ctx.problems.length;
  oneOf(ctx, value["preset"], `${path}.preset`, PITCH_PRESETS);
  if (value["at"] !== undefined) time(ctx, value["at"], `${path}.at`);
  else if (needsAt) ctx.problems.push({ path: `${path}.at`, message: "is needed: the source second this calibration was set at" });
  const points = list(ctx, value["points"], `${path}.points`, 4);
  if (points !== null && points.length !== 4) ctx.problems.push({ path: `${path}.points`, message: "needs exactly 4 points" });
  points?.forEach((point, index) => {
    const pointPath = `${path}.points[${index}]`;
    if (!isObject(point)) {
      ctx.problems.push({ path: pointPath, message: "must be an object {image, pitch}" });
      return;
    }
    validatePoint(ctx, point["image"], `${pointPath}.image`);
    const pitch = point["pitch"];
    if (!Array.isArray(pitch) || pitch.length !== 2) ctx.problems.push({ path: `${pointPath}.pitch`, message: "must be a point [x, y] in metres" });
    else {
      num(ctx, pitch[0], `${pointPath}.pitch[0]`, -20, PITCH_LENGTH + 20);
      num(ctx, pitch[1], `${pointPath}.pitch[1]`, -20, PITCH_WIDTH + 20);
    }
  });
  if (value["camera"] !== undefined) validateCamera(ctx, value["camera"], `${path}.camera`);
  for (const key of Object.keys(value)) {
    if (key !== "preset" && key !== "points" && key !== "at" && key !== "camera") ctx.problems.push({ path: `${path}.${key}`, message: "is not a pitch calibration field" });
  }
  if (ctx.problems.length > before) return false;
  const problem = calibrationProblem(value as unknown as PitchCalibration);
  if (problem !== null) {
    ctx.problems.push({ path: `${path}.points`, message: problem });
    return false;
  }
  return true;
};

/**
 * Checks the optional calibrations: `pitch` (the first) and `pitches`
 * (more, each with its own `at`); true when the document has a usable one.
 */
const validatePitch = (ctx: Ctx, pitch: unknown, pitches: unknown): boolean => {
  if (pitch === undefined) {
    if (pitches !== undefined) ctx.problems.push({ path: "pitches", message: 'needs the first calibration in "pitch"' });
    return false;
  }
  let usable = validateCalibration(ctx, pitch, "pitch", false);
  if (pitches === undefined) return usable;
  const extra = list(ctx, pitches, "pitches", MAX_CALIBRATIONS - 1);
  const seen = new Map<number, string>();
  // A first calibration without a moment applies from the clip's start until the next one.
  if (isObject(pitch) && typeof pitch["at"] === "number") seen.set(round3(pitch["at"]), "pitch");
  extra?.forEach((entry, index) => {
    const path = `pitches[${index}]`;
    if (!validateCalibration(ctx, entry, path, true)) usable = false;
    const at = isObject(entry) && typeof entry["at"] === "number" ? round3(entry["at"]) : null;
    if (at === null) return;
    const other = seen.get(at);
    if (other !== undefined) ctx.problems.push({ path: `${path}.at`, message: `is the same moment as ${other}; one calibration per moment` });
    else seen.set(at, path);
  });
  return usable;
};

/**
 * Checks a clip edit document. Returns every problem found as a JSON-ish
 * path (`items[2].keyframes[0].points[1][0]`) and a message; an empty list
 * means the document is valid. `clipId` and `durationSeconds`, when given,
 * tie the document to its clip: the id must match and no time may pass the
 * clip's end.
 */
export const validateClipEdit = (
  value: unknown,
  expect: { clipId?: string; durationSeconds?: number } = {},
): EditProblem[] => {
  if (!isObject(value)) return [{ path: "", message: "must be a JSON object" }];
  const ctx: Ctx = { problems: [], duration: expect.durationSeconds ?? null, hasPitch: false };
  // A broken calibration is reported once, at "pitch", not again on every drawing that uses it.
  ctx.hasPitch = validatePitch(ctx, value["pitch"], value["pitches"]) || value["pitch"] !== undefined;
  if (value["version"] !== CLIP_EDIT_VERSION) ctx.problems.push({ path: "version", message: `must be ${CLIP_EDIT_VERSION}` });
  if (typeof value["clipId"] !== "string") ctx.problems.push({ path: "clipId", message: "must be the clip's id" });
  else if (expect.clipId !== undefined && value["clipId"] !== expect.clipId) {
    ctx.problems.push({ path: "clipId", message: `must be "${expect.clipId}", the clip this edit belongs to` });
  }

  const trim = value["trim"];
  if (!isObject(trim)) ctx.problems.push({ path: "trim", message: "must be an object {start, end}" });
  else {
    const start = time(ctx, trim["start"], "trim.start");
    const end = time(ctx, trim["end"], "trim.end");
    if (start !== null && end !== null && end - start < MIN_TRIM_SECONDS) {
      ctx.problems.push({ path: "trim.end", message: `must be at least ${MIN_TRIM_SECONDS}s after trim.start` });
    }
  }

  const camera = list(ctx, value["camera"], "camera", 200);
  let lastCameraT = -Infinity;
  camera?.forEach((key, index) => {
    const path = `camera[${index}]`;
    if (!isObject(key)) {
      ctx.problems.push({ path, message: "must be an object" });
      return;
    }
    const t = time(ctx, key["t"], `${path}.t`);
    if (t !== null) {
      if (t <= lastCameraT) ctx.problems.push({ path: `${path}.t`, message: "camera keyframes must be in increasing time order" });
      lastCameraT = t;
    }
    const w = num(ctx, key["w"], `${path}.w`, MIN_CAMERA_W, 1);
    const x = num(ctx, key["x"], `${path}.x`, 0, 1);
    const y = num(ctx, key["y"], `${path}.y`, 0, 1);
    if (w !== null && x !== null && x + w > 1.0005) ctx.problems.push({ path: `${path}.x`, message: "x + w must not pass 1 (the frame's right edge)" });
    if (w !== null && y !== null && y + w > 1.0005) ctx.problems.push({ path: `${path}.y`, message: "y + w must not pass 1 (the frame's bottom edge)" });
    oneOf(ctx, key["ease"], `${path}.ease`, EASES);
  });

  const effects = list(ctx, value["time"], "time", 100);
  const slows: { from: number; to: number; index: number }[] = [];
  const moments: { from: number; to: number; index: number }[] = [];
  effects?.forEach((effect, index) => {
    const path = `time[${index}]`;
    if (!isObject(effect)) {
      ctx.problems.push({ path, message: "must be an object" });
      return;
    }
    const kind = oneOf(ctx, effect["kind"], `${path}.kind`, ["freeze", "slow", "3d"] as const);
    if (kind === "freeze") {
      time(ctx, effect["at"], `${path}.at`);
      num(ctx, effect["hold"], `${path}.hold`, 0.1, MAX_FREEZE_HOLD);
    } else if (kind === "slow") {
      const from = time(ctx, effect["from"], `${path}.from`);
      const to = time(ctx, effect["to"], `${path}.to`);
      oneOf(ctx, effect["rate"], `${path}.rate`, SLOW_RATES);
      if (from !== null && to !== null) {
        if (to - from < 0.1) ctx.problems.push({ path: `${path}.to`, message: "must be at least 0.1s after from" });
        else slows.push({ from, to, index });
      }
    } else if (kind === "3d") {
      const from = time(ctx, effect["from"], `${path}.from`);
      const to = time(ctx, effect["to"], `${path}.to`);
      if (from !== null && to !== null) {
        const [min, max] = MOMENT3D_SECONDS;
        if (to - from < min - 1e-6) ctx.problems.push({ path: `${path}.to`, message: `must be at least ${min}s after from` });
        else if (to - from > max + 1e-6) ctx.problems.push({ path: `${path}.to`, message: `must be at most ${max}s after from` });
        else moments.push({ from, to, index });
      }
    }
    if (kind !== null) {
      const allowed = new Set(kind === "freeze" ? ["kind", "at", "hold"] : kind === "slow" ? ["kind", "from", "to", "rate"] : ["kind", "from", "to"]);
      for (const key of Object.keys(effect)) if (!allowed.has(key)) ctx.problems.push({ path: `${path}.${key}`, message: `is not a ${kind === "3d" ? "3D moment" : kind} field` });
    }
  });
  slows.sort((a, b) => a.from - b.from);
  for (let index = 1; index < slows.length; index += 1) {
    const previous = slows[index - 1]!;
    const current = slows[index]!;
    if (current.from < previous.to) {
      ctx.problems.push({ path: `time[${current.index}].from`, message: `overlaps the slow stretch time[${previous.index}]` });
    }
  }
  // Inside a 3D moment the 3D scene owns the pacing: no slow stretch or other 3D moment there. A freeze may sit inside one: it holds the 3D play (shared/clip-timeline.ts).
  moments.sort((a, b) => a.from - b.from);
  for (let index = 0; index < moments.length; index += 1) {
    const moment = moments[index]!;
    const previous = moments[index - 1];
    if (previous !== undefined && moment.from < previous.to) {
      ctx.problems.push({ path: `time[${moment.index}].from`, message: `overlaps the 3D moment time[${previous.index}]` });
    }
    for (const slow of slows) {
      if (slow.from < moment.to && moment.from < slow.to) {
        ctx.problems.push({ path: `time[${slow.index}]`, message: `overlaps the 3D moment time[${moment.index}]; inside a 3D moment its 3D scene sets the pace` });
      }
    }
  }

  const items = list(ctx, value["items"], "items", MAX_ITEMS);
  const ids = new Set<string>();
  items?.forEach((item, index) => validateItem(ctx, item, `items[${index}]`, ids));

  const notes = list(ctx, value["notes"], "notes", 200);
  notes?.forEach((note, index) => {
    const path = `notes[${index}]`;
    if (!isObject(note)) {
      ctx.problems.push({ path, message: "must be an object" });
      return;
    }
    time(ctx, note["t"], `${path}.t`);
    if (typeof note["text"] !== "string" || note["text"].length > 4000) {
      ctx.problems.push({ path: `${path}.text`, message: "must be a string of at most 4000 characters" });
    }
    const tags = list(ctx, note["tags"], `${path}.tags`, 20);
    tags?.forEach((tag, tagIndex) => {
      if (typeof tag !== "string" || tag.trim() === "" || tag.length > 60) {
        ctx.problems.push({ path: `${path}.tags[${tagIndex}]`, message: "must be a non-empty string of at most 60 characters" });
      }
    });
  });

  if (value["format"] !== undefined) ctx.problems.push(...validateFormat(value["format"], ctx.duration));

  const known = new Set(["version", "clipId", "trim", "camera", "time", "items", "notes", "pitch", "pitches", "format"]);
  for (const key of Object.keys(value)) {
    if (!known.has(key)) ctx.problems.push({ path: key, message: "is not a clip edit field" });
  }
  return ctx.problems;
};
