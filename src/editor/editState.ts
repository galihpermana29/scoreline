import { useCallback, useReducer } from "react";
import {
  defaultStyle,
  pointsAt,
  round3,
  round4,
  type ClipEdit,
  type EditItem,
  type ItemKind,
  type Keyframe,
  type Point,
} from "../../shared/clip-edit";
import { starterCalibration, type PitchCalibration } from "../../shared/clip-pitch";

/**
 * The clip editor's one state model: the document, what is selected, and
 * the undo history. Every change to the document goes through `change`;
 * a `coalesce` key folds a stream of changes (one drag, one slider move)
 * into a single undo step.
 */

export type Selection =
  | { kind: "item"; id: string }
  | { kind: "camera"; index: number }
  | { kind: "time"; index: number }
  | { kind: "note"; index: number }
  /**
   * One pitch calibration: its four points are draggable and the pitch guides show.
   * `ref` 0 is the document's `pitch`, `ref` n the n-th entry of `pitches` (see calibrationRefs).
   */
  | { kind: "pitch"; ref: number }
  | null;

type State = {
  doc: ClipEdit;
  selection: Selection;
  past: ClipEdit[];
  future: ClipEdit[];
  coalesce: string | null;
  /** Bumped on every document change, so autosave can tell edits apart. */
  revision: number;
};

type Action =
  | { type: "change"; doc: ClipEdit; selection?: Selection; coalesce?: string }
  | { type: "select"; selection: Selection }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "seal" };

const HISTORY = 200;

const reducer = (state: State, action: Action): State => {
  switch (action.type) {
    case "change": {
      if (action.doc === state.doc) return action.selection === undefined ? state : { ...state, selection: action.selection };
      const folds = action.coalesce !== undefined && action.coalesce === state.coalesce;
      return {
        doc: action.doc,
        selection: action.selection === undefined ? state.selection : action.selection,
        past: folds ? state.past : [...state.past.slice(-HISTORY + 1), state.doc],
        future: [],
        coalesce: action.coalesce ?? null,
        revision: state.revision + 1,
      };
    }
    case "select":
      return { ...state, selection: action.selection, coalesce: null };
    case "seal":
      return state.coalesce === null ? state : { ...state, coalesce: null };
    case "undo": {
      const previous = state.past[state.past.length - 1];
      if (previous === undefined) return state;
      return {
        doc: previous,
        selection: keepSelection(state.selection, previous),
        past: state.past.slice(0, -1),
        future: [state.doc, ...state.future],
        coalesce: null,
        revision: state.revision + 1,
      };
    }
    case "redo": {
      const next = state.future[0];
      if (next === undefined) return state;
      return {
        doc: next,
        selection: keepSelection(state.selection, next),
        past: [...state.past, state.doc],
        future: state.future.slice(1),
        coalesce: null,
        revision: state.revision + 1,
      };
    }
  }
};

/** A selection survives undo/redo only if what it points at still exists. */
const keepSelection = (selection: Selection, doc: ClipEdit): Selection => {
  if (selection === null) return null;
  switch (selection.kind) {
    case "item":
      return doc.items.some((item) => item.id === selection.id) ? selection : null;
    case "camera":
      return selection.index < doc.camera.length ? selection : null;
    case "time":
      return selection.index < doc.time.length ? selection : null;
    case "note":
      return selection.index < doc.notes.length ? selection : null;
    case "pitch":
      return calibrationOf(doc, selection.ref) !== undefined ? selection : null;
  }
};

export const useEditState = (initial: ClipEdit) => {
  const [state, dispatch] = useReducer(reducer, undefined, () => ({
    doc: initial,
    selection: null,
    past: [],
    future: [],
    coalesce: null,
    revision: 0,
  }));
  const change = useCallback(
    (doc: ClipEdit, options: { selection?: Selection; coalesce?: string } = {}) =>
      dispatch({ type: "change", doc, selection: options.selection, coalesce: options.coalesce }),
    [],
  );
  const select = useCallback((selection: Selection) => dispatch({ type: "select", selection }), []);
  const undo = useCallback(() => dispatch({ type: "undo" }), []);
  const redo = useCallback(() => dispatch({ type: "redo" }), []);
  const seal = useCallback(() => dispatch({ type: "seal" }), []);
  return { ...state, canUndo: state.past.length > 0, canRedo: state.future.length > 0, change, select, undo, redo, seal };
};

