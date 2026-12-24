/**
 * The ball (docs/clip-tracking-format.md "Ball"): YOLOv10s "sports ball"
 * candidates per frame are linked into one path by a beam search over
 * camera-compensated constant-velocity transitions.
 *
 * Each hypothesis is a chain of detected candidates. A candidate may extend
 * a hypothesis within a speed gate around the predicted position (camera
 * motion carried through the measured frame-to-frame homography and the
 * hypothesis' own velocity), earning its confidence and paying a transition
 * penalty for the distance from the prediction and a small cost per skipped
 * frame. Hypotheses may wait up to MAX_GAP frames without a detection, and
 * every frame also starts a new hypothesis at each candidate, so the search
 * picks the highest-scoring plausible chain instead of competing tracklets by
 * summed score (the old weighted-interval-scheduling picker switched to long
 * low-confidence false tracklets whenever the true ball was briefly missed).
 *
 * Gaps of up to MAX_GAP + 1 frames between kept detections are interpolated
 * in the picture with the same camera compensation (a lofted ball is not on
 * the pitch's ground plane, so the old straight pitch line placed it wrong).
 * Verified on the two hand-checked clips (ticket tracking-upgrade phase 1):
 * recall 0.46/0.62 -> 0.77/0.93, wrong samples 77/19 -> 7/2.
 */

import type { Mat3, Vec2 } from "../../shared/clip-pitch.js";
import { invert, project } from "./geometry.js";
import type { BallCandidate } from "./detect.js";

export type BallPoint = { frame: number; image: Vec2; score: number; source: "detected" | "interpolated" };

/** Frames a hypothesis may wait for its next detection. */
const MAX_GAP = 12;
/** Longest gap between two detected points that is interpolated. */
const MAX_GAP_FILL = MAX_GAP + 1;
/** Beam width (hypotheses kept per frame). */
const BEAM = 200;
/** A detection's reward is its confidence times this. */
const CONF_WEIGHT = 1;
/** Cost per skipped frame in the middle of a chain. */
const GAP_COST = 0.08;
/** Transition distance scale (fraction of frame height): cost = d^2 / (2 sigma^2 gap). */
const SIGMA = 0.04;
/** Base distance gate and growth per skipped frame (frame-height units). */
const BASE_GATE = 0.12;
const GATE_PER_FRAME = 0.08;
/** Candidates kept per ending position after pruning. */
const PER_END = 3;

type Node = { frame: number; image: Vec2; score: number };
type State = {
  score: number;
  lastFrame: number;
  pos: Vec2;
  vel: Vec2;
  parent: State | null;
  node: Node;
};

const safeProject = (m: Mat3 | null, point: Vec2): Vec2 => {
  if (m === null) return point;
  return project(m, point) ?? point;
};

/** Carries a normalised picture point from frame `from` to frame `to` by the camera motion. */
const mapPoint = (point: Vec2, from: number, to: number, motion: (Mat3 | null)[]): Vec2 => {
  let at = point;
  if (to > from) {
    for (let f = from + 1; f <= to && at !== null; f += 1) at = safeProject(motion[f] ?? null, at);
  } else if (to < from) {
    for (let f = from; f > to && at !== null; f -= 1) {
      const m = motion[f] ?? null;
      at = safeProject(m === null ? null : invert(m), at);
    }
  }
  return at;
};

