/**
 * What a clip's edited video needs (ticket scl-hyt.4): for each 3D moment
 * its pitch calibration, Tracking and the director agent, and for each of
 * the two videos a render, every step with a plain reason. Answered by the
 * one planner on the server (server/clip-plan.ts, `GET /api/clips/<id>/plan`)
 * and only shown by the app, which decides nothing of its own.
 */

import type { RenderDocument } from "./clip-edited-notes.js";
import type { Fps3d, Resolution } from "./clip-render-options.js";
import type { MissingPlayer } from "./clip-scene3d-tracks.js";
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
  /** The players its story names that the tracking does not have when the story uses them (ticket scl-hyt.1); never stops a render. */
  missing: MissingPlayer[];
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

/**
 * What the editor's one button offers. "Make 3D": a moment that would show
 * was never made (never tracked, or without a story) and can be. Else it
 * speaks of the video rendered last: `stale` is null without one.
 */
export type PipelineAction = "Make 3D" | "Update video" | "Render" | "Up to date";
export const pipelineAction = (moments: readonly MomentPlan[], stale: boolean | null): PipelineAction => {
  const shown = moments.filter((moment) => moment.shows !== "outside");
  if (shown.some((moment) => moment.direction.state === "needed" || (moment.shows === "footage" && moment.tracking.state === "needed"))) return "Make 3D";
  if (stale === null) return "Render";
  return stale || shown.some((moment) => moment.tracking.state === "needed") ? "Update video" : "Up to date";
};

/** The plan of one 3D moment, or undefined when the saved clip edit does not have it (a change not saved yet). */
export const momentPlanOf = (plan: ClipPlan | null, moment: TimeRange): MomentPlan | undefined =>
  plan?.moments.find((candidate) => Math.abs(candidate.from - moment.from) < 1e-3 && Math.abs(candidate.to - moment.to) < 1e-3);

/** A missing player as the warning names them: "Man Utd 2 (#56)", or "Player #56" without a name. */
export const missingName = ({ name, track }: MissingPlayer): string => (name === null ? `Player #${track}` : `${name} (#${track})`);

/** What is wrong with a missing player: "is missing from the tracking", or from when they go by another number. */
export const missingWhat = ({ from }: MissingPlayer): string => (from === null ? "is missing from the tracking" : `loses their number from ${(Math.round(from * 10) / 10).toFixed(1)} s`);

/** What the edited video leaves out (or may add) because of a missing player, as one sentence. */
export const missingEffect = ({ from, lost, extra }: MissingPlayer): string =>
  [from === null ? null : "After that they show without their name and number.", lost.length > 0 ? `Will not show: ${lost.join(", ")}.` : null, extra].filter((part) => part !== null).join(" ");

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
