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
  /** The pitch calibration: its four points are draggable and the pitch guides show. */
  | { kind: "pitch" }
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
      return doc.pitch !== undefined ? selection : null;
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

/** Drops the pitch calibration; every drawing on the pitch goes back to the picture plane (a pitch drawing needs one). */
export const withoutPitch = (doc: ClipEdit): ClipEdit => {
  const { pitch: _removed, ...rest } = doc;
  return { ...rest, items: doc.items.map((item) => (item.plane === "pitch" ? { ...item, plane: "screen" } : item)) };
};
