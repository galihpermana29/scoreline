import { round3, round4, type ClipEdit } from "../../shared/clip-edit";
import {
  activeFormat,
  keysFromPath,
  starterFormat,
  type ClipFormat,
  type CropKey,
  type CropMove,
  type CropPin,
  type FollowPath,
  type FormatRatio,
  type FrameMode,
} from "../../shared/clip-format";
import type { Vec2 } from "../../shared/clip-pitch";

/**
 * The editor's crop frame edits (ticket scl-7rb.21, shared/clip-format.ts):
 * the Format picker's ratio and Frame switch, and the keys (Manual) or pins
 * (Follow ball) on the timeline's Frame lane and the stage. Every function
 * answers a new clip edit.
 */

/** Two keys closer than this (source seconds) are the same key: a drag at a key's time moves it. */
export const SAME_CROP = 0.02;

/** The keys or pins of the frame mode in use, in time order. */
export const cropEntries = (format: ClipFormat): (CropPin | CropKey)[] => (format.frame === "manual" ? format.keys : format.pins);

const withEntries = (doc: ClipEdit, format: ClipFormat, entries: (CropPin | CropKey)[]): ClipEdit => {
  const sorted = [...entries].sort((a, b) => a.t - b.t);
  return { ...doc, format: format.frame === "manual" ? { ...format, keys: sorted as CropKey[] } : { ...format, pins: sorted.map(({ t, x, y }) => ({ t, x, y })) } };
};

/** The ratio picked: a cropped format starts on Follow ball; Original keeps the keys and pins, should the person come back. */
export const withRatio = (doc: ClipEdit, ratio: FormatRatio): ClipEdit => ({ ...doc, format: { ...(doc.format ?? starterFormat(ratio)), ratio } });

/**
 * The Frame switch. Follow ball to Manual starts the keys from the automatic
 * path (a few keys where the frame turns, more where it bends) unless keys
 * were set before; Manual to Follow ball keeps the keys for a way back.
 */
export const withFrameMode = (doc: ClipEdit, mode: FrameMode, follow: FollowPath | null, aspect: number): ClipEdit => {
  const format = activeFormat(doc);
  if (format === null || format.frame === mode) return doc;
  if (mode === "follow") return { ...doc, format: { ...format, frame: "follow" } };
  const keys = format.keys.length > 0 ? format.keys : keysFromPath(format, follow, doc, aspect);
  return { ...doc, format: { ...format, frame: "manual", keys } };
};

/** A key or pin at `t` with the frame centred at `centre` (replacing the one already there); answers its index. */
export const withCropAt = (doc: ClipEdit, t: number, centre: Vec2): { doc: ClipEdit; index: number } | null => {
  const format = activeFormat(doc);
  if (format === null) return null;
  const at = round3(t);
  const entries = cropEntries(format);
  const existing = entries.find((entry) => Math.abs(entry.t - at) < SAME_CROP);
  const x = round4(Math.min(1, Math.max(0, centre[0])));
  const y = round4(Math.min(1, Math.max(0, centre[1])));
  const placed = existing !== undefined ? { ...existing, x, y } : format.frame === "manual" ? ({ t: at, x, y, move: "ease" } as CropKey) : ({ t: at, x, y } as CropPin);
  const next = withEntries(doc, format, [...entries.filter((entry) => entry !== existing), placed]);
  const list = cropEntries(next.format!);
  return { doc: next, index: list.findIndex((entry) => entry.t === placed.t) };
};

/** A key or pin moved to another time, kept between its neighbours. */
export const withCropTime = (doc: ClipEdit, index: number, t: number, duration: number): ClipEdit => {
  const format = activeFormat(doc);
  if (format === null) return doc;
  const entries = cropEntries(format);
  const entry = entries[index];
  if (entry === undefined) return doc;
  const lower = (entries[index - 1]?.t ?? -1) + SAME_CROP;
  const upper = (entries[index + 1]?.t ?? duration + 1) - SAME_CROP;
  const next = round3(Math.max(0, Math.min(duration, Math.max(lower, Math.min(upper, t)))));
  return withEntries(doc, format, entries.map((other, at) => (at === index ? { ...other, t: next } : other)));
};

/** A key's move to the next key. */
export const withCropMove = (doc: ClipEdit, index: number, move: CropMove): ClipEdit => {
  const format = activeFormat(doc);
  if (format === null || format.frame !== "manual" || format.keys[index] === undefined) return doc;
  return { ...doc, format: { ...format, keys: format.keys.map((key, at) => (at === index ? { ...key, move } : key)) } };
};

export const withoutCrop = (doc: ClipEdit, index: number): ClipEdit => {
  const format = activeFormat(doc);
  if (format === null) return doc;
  return withEntries(doc, format, cropEntries(format).filter((_, at) => at !== index));
};
