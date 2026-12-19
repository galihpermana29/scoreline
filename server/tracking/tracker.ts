/**
 * Person tracker (docs/clip-tracking-format.md "Tracks"): ByteTrack-style
 * association with camera-motion compensation.
 *
 * - Every live track's box is first moved by the camera's frame-to-frame
 *   homography (a pan shifts every player at once), then by its own
 *   smoothed velocity.
 * - Confident detections (score >= 0.5) are matched first, against every
 *   track including recently lost ones; the leftover tracks then try the
 *   weak detections (0.3..0.5) - the low-score second pass that keeps ids
 *   through partial occlusions.
 * - Similarity is the IoU of boxes enlarged by 30% (small far players
 *   barely overlap their own prediction otherwise), matched greedily from
 *   the best pair down.
 * - A track lost for more than a second ends; a short gap a track bridges
 *   is filled with its predicted boxes (marked predicted).
 * - Tracks never cross a shot cut.
 */

import type { Mat3 } from "../../shared/clip-pitch.js";
import { project } from "./geometry.js";
import type { Detection } from "./detect.js";

export type TrackedSample = { frame: number; detection: Detection | null; box: [number, number, number, number] };
export type RawTrack = { id: number; shot: number; samples: TrackedSample[] };

const HIGH = 0.5;
const MATCH_HIGH = 0.2;
const MATCH_LOW = 0.3;
const MAX_LOST = 25;
const MIN_DETECTED = 8;
const BUFFER = 0.3;

type Live = {
  id: number;
  box: [number, number, number, number];
  vx: number;
  vy: number;
  lost: number;
  samples: TrackedSample[];
  /** Boxes predicted while lost, kept until the track is found again. */
  pending: TrackedSample[];
};

const buffered = (box: readonly number[]): [number, number, number, number] => {
  const w = (box[2]! - box[0]!) * BUFFER;
  const h = (box[3]! - box[1]!) * BUFFER;
  return [box[0]! - w, box[1]! - h, box[2]! + w, box[3]! + h];
};

const overlap = (a: readonly number[], b: readonly number[]): number => {
  const x1 = Math.max(a[0]!, b[0]!);
  const y1 = Math.max(a[1]!, b[1]!);
  const x2 = Math.min(a[2]!, b[2]!);
  const y2 = Math.min(a[3]!, b[3]!);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = (a[2]! - a[0]!) * (a[3]! - a[1]!) + (b[2]! - b[0]!) * (b[3]! - b[1]!) - inter;
  return union > 0 ? inter / union : 0;
};

/** Moves a pixel box by a normalised homography (its corners, then their bounding box, keeping its size steady). */
const warpBox = (box: readonly number[], motion: Mat3 | null, width: number, height: number): [number, number, number, number] => {
  if (motion === null) return [box[0]!, box[1]!, box[2]!, box[3]!];
  const cx = (box[0]! + box[2]!) / 2;
  const by = box[3]!;
  const moved = project(motion, [cx / width, by / height]);
  const top = project(motion, [cx / width, box[1]! / height]);
  if (moved === null || top === null) return [box[0]!, box[1]!, box[2]!, box[3]!];
  const h = (moved[1] - top[1]) * height;
  const scale = h > 0 ? h / (box[3]! - box[1]!) : 1;
  const w = (box[2]! - box[0]!) * scale;
  const x = moved[0] * width;
  const y = moved[1] * height;
  return [x - w / 2, y - h, x + w / 2, y];
};

/** Greedy best-first matching of tracks to detections above `threshold` similarity. */
const match = (tracks: Live[], predicted: Map<Live, number[]>, detections: Detection[], threshold: number): [Live, Detection][] => {
  const pairs: { track: Live; detection: Detection; similarity: number }[] = [];
  for (const track of tracks) {
    const box = buffered(predicted.get(track)!);
    for (const detection of detections) {
      const similarity = overlap(box, buffered(detection.box));
      if (similarity >= threshold) pairs.push({ track, detection, similarity });
    }
  }
  pairs.sort((a, b) => b.similarity - a.similarity);
  const usedTracks = new Set<Live>();
  const usedDetections = new Set<Detection>();
  const out: [Live, Detection][] = [];
  for (const pair of pairs) {
    if (usedTracks.has(pair.track) || usedDetections.has(pair.detection)) continue;
    usedTracks.add(pair.track);
    usedDetections.add(pair.detection);
    out.push([pair.track, pair.detection]);
  }
  return out;
};