// ---------- document operations (pure) ----------

const randomId = (): string => {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

export const newItemId = (kind: ItemKind, doc: ClipEdit): string => {
  for (;;) {
    const id = `${kind}-${randomId()}`;
    if (!doc.items.some((item) => item.id === id)) return id;
  }
};

const roundPoint = ([x, y]: Point): Point => [round4(x), round4(y)];

/** A new drawing that starts at the playhead and stays four seconds. */
export const createItem = (doc: ClipEdit, kind: ItemKind, points: Point[], at: number, duration: number, extra: Partial<EditItem> = {}): EditItem => {
  // Floored, so the drawing is on screen at the very playhead it was drawn at.
  const from = Math.floor(Math.max(0, Math.min(at, duration)) * 1000) / 1000;
  return {
    id: newItemId(kind, doc),
    kind,
    from,
    to: round3(Math.min(duration, from + 4)),
    style: defaultStyle(kind),
    plane: "screen",
    keyframes: [{ t: from, points: points.map(roundPoint), ease: "ease" }],
    ...extra,
  };
};

export const updateItem = (doc: ClipEdit, id: string, update: (item: EditItem) => EditItem): ClipEdit => ({
  ...doc,
  items: doc.items.map((item) => (item.id === id ? update(item) : item)),
});

/**
 * New points for an item at the playhead. A still drawing (one keyframe)
 * just moves; an animated one (two or more) gets its keyframe at the
 * playhead replaced, or a new keyframe there.
 */
export const setPointsAt = (item: EditItem, t: number, points: Point[]): EditItem => {
  const rounded = points.map(roundPoint);
  if (item.keyframes.length <= 1) {
    const first = item.keyframes[0];
    return { ...item, keyframes: [{ t: first?.t ?? item.from, ease: first?.ease ?? "ease", points: rounded }] };
  }
  const at = round3(t);
  const existing = item.keyframes.findIndex((key) => Math.abs(key.t - at) < 0.02);
  if (existing >= 0) return { ...item, keyframes: item.keyframes.map((key, index) => (index === existing ? { ...key, points: rounded } : key)) };
  return { ...item, keyframes: insertKeyframe(item.keyframes, { t: at, points: rounded, ease: "ease" }) };
};

export const insertKeyframe = (keys: readonly Keyframe[], key: Keyframe): Keyframe[] =>
  [...keys.filter((other) => Math.abs(other.t - key.t) >= 0.02), key].sort((a, b) => a.t - b.t);

/** Turns the drawing's current shape at the playhead into a keyframe (so it can start moving). */
export const addKeyframeAt = (item: EditItem, t: number): EditItem => ({
  ...item,
  keyframes: insertKeyframe(item.keyframes, { t: round3(t), points: pointsAt(item, t).map(roundPoint), ease: "ease" }),
});

/** Moves every point of the drawing by (dx, dy) at the playhead. */
export const translateAt = (item: EditItem, t: number, base: Point[], dx: number, dy: number): EditItem =>
  setPointsAt(
    item,
    t,
    base.map(([x, y]) => [x + dx, y + dy]),
  );

/** Shifts a drawing in time: its window and every keyframe. */
export const shiftItemTime = (item: EditItem, delta: number, duration: number): EditItem => {
  const span = item.to - item.from;
  const from = Math.max(0, Math.min(duration - span, item.from + delta));
  const applied = from - item.from;
  return {
    ...item,
    from: round3(from),
    to: round3(from + span),
    keyframes: item.keyframes.map((key) => ({ ...key, t: round3(Math.max(0, Math.min(duration, key.t + applied))) })),
  };
};

export const duplicateItem = (doc: ClipEdit, item: EditItem): EditItem => ({
  ...item,
  id: newItemId(item.kind, doc),
  keyframes: item.keyframes.map((key) => ({ ...key, points: key.points.map(([x, y]) => roundPoint([x + 0.02, y + 0.02])) })),
});

/** Drops every pitch calibration; every drawing on the pitch goes back to the picture plane (a pitch drawing needs one). */
export const withoutPitch = (doc: ClipEdit): ClipEdit => {
  const { pitch: _removed, pitches: _more, ...rest } = doc;
  return { ...rest, items: doc.items.map((item) => (item.plane === "pitch" ? { ...item, plane: "screen" } : item)) };
};

/** A calibration by its ref: 0 is `pitch`, n is `pitches[n - 1]`. */
export const calibrationOf = (doc: ClipEdit, ref: number): PitchCalibration | undefined =>
  ref === 0 ? doc.pitch : doc.pitches?.[ref - 1];

/** Every calibration with its ref, in time order (one without a moment first). */
export const calibrationRefs = (doc: ClipEdit): { ref: number; calibration: PitchCalibration }[] => {
  if (doc.pitch === undefined) return [];
  return [doc.pitch, ...(doc.pitches ?? [])]
    .map((calibration, ref) => ({ ref, calibration }))
    .sort((a, b) => (a.calibration.at ?? -Infinity) - (b.calibration.at ?? -Infinity));
};

/** The ref of the calibration that applies at source time `t` (the latest set at or before it, else the earliest). */
export const calibrationRefAt = (doc: ClipEdit, t: number): number | null => {
  const refs = calibrationRefs(doc);
  let found = refs[0]?.ref ?? null;
  for (const entry of refs) if ((entry.calibration.at ?? -Infinity) <= t + 1e-6) found = entry.ref;
  return found;
};

export const withCalibration = (doc: ClipEdit, ref: number, calibration: PitchCalibration): ClipEdit =>
  ref === 0 ? { ...doc, pitch: calibration } : { ...doc, pitches: (doc.pitches ?? []).map((entry, index) => (index === ref - 1 ? calibration : entry)) };

/** Removes one calibration; the next one in `pitches` becomes `pitch` when the first goes. The last one leaves no pitch at all. */
export const withoutCalibration = (doc: ClipEdit, ref: number): ClipEdit => {
  const more = doc.pitches ?? [];
  if (more.length === 0) return withoutPitch(doc);
  const { pitches: _more, ...rest } = doc;
  if (ref === 0) return more.length === 1 ? { ...rest, pitch: more[0]! } : { ...rest, pitch: more[0]!, pitches: more.slice(1) };
  const kept = more.filter((_, index) => index !== ref - 1);
  return kept.length === 0 ? rest : { ...rest, pitches: kept };
};

/** True when another calibration than `ref` is already set at source time `t`. */
const momentTaken = (doc: ClipEdit, t: number, ref: number | null): boolean =>
  calibrationRefs(doc).some((entry) => entry.ref !== ref && entry.calibration.at !== undefined && round3(entry.calibration.at) === round3(t));

/**
 * Adds a calibration set at source time `t`, starting from the points of
 * the one that applies there (the camera rarely moves far), or a left-box
 * starter. Returns the document and the new calibration's ref; null when
 * a calibration is already set at that moment.
 */
export const addCalibrationAt = (doc: ClipEdit, t: number): { doc: ClipEdit; ref: number } | null => {
  const at = round3(t);
  if (momentTaken(doc, at, null)) return null;
  const current = calibrationRefAt(doc, at);
  const base = current === null ? starterCalibration("left-box") : calibrationOf(doc, current)!;
  const fresh: PitchCalibration = { preset: base.preset, points: base.points.map((point) => ({ image: [point.image[0], point.image[1]], pitch: [point.pitch[0], point.pitch[1]] })), at };
  if (doc.pitch === undefined) return { doc: { ...doc, pitch: fresh }, ref: 0 };
  const more = [...(doc.pitches ?? []), fresh];
  return { doc: { ...doc, pitches: more }, ref: more.length };
};

/** A calibration whose points were moved at source time `t`: it now matches that frame (unless another calibration owns that moment). */
export const stampCalibration = (doc: ClipEdit, ref: number, calibration: PitchCalibration, t: number): PitchCalibration =>
  momentTaken(doc, t, ref) ? calibration : { ...calibration, at: round3(t) };
