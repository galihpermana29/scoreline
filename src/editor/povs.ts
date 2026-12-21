import { round3 } from "../../shared/clip-edit";
import { SHOT_MIN_GAP, type CameraShot, type ShotView } from "../../shared/clip-scene3d";

/**
 * Camera POVs (ticket scl-7rb.14): a 3D moment's shots as the editor
 * handles them - markers on the timeline's Camera POV lane under each 3D
 * bar, each setting the 3D camera from its time on. The data is the scene
 * entry's `shots` (docs/clip-scene3d-format.md "Camera"), so the render and
 * the director agent read exactly what the lane shows.
 */

/** Shots in time order, each at least this far after the one before (the scene format's rule). */
export const MIN_GAP = SHOT_MIN_GAP;

export type Range = { from: number; to: number };

/** The key of a 3D moment's range (the editor's per-moment memory). */
export const rangeKey = (range: Range): string => `${round3(range.from)}|${round3(range.to)}`;

/**
 * Where a POV can go near `t` inside `range` without coming closer than
 * MIN_GAP to any of `others`: `t` itself when free, else the nearest free
 * time (searched outwards in small steps), or null when the moment has no
 * room left.
 */
export const freeTime = (others: readonly CameraShot[], t: number, range: Range): number | null => {
  const clamp = (value: number) => round3(Math.min(range.to, Math.max(range.from, value)));
  const free = (value: number) => others.every((shot) => Math.abs(shot.t - value) >= MIN_GAP - 1e-9);
  const start = clamp(t);
  if (free(start)) return start;
  for (let step = 0.01; step <= range.to - range.from + 0.01; step += 0.01) {
    for (const candidate of [clamp(start + step), clamp(start - step)]) if (free(candidate)) return candidate;
  }
  return null;
};

/**
 * The shot list with a hand-set angle at scene time `t` ("Use this angle",
 * or a view cone dragged on the top-down pitch): a shot already at that
 * time (within MIN_GAP) becomes the custom angle, keeping its time, move
 * and seconds; otherwise a new custom shot is added. Answers the sorted
 * list and the custom shot's index in it.
 */
export const withCustomAngle = (shots: readonly CameraShot[], t: number, view: ShotView): { shots: CameraShot[]; index: number } => {
  const sorted = [...shots].sort((a, b) => a.t - b.t);
  const near = sorted.findIndex((shot) => Math.abs(shot.t - t) < MIN_GAP);
  if (near >= 0) {
    const old = sorted[near]!;
    const next: CameraShot = {
      t: old.t,
      shot: "custom",
      view,
      ...(old.transition !== undefined ? { transition: old.transition } : {}),
      ...(old.duration !== undefined && old.shot !== "orbit" ? { duration: old.duration } : {}),
    };
    return { shots: sorted.map((shot, index) => (index === near ? next : shot)), index: near };
  }
  const added: CameraShot = { t, shot: "custom", view };
  const next = [...sorted, added].sort((a, b) => a.t - b.t);
  return { shots: next, index: next.indexOf(added) };
};

/**
 * How the 3D moments' ranges changed between two states of the clip edit
 * (each list in time order): ranges in both are untouched; of the rest,
 * those before and after pair up in time order as moved or resized
 * moments, and the leftovers were removed (before only) or added (after
 * only - a new moment, or an undo bringing one back).
 */
export const pairRanges = (before: readonly Range[], after: readonly Range[]): { changed: [Range, Range][]; removed: Range[]; added: Range[] } => {
  const same = (a: Range, b: Range) => Math.abs(a.from - b.from) < 1e-6 && Math.abs(a.to - b.to) < 1e-6;
  const goneBefore = before.filter((range) => !after.some((other) => same(range, other)));
  const newAfter = after.filter((range) => !before.some((other) => same(range, other)));
  const count = Math.min(goneBefore.length, newAfter.length);
  return {
    changed: goneBefore.slice(0, count).map((range, index): [Range, Range] => [range, newAfter[index]!]),
    removed: goneBefore.slice(count),
    added: newAfter.slice(count),
  };
};
