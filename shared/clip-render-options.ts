/**
 * What a person chooses for one render (ticket scl-hyt.3): the output
 * resolution and how often the 3D is drawn. Both belong to the render
 * request, never to the clip edit or the 3D scene, so a draft and the
 * full-resolution video are drawn from exactly the same documents.
 *
 * Shared by the server (which checks a request and answers the choices) and
 * the editor's render dialog.
 */

import { outputSize } from "./clip-format.js";
import type { ClipEdit } from "./clip-edit.js";
import { buildTimeline } from "./clip-timeline.js";
import type { TimeRange } from "./clip-tracking.js";

/** Which of a clip's two edited videos: `full` at the clip's own resolution, `draft` the 720p Draft video. */
export const RESOLUTIONS = ["full", "draft"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

/** How often the 3D is drawn at most, in frames per second; the video itself always keeps the clip's own rate. */
export const FPS_3D_VALUES = [30, 50] as const;
export type Fps3d = (typeof FPS_3D_VALUES)[number];
export const DEFAULT_FPS_3D: Record<Resolution, Fps3d> = { full: 50, draft: 30 };

/** The short side of a Draft video: 1280x720 for 16:9, 720x1280 for 9:16. */
export const DRAFT_SHORT_SIDE = 720;

export type Size = { width: number; height: number };

const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);

/** The Draft video's size for a full-resolution output, or null when that output is 720p or smaller already. */
export const draftSize = (full: Size): Size | null => {
  const short = Math.min(full.width, full.height);
  if (short <= DRAFT_SHORT_SIDE) return null;
  const scale = DRAFT_SHORT_SIDE / short;
  return { width: even(full.width * scale), height: even(full.height * scale) };
};

/** The rate the 3D is really drawn at: the chosen one, never above the clip's own. */
export const drawnFps3d = (chosen: Fps3d, clipFps: number): number => Math.round(Math.min(chosen, clipFps) * 1000) / 1000;

/** The choice behind a drawn rate (an edited video's notes hold what was drawn), or null when nothing says. */
export const chosenFps3d = (drawn: number | null): Fps3d | null => (drawn === null ? null : drawn > 30 ? 50 : 30);

/** What the render dialog offers for a clip, and what it starts on. */
export type RenderOptions = {
  full: Size;
  /** Null: the full output is no larger than 720p, so there is no draft to make. */
  draft: Size | null;
  /** The clip's own frame rate, which every edited video keeps. */
  fps: number;
  /** Whether the 3D frame rate changes anything: the clip runs above 30 fps and a moment plays in 3D. */
  choosesFps3d: boolean;
  /** The choices used last on this clip, read from its edited videos; the defaults without one. */
  last: { resolution: Resolution; fps3d: Record<Resolution, Fps3d> };
};

/**
 * The choices for a clip. `videos`: what its edited videos say about
 * themselves (when each was rendered and the rate its 3D was drawn at);
 * `cameras`: the stretches with a measured pitch camera, which decide what
 * plays in 3D (shared/clip-timeline.ts).
 */
export const renderOptions = (
  edit: ClipEdit,
  source: Size & { fps: number },
  videos: Record<Resolution, { renderedAt: string; fps3d: number | null } | null>,
  cameras: readonly TimeRange[],
): RenderOptions => {
  const { width, height } = outputSize(edit.format?.ratio ?? "original", source);
  const full = { width, height };
  const draft = draftSize(full);
  const latest = latestResolution(videos) ?? "draft";
  return {
    full,
    draft,
    fps: source.fps,
    choosesFps3d: source.fps > 30.01 && buildTimeline(edit, null, cameras).pieces.some((piece) => piece.kind === "3d"),
    last: {
      resolution: draft === null ? "full" : latest,
      fps3d: { full: chosenFps3d(videos.full?.fps3d ?? null) ?? DEFAULT_FPS_3D.full, draft: chosenFps3d(videos.draft?.fps3d ?? null) ?? DEFAULT_FPS_3D.draft },
    },
  };
};

/** Which of the two videos was rendered last, or null without any. */
export const latestResolution = (videos: Record<Resolution, { renderedAt: string } | null>): Resolution | null => {
  if (videos.full === null) return videos.draft === null ? null : "draft";
  return videos.draft !== null && Date.parse(videos.draft.renderedAt) > Date.parse(videos.full.renderedAt) ? "draft" : "full";
};