/**
 * Tracks people through one shot. `detections[f]` are frame f's people,
 * `motion[f]` takes frame f-1 to f (normalised; null when unknown).
 */
export const trackShot = (
  shot: number,
  firstFrame: number,
  lastFrame: number,
  detections: Detection[][],
  motion: (Mat3 | null)[],
  width: number,
  height: number,
  nextId: () => number,
): RawTrack[] => {
  let live: Live[] = [];
  const done: Live[] = [];
  for (let f = firstFrame; f <= lastFrame; f += 1) {
    const move = f === firstFrame ? null : (motion[f] ?? null);
    const predicted = new Map<Live, number[]>();
    for (const track of live) {
      const warped = warpBox(track.box, move, width, height);
      predicted.set(track, [warped[0] + track.vx, warped[1] + track.vy, warped[2] + track.vx, warped[3] + track.vy]);
    }
    const found = detections[f] ?? [];
    const high = found.filter((detection) => detection.score >= HIGH);
    const low = found.filter((detection) => detection.score < HIGH);
    const first = match(live, predicted, high, MATCH_HIGH);
    const matchedTracks = new Set(first.map(([track]) => track));
    const second = match(live.filter((track) => !matchedTracks.has(track) && track.lost === 0), predicted, low, MATCH_LOW);
    const updates = [...first, ...second];
    const updated = new Set<Live>();
    for (const [track, detection] of updates) {
      const before = predicted.get(track)!;
      const centre = [(detection.box[0] + detection.box[2]) / 2, (detection.box[1] + detection.box[3]) / 2];
      const was = [(before[0]! - track.vx + before[2]! - track.vx) / 2, (before[1]! - track.vy + before[3]! - track.vy) / 2];
      track.vx = track.vx * 0.6 + (centre[0]! - was[0]!) * 0.4;
      track.vy = track.vy * 0.6 + (centre[1]! - was[1]!) * 0.4;
      track.box = [...detection.box];
      if (track.lost > 0) track.samples.push(...track.pending);
      track.pending = [];
      track.lost = 0;
      track.samples.push({ frame: f, detection, box: [...detection.box] });
      updated.add(track);
    }
    const next: Live[] = [];
    for (const track of live) {
      if (updated.has(track)) {
        next.push(track);
        continue;
      }
      track.lost += 1;
      const box = predicted.get(track)!;
      track.box = [box[0]!, box[1]!, box[2]!, box[3]!];
      // A lost track coasts on the camera only; its own velocity decays.
      track.vx *= 0.8;
      track.vy *= 0.8;
      track.pending.push({ frame: f, detection: null, box: [...track.box] });
      const outOfFrame = box[2]! < 0 || box[0]! > width || box[3]! < 0 || box[1]! > height;
      if (track.lost > MAX_LOST || outOfFrame) done.push(track);
      else next.push(track);
    }
    const used = new Set(updates.map(([, detection]) => detection));
    for (const detection of high) {
      if (used.has(detection)) continue;
      next.push({ id: 0, box: [...detection.box], vx: 0, vy: 0, lost: 0, samples: [{ frame: f, detection, box: [...detection.box] }], pending: [] });
    }
    live = next;
  }
  done.push(...live);
  const out: RawTrack[] = [];
  for (const track of done.sort((a, b) => a.samples[0]!.frame - b.samples[0]!.frame)) {
    const detected = track.samples.filter((sample) => sample.detection !== null).length;
    if (detected < MIN_DETECTED) continue;
    out.push({ id: nextId(), shot, samples: track.samples });
  }
  return out;
};
