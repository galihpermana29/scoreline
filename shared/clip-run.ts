/**
 * A run (ticket scl-hyt.5): one press of Start does what was ticked in the
 * render dialog - Tracking and the director agent for each 3D moment, then
 * one render - from a snapshot of the clip taken at Start. The server drives
 * it (server/clip-run.ts, `/api/clips/<id>/run`); the editor starts it, shows
 * its one status and can stop it.
 */

import type { Fps3d, Resolution } from "./clip-render-options.js";
import type { TimeRange } from "./clip-tracking.js";

/** What Start asks for: exactly these steps, never more. */
export type RunRequest = {
  /** The 3D moments of the saved clip edit with something to do. */
  moments: (TimeRange & { track: boolean; direct: boolean })[];
  /** The video to make at the end, or null to leave the render out. */
  render: { resolution: Resolution; fps3d: Fps3d } | null;
  /** Where every Track of the run runs. */
  where: "server" | "mac";
};

/** `skipped`: it could not make sense any more (no pitch camera was found); `stopped`: it was cut off. */
export type RunStepState = "waiting" | "running" | "done" | "skipped" | "failed" | "stopped";

export type RunStep = {
  kind: "track" | "direct" | "render";
  /** The 3D moment it belongs to; null for the render. */
  moment: TimeRange | null;
  state: RunStepState;
  /** 0..1 while it runs and can be measured, else null. */
  progress: number | null;
  /** What it is doing now, in plain words. */
  stage: string | null;
  /** How it went: its cost, its time. */
  note: string | null;
  /** Something the person must know although the run went on. */
  warning: string | null;
  startedAt: string | null;
  finishedAt: string | null;
};

export type ClipRun = {
  id: string;
  clipId: string;
  /** `interrupted`: the server went down while it was running. */
  state: "running" | "done" | "failed" | "stopped" | "interrupted";
  /** Stop was pressed and the active step is still going down. */
  stopping: boolean;
  startedAt: string;
  finishedAt: string | null;
  where: RunRequest["where"];
  render: RunRequest["render"];
  /** In the order they run. */
  steps: RunStep[];
  /** Why it ended early, or null. */
  message: string | null;
};

const seconds = (value: number): string => String(Math.round(value * 10) / 10);

/** A step as a sentence names it: "tracking 30.8-35.6 s". */
export const stepWords = (step: Pick<RunStep, "kind" | "moment">): string => {
  if (step.moment === null) return "the render";
  return `${step.kind === "track" ? "tracking" : "the agent on"} ${seconds(step.moment.from)}-${seconds(step.moment.to)} s`;
};