const pathOf = (state: State | null): Node[] => {
  const out: Node[] = [];
  for (let s = state; s !== null; s = s.parent) out.push(s.node);
  return out.reverse();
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
  // Kept in the signature for callers; the linker needs only the camera motion now.
  void toImage;
  void toPitch;
  const aspect = width / Math.max(1, height);
  /** Frame-indexed candidates in normalised picture units (at most one per pixel cluster after detector NMS). */
  const byFrame = new Map<number, { image: Vec2; score: number }[]>();
  for (let f = firstFrame; f <= lastFrame; f += 1) {
    const list = (candidates[f] ?? []).map((candidate) => ({ image: [candidate.x / width, candidate.y / height] as Vec2, score: candidate.score }));
    byFrame.set(f, list);
  }

  let active: State[] = [];
  let best: State | null = null;
  const prune = (list: State[]): State[] => [...list].sort((a, b) => b.score - a.score).slice(0, BEAM);

  for (let f = firstFrame; f <= lastFrame; f += 1) {
    const candidatesHere = byFrame.get(f) ?? [];
    // Waiting hypotheses that are still within MAX_GAP stay active.
    const waiting: State[] = [];
    for (const state of active) {
      const gap = f - state.lastFrame;
      if (gap <= MAX_GAP) waiting.push(state);
      else if (best === null || state.score > best.score) best = state;
    }
    const fresh: State[] = [];
    if (candidatesHere.length > 0) {
      const generated: State[] = [];
      for (const state of waiting) {
        const gap = f - state.lastFrame;
        if (gap < 1) continue;
        const base = mapPoint(state.pos, state.lastFrame, f, motion);
        const predicted = mapPoint([state.pos[0] + state.vel[0] * gap, state.pos[1] + state.vel[1] * gap], state.lastFrame, f, motion);
        const gate = BASE_GATE + GATE_PER_FRAME * (gap - 1);
        for (const candidate of candidatesHere) {
          const dist = Math.hypot((candidate.image[0] - predicted[0]) * aspect, candidate.image[1] - predicted[1]);
          if (dist > gate) continue;
          const mappedVel: Vec2 = [(predicted[0] - base[0]) / gap, (predicted[1] - base[1]) / gap];
          const observedVel: Vec2 = [(candidate.image[0] - base[0]) / gap, (candidate.image[1] - base[1]) / gap];
          const vel: Vec2 = [mappedVel[0] * 0.5 + observedVel[0] * 0.5, mappedVel[1] * 0.5 + observedVel[1] * 0.5];
          const transitionCost = (dist * dist) / (2 * SIGMA * SIGMA * Math.max(1, gap));
          generated.push({
            score: state.score + CONF_WEIGHT * candidate.score - transitionCost - GAP_COST * (gap - 1),
            lastFrame: f,
            pos: candidate.image,
            vel,
            parent: state,
            node: { frame: f, image: candidate.image, score: candidate.score },
          });
        }
      }
      for (const candidate of candidatesHere) {
        generated.push({
          score: CONF_WEIGHT * candidate.score,
          lastFrame: f,
          pos: candidate.image,
          vel: [0, 0],
          parent: null,
          node: { frame: f, image: candidate.image, score: candidate.score },
        });
      }
      generated.sort((a, b) => b.score - a.score);
      const perEnd = new Map<string, number>();
      for (const entry of generated) {
        const key = `${entry.pos[0].toFixed(5)},${entry.pos[1].toFixed(5)}`;
        const count = perEnd.get(key) ?? 0;
        if (count >= PER_END) continue;
        perEnd.set(key, count + 1);
        fresh.push(entry);
        if (fresh.length >= BEAM * 2) break;
      }
    }
    active = [...fresh, ...prune(waiting)];
  }
  for (const state of active) if (best === null || state.score > best.score) best = state;

  const nodes = pathOf(best);
  // One detected point per frame (a state chain has at most one node per frame by construction).
  const out: BallPoint[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    out.push({ frame: node.frame, image: node.image, score: node.score, source: "detected" });
    const next = nodes[i + 1];
    if (next === undefined) continue;
    const gap = next.frame - node.frame;
    if (gap <= 1 || gap > MAX_GAP_FILL) continue;
    for (let f = node.frame + 1; f < next.frame; f += 1) {
      const w = (f - node.frame) / gap;
      const a = mapPoint(node.image, node.frame, f, motion);
      const b = mapPoint(next.image, next.frame, f, motion);
      out.push({ frame: f, image: [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w], score: 0, source: "interpolated" });
    }
  }
  return out.sort((a, b) => a.frame - b.frame);
};
