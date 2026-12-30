import { activeFormat } from "../../shared/clip-format";
import { useCallback, useReducer } from "react";
import {
  attachedAt,
  defaultStyle,
  freezesAt,
  holdAt,
  ON_FREEZE_SECONDS,
  pointsAt,
  round3,
  round4,
  type ClipEdit,
  type EditItem,
  type ItemKind,
  type Keyframe,
  type Point,
} from "../../shared/clip-edit";
import { type PitchCalibration } from "../../shared/clip-pitch";
import { calibrationFromCamera, startingCamera } from "../../shared/clip-pitch-camera";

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
  /**
   * One camera POV of a 3D moment (ticket scl-7rb.14): `moment` is the 3D moment's index in the document's `time`,
   * `index` the POV's place in that moment's shots (time order). POVs live in the 3D scene, not the clip edit.
   */
  | { kind: "pov"; moment: number; index: number }
  /**
   * A part of a 3D moment's ball (ticket scl-7rb.15): `part` key, a feet stretch (`with`) or an air stretch, `index`
   * its place in that list of the moment's ball corrections (time order). Like POVs, these live in the 3D scene.
   */
  | { kind: "ball"; moment: number; part: "key" | "with" | "air"; index: number }
  /** A stretch of a 3D moment's ball picked on the Ball lane (not saved), to put the ball at a player's feet or in the air. */
  | { kind: "ball-span"; moment: number; from: number; to: number }
  /**
   * The edited video's crop frame (ticket scl-7rb.21): `index` a crop key (Manual) or follow pin (Follow ball) in the
   * clip edit's format, in time order; null: the frame itself, dragged on the stage to key it at the playhead.
   */
  | { kind: "crop"; index: number | null }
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
    case "pov":
    case "ball":
    case "ball-span":
      return doc.time[selection.moment]?.kind === "3d" ? selection : null;
    case "crop": {
      const format = activeFormat(doc);
      if (format === null) return null;
      const list = format.frame === "manual" ? format.keys : format.pins;
      return selection.index === null || selection.index < list.length ? selection : null;
    }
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
  // `settled`: no stream of changes (a drag, a slider move) is still folding into one undo step.
  return { ...state, settled: state.coalesce === null, canUndo: state.past.length > 0, canRedo: state.future.length > 0, change, select, undo, redo, seal };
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

/** Seconds a new ordinary drawing stays on screen. */
const NEW_ITEM_SECONDS = 4;

/**
 * A new drawing at the playhead. On a freeze it is attached to that freeze
 * (on screen for exactly the freeze, see `attachedAt`); anywhere else it
 * starts at the playhead and stays four seconds.
 */
