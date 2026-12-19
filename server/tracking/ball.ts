/**
 * The ball (docs/clip-tracking-format.md "Ball"), best effort: the COCO
 * detector's "sports ball" candidates per frame are linked into tracklets
 * (each candidate continues the nearest one from the previous few frames,
 * camera motion compensated, within a speed gate), single-frame flickers
 * are dropped, and the best set of tracklets that never overlap in time is
 * kept (weighted interval scheduling on summed confidence). Short gaps
 * between kept tracklets are interpolated - on the pitch when both ends are
 * calibrated, in the picture otherwise.
 */

import type { Mat3, Vec2 } from "../../shared/clip-pitch.js";
import { invert, project } from "./geometry.js";
import type { BallCandidate } from "./detect.js";

export type BallPoint = { frame: number; image: Vec2; score: number; source: "detected" | "interpolated" };

/** Frames a tracklet may skip, and the longest gap between tracklets that is interpolated. */
const MAX_SKIP = 4;
const MAX_GAP = 12;
const MIN_DETECTIONS = 3;

type Tracklet = { points: { frame: number; image: Vec2; score: number }[]; score: number };

/** Carries a normalised picture point from frame `from` to frame `to` by the camera motion. */
const carry = (point: Vec2, from: number, to: number, motion: (Mat3 | null)[]): Vec2 | null => {
  let at: Vec2 | null = point;
  if (to >= from) {
    for (let f = from + 1; f <= to && at !== null; f += 1) at = motion[f] ? project(motion[f]!, at) : at;
  } else {
    for (let f = from; f > to && at !== null; f -= 1) {
      const back = motion[f] ? invert(motion[f]!) : null;
      at = back ? project(back, at) : at;
    }
  }
  return at;
};

export const trackBall = (
  candidates: BallCandidate[][],
  firstFrame: number,
  lastFrame: number,
  motion: (Mat3 | null)[],
  width: number,
  height: number,
  toImage: (Mat3 | null)[],
  toPitch: (Mat3 | null)[],
): BallPoint[] => {
  // A ball moves at most ~35 m/s: about 1.4 m a frame at 25 fps, up to ~30 px of a 720-high picture
  // at broadcast zoom. Distances are in frame heights.
  const gate = (frames: number) => 0.02 + 0.04 * frames;
  const open: Tracklet[] = [];
  const all: Tracklet[] = [];
  for (let f = firstFrame; f <= lastFrame; f += 1) {
    const here = (candidates[f] ?? []).map((candidate) => ({ image: [candidate.x / width, candidate.y / height] as Vec2, score: candidate.score }));
    const claimed = new Set<Tracklet>();
    for (const candidate of here.sort((a, b) => b.score - a.score)) {
      let best: Tracklet | null = null;
      let bestDistance = Infinity;
      for (const tracklet of open) {
        if (claimed.has(tracklet)) continue;
        const last = tracklet.points.at(-1)!;
        const skip = f - last.frame;
        if (skip > MAX_SKIP + 1) continue;
        const carried = carry(last.image, last.frame, f, motion);
        if (carried === null) continue;
        const d = Math.hypot((carried[0] - candidate.image[0]) * (width / height), carried[1] - candidate.image[1]);
        if (d < gate(skip) && d < bestDistance) {
          best = tracklet;
          bestDistance = d;
        }
      }
      if (best === null) {
        best = { points: [], score: 0 };
        open.push(best);
        all.push(best);
      }
      best.points.push({ frame: f, image: candidate.image, score: candidate.score });
      best.score += candidate.score;
      claimed.add(best);
    }
    for (let i = open.length - 1; i >= 0; i -= 1) if (f - open[i]!.points.at(-1)!.frame > MAX_SKIP + 1) open.splice(i, 1);
  }
  const usable = all.filter((tracklet) => tracklet.points.length >= MIN_DETECTIONS).sort((a, b) => a.points.at(-1)!.frame - b.points.at(-1)!.frame);
  // Weighted interval scheduling: the best set of tracklets that never overlap in time.
  const best: number[] = [];
  const choice: number[] = [];
  usable.forEach((tracklet, index) => {
    const start = tracklet.points[0]!.frame;
    let previous = -1;
    for (let j = index - 1; j >= 0; j -= 1) {
      if (usable[j]!.points.at(-1)!.frame < start) {
        previous = j;
        break;
      }
    }
    const take = tracklet.score + (previous >= 0 ? best[previous]! : 0);
    const skip = index > 0 ? best[index - 1]! : 0;
    best.push(Math.max(take, skip));
    choice.push(take >= skip ? previous : -2);
  });
  const kept: Tracklet[] = [];
  for (let index = usable.length - 1; index >= 0; ) {
    if (choice[index] === -2) {
      index -= 1;
      continue;
    }
    kept.unshift(usable[index]!);
    index = choice[index]!;
  }
  const out: BallPoint[] = [];
  const interpolate = (a: { frame: number; image: Vec2 }, b: { frame: number; image: Vec2 }) => {
    const pa = toPitch[a.frame] ? project(toPitch[a.frame]!, a.image) : null;
    const pb = toPitch[b.frame] ? project(toPitch[b.frame]!, b.image) : null;
    for (let f = a.frame + 1; f < b.frame; f += 1) {
      const w = (f - a.frame) / (b.frame - a.frame);
      let image: Vec2 | null = null;
      if (pa !== null && pb !== null && toImage[f]) {
        image = project(toImage[f]!, [pa[0] + (pb[0] - pa[0]) * w, pa[1] + (pb[1] - pa[1]) * w]);
      }
      if (image === null) {
        const ca = carry(a.image, a.frame, f, motion);
        const cb = carry(b.image, b.frame, f, motion);
        if (ca === null || cb === null) continue;
        image = [ca[0] + (cb[0] - ca[0]) * w, ca[1] + (cb[1] - ca[1]) * w];
      }
      out.push({ frame: f, image, score: 0, source: "interpolated" });
    }
  };
  let previous: { frame: number; image: Vec2 } | null = null;
  for (const tracklet of kept) {
    const first = tracklet.points[0]!;
    if (previous !== null && first.frame - previous.frame <= MAX_GAP + 1) {
      const carried = carry(previous.image, previous.frame, first.frame, motion);
      const jump = carried === null ? Infinity : Math.hypot((carried[0] - first.image[0]) * (width / height), carried[1] - first.image[1]);
      if (jump < gate(first.frame - previous.frame)) interpolate(previous, first);
    }
    for (let i = 0; i < tracklet.points.length; i += 1) {
      const point = tracklet.points[i]!;
      if (i > 0) {
        const before = tracklet.points[i - 1]!;
        if (point.frame - before.frame > 1) interpolate(before, point);
      }
      out.push({ frame: point.frame, image: point.image, score: point.score, source: "detected" });
    }
    previous = tracklet.points.at(-1)!;
  }
  return out.sort((a, b) => a.frame - b.frame);
};
