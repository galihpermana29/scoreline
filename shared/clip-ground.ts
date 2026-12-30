/**
 * Which picture -> pitch mapping a drawing on a given frame goes through
 * (ticket scl-7rb.9). The person draws on the picture they see, and the
 * broadcast camera pans: a clip edit's pitch calibration fits only the
 * frame it was set on, while the tracking measured the camera of every
 * frame it covers. So, for the frame at a source time:
 *
 * 1. the tracking's measured camera of the frame nearest the time (within
 *    FRAME_WINDOW) - the camera the 3D players stand through;
 * 2. else the clip edit's calibration in force then (`calibrationAt`), the
 *    only mapping left where nothing was tracked.
 *
 * A calibration never beats the tracking on its own frame: the tracker
 * starts from it and then snaps it onto the painted lines, so the two can
 * lie metres apart there, and a drawing placed through the calibration
 * missed the players it was drawn on by up to 3 m (ticket scl-hyt.9).
 *
 * The 2D overlay (shared/clip-scene.ts) and the 3D drawings
 * (shared/clip-drawings3d.ts) both ask here, so a shape lands on the same
 * players and pitch marks on the footage and on the 3D grass.
 *
 * Pure functions only: imported by the app and the server.
 */

import { calibrationAt, type ClipEdit } from "./clip-edit.js";
import { invert, pitchMapping, type Mat3, type PitchMapping } from "./clip-pitch.js";
import type { ClipTracking, TrackingFrame } from "./clip-tracking.js";

/** Seconds within which a tracking frame stands for a time. */
export const FRAME_WINDOW = 0.25;

/** A tracking, or the tracking slices of a clip's 3D moments (the editor and the render hold only those). */
export type GroundTracking = Pick<ClipTracking, "frames"> | null;

/**
 * A homography is only defined up to scale, and the tracking's solver may
 * hand one back with a negative scale, which `project` would read as every
 * point lying behind the horizon. Flipped so the bottom-centre of the
 * picture (grass on any broadcast frame) lies in front.
 */
const facingForward = (m: Mat3): Mat3 => (m[6] * 0.5 + m[7] * 0.9 + m[8] < 0 ? (m.map((value) => -value) as Mat3) : m);

/** The tracking frame with a measured camera nearest `t` (within FRAME_WINDOW), or null. */
const trackedFrameAt = (trackings: readonly GroundTracking[], t: number): TrackingFrame | null => {
  let best: TrackingFrame | null = null;
  let gap = FRAME_WINDOW;
  for (const tracking of trackings) {
    if (tracking === null) continue;
    for (const frame of tracking.frames) {
      const distance = Math.abs(frame.t - t);
      if (frame.toPitch !== null && distance <= gap) {
        gap = distance;
        best = frame;
      }
    }
  }
  return best;
};

const frameMappings = new WeakMap<TrackingFrame, PitchMapping | null>();

/** A tracking frame's camera as a mapping both ways; cached per frame object. */
const frameMapping = (frame: TrackingFrame): PitchMapping | null => {
  const cached = frameMappings.get(frame);
  if (cached !== undefined) return cached;
  const toPitch = frame.toPitch === null ? null : facingForward(frame.toPitch);
  const toImage = toPitch === null ? null : invert(toPitch);
  const mapping = toPitch === null || toImage === null ? null : { toPitch, toImage };
  frameMappings.set(frame, mapping);
  return mapping;
};

/** The tracking's measured picture -> pitch mapping of the frame nearest `t` (within FRAME_WINDOW), or null. */
export const trackingToPitchAt = (tracking: GroundTracking, t: number): Mat3 | null => {
  const frame = trackedFrameAt([tracking], t);
  return frame === null ? null : (frameMapping(frame)?.toPitch ?? null);
};

/** The mapping a drawing on the frame at source time `t` goes through (the rule at the top of this file), or null when nothing maps that frame. */
export const groundMappingAt = (edit: Pick<ClipEdit, "pitch" | "pitches">, trackings: readonly GroundTracking[], t: number): PitchMapping | null => {
  const both = (mapping: PitchMapping | null): PitchMapping | null => (mapping === null ? null : { toPitch: facingForward(mapping.toPitch), toImage: mapping.toImage });
  const frame = trackedFrameAt(trackings, t);
  const tracked = frame === null ? null : frameMapping(frame);
  if (tracked !== null) return tracked;
  const calibration = calibrationAt(edit, t);
  return calibration === undefined ? null : both(pitchMapping(calibration));
};