export const createItem = (doc: ClipEdit, kind: ItemKind, points: Point[], at: number, duration: number, extra: Partial<EditItem> = {}): EditItem => {
  const freeze = freezesAt(doc, at, ON_FREEZE_SECONDS)[0]?.freeze;
  // Floored, so the drawing is on screen at the very playhead it was drawn at.
  const from = freeze !== undefined ? freeze.at : Math.floor(Math.max(0, Math.min(at, duration)) * 1000) / 1000;
  return {
    id: newItemId(kind, doc),
    kind,
    from,
    to: freeze !== undefined ? freeze.at : round3(Math.min(duration, from + NEW_ITEM_SECONDS)),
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

// ---------- drawings attached to freezes ----------

/** Shifts every keyframe of a drawing by `delta` seconds (kept inside the clip). */
const shiftKeyframes = (item: EditItem, delta: number, duration: number): Keyframe[] =>
  item.keyframes.map((key) => ({ ...key, t: round3(Math.max(0, Math.min(duration, key.t + delta))) }));

/**
 * The drawings that follow the freeze `time[index]`: those attached to its
 * moment, unless another freeze shares that moment (then they stay with it).
 */
export const followersOf = (doc: ClipEdit, index: number): EditItem[] => {
  const effect = doc.time[index];
  if (effect?.kind !== "freeze" || freezesAt(doc, effect.at).length !== 1) return [];
  return doc.items.filter((item) => attachedAt(doc, item) !== null && Math.abs(item.from - effect.at) <= 0.0005);
};

/** The drawings on screen during the freezes at one moment (attached to it). */
export const attachedTo = (doc: ClipEdit, at: number): EditItem[] =>
  doc.items.filter((item) => {
    const moment = attachedAt(doc, item);
    return moment !== null && Math.abs(moment - at) <= 0.0005;
  });

/** Moves the freeze `time[index]` to source time `at`; the drawings attached to it move along (their keyframes too). */
export const moveFreeze = (doc: ClipEdit, index: number, at: number, duration: number): ClipEdit => {
  const effect = doc.time[index];
  if (effect?.kind !== "freeze") return doc;
  const next = round3(Math.max(0, Math.min(duration, at)));
  if (next === effect.at) return doc;
  const followers = new Set(followersOf(doc, index).map((item) => item.id));
  const delta = next - effect.at;
  return {
    ...doc,
    time: doc.time.map((candidate, effectIndex) => (effectIndex === index ? { ...effect, at: next } : candidate)),
    items: doc.items.map((item) => (followers.has(item.id) ? { ...item, from: next, to: next, keyframes: shiftKeyframes(item, delta, duration) } : item)),
  };
};

/**
 * A detached drawing: an ordinary one from the freeze's moment, staying as
 * many seconds of play as the freeze held (it still fades in on the frozen
 * picture, then stays while play continues; its end can be dragged).
 */
const detached = (item: EditItem, hold: number, duration: number): EditItem => {
  const span = Math.max(0.5, hold);
  const to = round3(Math.min(duration, item.from + span));
  return to - item.from >= 0.1 ? { ...item, to } : { ...item, from: round3(Math.max(0, to - span)), to };
};

/** Detaches a drawing from its freeze. */
export const detachItem = (doc: ClipEdit, id: string, duration: number): ClipEdit => {
  const item = doc.items.find((candidate) => candidate.id === id);
  const at = item === undefined ? null : attachedAt(doc, item);
  if (item === undefined || at === null) return doc;
  return updateItem(doc, id, (current) => detached(current, holdAt(doc, at), duration));
};

/**
 * Attaches a drawing to the freeze at source time `at`: on screen for
 * exactly that freeze. Its shape at its old start is kept: the keyframes
 * shift by as much as the start moves.
 */
export const attachItem = (doc: ClipEdit, id: string, at: number, duration: number): ClipEdit =>
  updateItem(doc, id, (item) => {
    const delta = at >= item.from - 0.0005 && at <= item.to + 0.0005 ? 0 : at - item.from;
    return { ...item, from: at, to: at, keyframes: delta === 0 ? item.keyframes : shiftKeyframes(item, delta, duration) };
  });

/**
 * The freeze an ordinary drawing could attach to: one inside its time
 * (nearest the playhead), else the one under the playhead. Null when none.
 */
export const attachCandidate = (doc: ClipEdit, item: EditItem, now: number): number | null => {
  if (attachedAt(doc, item) !== null) return null;
  const inside = doc.time
    .flatMap((effect) => (effect.kind === "freeze" && effect.at >= item.from - 0.0005 && effect.at <= item.to + 0.0005 ? [effect.at] : []))
    .sort((a, b) => Math.abs(a - now) - Math.abs(b - now));
  return inside[0] ?? freezesAt(doc, now, ON_FREEZE_SECONDS)[0]?.freeze.at ?? null;
};

/**
 * Removes the time effect `time[index]`. Drawings attached to a removed
 * freeze are detached first, so they stay on screen instead of vanishing.
 */
export const removeTimeEffect = (doc: ClipEdit, index: number, duration: number): ClipEdit => {
  const effect = doc.time[index];
  if (effect === undefined) return doc;
  const followers = new Set(followersOf(doc, index).map((item) => item.id));
  const hold = effect.kind === "freeze" ? effect.hold : 0;
  return {
    ...doc,
    time: doc.time.filter((_, effectIndex) => effectIndex !== index),
    items: doc.items.map((item) => (followers.has(item.id) ? detached(item, hold, duration) : item)),
  };
};

export const duplicateItem = (doc: ClipEdit, item: EditItem): EditItem => ({
  ...item,
  id: newItemId(item.kind, doc),
  keyframes: item.keyframes.map((key) => ({ ...key, points: key.points.map(([x, y]) => roundPoint([x + 0.02, y + 0.02])) })),
});

/** An arrow in the air at the height of its drawn bend (`{}`), at a set peak, or back on the grass (null). */
export const withAir = (item: EditItem, air: EditItem["air"] | null): EditItem => {
  const { air: _dropped, ...rest } = item;
  return air === null || air === undefined ? rest : { ...rest, air };
};

/** Drops every pitch calibration; every drawing on the pitch or in the air goes back to the picture plane (both need one). */
export const withoutPitch = (doc: ClipEdit): ClipEdit => {
  const { pitch: _removed, pitches: _more, ...rest } = doc;
  return { ...rest, items: doc.items.map((item) => withAir(item.plane === "pitch" ? { ...item, plane: "screen" } : item, null)) };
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
 * Adds a calibration set at source time `t`, starting from the one that
 * applies there (the camera rarely moves far), or the main camera looking
 * at the centre circle on a picture `aspect` wide. Returns the document and
 * the new calibration's ref; null when a calibration is already set at
 * that moment.
 */
export const addCalibrationAt = (doc: ClipEdit, t: number, aspect: number): { doc: ClipEdit; ref: number } | null => {
  const at = round3(t);
  if (momentTaken(doc, at, null)) return null;
  const current = calibrationRefAt(doc, at);
  let fresh: PitchCalibration | null;
  if (current === null) fresh = calibrationFromCamera(startingCamera("centre-circle", aspect), at);
  else {
    const base = calibrationOf(doc, current)!;
    fresh = { ...structuredClone(base), at };
  }
  if (fresh === null) return null;
  if (doc.pitch === undefined) return { doc: { ...doc, pitch: fresh }, ref: 0 };
  const more = [...(doc.pitches ?? []), fresh];
  return { doc: { ...doc, pitches: more }, ref: more.length };
};

/** A calibration whose points were moved at source time `t`: it now matches that frame (unless another calibration owns that moment). */
export const stampCalibration = (doc: ClipEdit, ref: number, calibration: PitchCalibration, t: number): PitchCalibration =>
  momentTaken(doc, t, ref) ? calibration : { ...calibration, at: round3(t) };
