/**
 * What a clip's edited video needs (ticket scl-hyt.4): for each 3D moment
 * its pitch calibration, Tracking and the director agent, and for each of
 * the two videos a render, every step with a plain reason. Answered by the
 * one planner on the server (server/clip-plan.ts, `GET /api/clips/<id>/plan`)
 * and only shown by the app, which decides nothing of its own.
 */

import type { RenderDocument } from "./clip-edited-notes.js";
import type { Fps3d, Resolution } from "./clip-render-options.js";
import type { TimeRange } from "./clip-tracking.js";

/**
 * `ready`: nothing to do. `needed`: the video is wrong or incomplete without
 * it. `optional`: worth running again, but what is there still works.
 * `blocked`: cannot run until the moment has a pitch calibration.
 */
export type StepState = "ready" | "needed" | "optional" | "blocked";

export type PlanStep = { state: StepState; reason: string };

export type MomentPlan = {
  /** The 3D moment as the saved clip edit marks it (source seconds). */
  from: number;
  to: number;
  /** What the edited video shows there now: the 3D, the footage (no usable tracking), or nothing (outside the trim). */
  shows: "3d" | "footage" | "outside";
  /** `needed`: no pitch calibration reaches the moment, so it can be neither tracked nor directed. */
  calibration: PlanStep;
  tracking: PlanStep;
  direction: PlanStep;
};

/** A render at each 3D frame rate, for each video; a draft is null when the clip has none. */
export type RenderPlan = Record<Resolution, Record<Fps3d, PlanStep> | null>;

export type ClipPlan = {
  /** In time order. */
  moments: MomentPlan[];
  /** Null when the clip's video cannot be read. */
  render: RenderPlan | null;
  /** The stretches with a measured pitch camera: what decides whether a moment plays in 3D (shared/clip-timeline.ts). */
  cameras: TimeRange[];
};

/** The plan of one 3D moment, or undefined when the saved clip edit does not have it (a change not saved yet). */
export const momentPlanOf = (plan: ClipPlan | null, moment: TimeRange): MomentPlan | undefined =>
  plan?.moments.find((candidate) => Math.abs(candidate.from - moment.from) < 1e-3 && Math.abs(candidate.to - moment.to) < 1e-3);

const CHANGED_NAMES: Record<RenderDocument, string> = {
  edit: "the clip edit",
  scene3d: "the 3D scene",
  tracking: "the tracking",
  ballPass: "the ball pass",
};

/** What changed after a render, in words: "the clip edit and the 3D scene". */
export const changedWords = (changed: readonly RenderDocument[] | undefined): string => {
  const names = (changed ?? []).map((name) => CHANGED_NAMES[name]);
  if (names.length === 0) return "the clip edit";
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
};
