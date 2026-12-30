/**
 * The planner (ticket scl-hyt.4): what each 3D moment of a clip and its
 * edited videos need, and why. The one place that judges it: the render
 * dialog and the Track panel show its answer
 * (`GET /api/clips/<id>/plan`, shared/clip-plan.ts), and the director agent
 * (server/clip-direct.ts) tracks a moment first exactly when it says so.
 *
 * Tracking is judged moment by moment, on what the tracker read there: the
 * stretch it covered and the calibrations its camera came from, by content
 * (server/tracking/calibrations.ts). Notes, drawings, trim, freezes, zoom
 * and format never make it out of date.
 */

import { createHash } from "node:crypto";
import { drawingInside } from "../shared/clip-drawings3d.js";
import { calibrationsOf, moments3dOf, type ClipEdit } from "../shared/clip-edit.js";
import type { PitchCalibration } from "../shared/clip-pitch.js";
import { changedWords, type ClipPlan, type MomentPlan, type PlanStep, type RenderPlan } from "../shared/clip-plan.js";
import { drawnFps3d, FPS_3D_VALUES, type Fps3d, type RenderOptions, type Resolution } from "../shared/clip-render-options.js";
import { hasStory, sceneFor, storyRange, storySpansMoment, type MomentScene, type Scene3d } from "../shared/clip-scene3d.js";
import { missingPlayers, type TrackSpans } from "../shared/clip-scene3d-tracks.js";
import { buildTimeline } from "../shared/clip-timeline.js";
import { hasPitchCamera, MOMENT_LEAD, MOMENT_MARGIN, pitchCameraRanges, type ClipTracking, type TimeRange, type Track } from "../shared/clip-tracking.js";
import type { EditedVideo } from "./clip-library.js";
import { calibrationFingerprint, reachingCalibrations } from "./tracking/calibrations.js";

// ---------- what a tracking says about itself ----------

/** The part of a tracking the planner reads: small enough to keep in memory, unlike the document. */
export type TrackingDigest = {
  fps: number;
  /** The last analysis frame the clip can have. */
  lastFrame: number;
  /** The stretches tracked. */
  ranges: TimeRange[];
  /** The stretches with a measured pitch camera. */
  cameras: TimeRange[];
  cuts: number[];
  /** Where every tracked person has a pitch position. */
  tracks: TrackSpans[];
  /** Where a person goes by another number than before (shared/clip-tracking.ts). */
  renumbered: (TimeRange & { track: number })[];
  shots: {
    from: number;
    to: number;
    /** The calibrations reached for there; `fingerprint` null in trackings that did not record it. */
    calibrations: { at: number | null; fingerprint: string | null; anchors: boolean }[];
  }[];
};

/** The stretches of a track the 3D can draw: runs of consecutive frames with a pitch position. */
const drawnSpans = (track: Track, fps: number): TimeRange[] => {
  const runs: { first: number; last: number }[] = [];
  for (const { f, pitch } of track.samples) {
    if (pitch === null) continue;
    const open = runs[runs.length - 1];
    if (open !== undefined && f === open.last + 1) open.last = f;
    else runs.push({ first: f, last: f });
  }
  return runs.map(({ first, last }) => ({ from: first / fps, to: last / fps }));
};

const sameAt = (a: number | null, b: number | null): boolean => (a === null || b === null ? a === b : Math.abs(a - b) < 1e-3);

export const digestTracking = (tracking: ClipTracking): TrackingDigest => {
  const { fps } = tracking.analysis;
  const duration = tracking.source.durationSeconds;
  return {
    fps,
    // The duration is rounded to a hundredth: never count a frame that may not exist.
    lastFrame: Math.max(0, Math.floor((duration - 0.005) * fps) - 1),
    ranges: tracking.ranges ?? [{ from: 0, to: duration }],
    cameras: pitchCameraRanges(tracking),
    cuts: tracking.cuts,
    tracks: tracking.tracks.map((track) => ({ id: track.id, spans: drawnSpans(track, fps) })),
    renumbered: tracking.renumbered ?? [],
    shots: tracking.shots.map((shot) => ({
      from: shot.firstFrame / fps,
      to: shot.lastFrame / fps,
      calibrations:
        shot.calibrations ??
        // Made before fingerprints: every calibration the run listed, known by its time alone.
        tracking.analysis.calibrations.map(({ at, located }) => ({ at: located ? null : at, fingerprint: null, anchors: shot.anchors.some((anchor) => sameAt(anchor, at)) })),
    })),
  };
};

// ---------- tracking ----------

/** Whether the tracked stretches cover the whole moment (as far as the clip has frames). */
const covers = (digest: TrackingDigest, moment: TimeRange): boolean => {
  let reached = moment.from;
  for (const range of [...digest.ranges].sort((a, b) => a.from - b.from)) {
    if (range.from > reached + 0.05) break;
    reached = Math.max(reached, range.to);
  }
  return reached >= Math.min(moment.to, digest.lastFrame / digest.fps) - 0.05;
};

/** The calibrations a known cut separates from a stretch are in another shot: they cannot give it a camera. */
const inSameShot = (digest: TrackingDigest | null, calibrations: readonly PitchCalibration[], range: TimeRange): PitchCalibration[] => {
  if (digest === null) return [...calibrations];
  const { fps } = digest;
  const cuts = digest.cuts.map((cut) => Math.round(cut * fps));
  return calibrations.filter(({ at }) => {
    if (at === undefined) return true;
    const frame = Math.round(at * fps);
    // A cut is the first frame of the shot after it.
    return !cuts.some((cut) => (frame < cut && cut <= Math.ceil(range.from * fps - 1e-6)) || (cut <= frame && cut > Math.floor(range.to * fps + 1e-6)));
  });
};

/**
 * Whether the calibrations a moment's camera was measured with are still the
 * clip edit's. In every shot of the moment: nothing it was anchored on was
 * moved or removed, and nothing new reaches it.
 */
const calibrationsHold = (digest: TrackingDigest, calibrations: readonly PitchCalibration[], moment: TimeRange): boolean =>
  digest.shots.every((shot) => {
    const range = { from: Math.max(moment.from, shot.from), to: Math.min(moment.to, shot.to) };
    if (range.to < range.from) return true;
    const matches = (known: { fingerprint: string | null }, now: PitchCalibration) => known.fingerprint === null || known.fingerprint === calibrationFingerprint(now);
    const anchored = reachingCalibrations(
      shot.calibrations.filter((known) => known.anchors),
      range.from,
      range.to,
      Infinity,
    ).every((known) => calibrations.some((now) => sameAt(now.at ?? null, known.at) && matches(known, now)));
    const nothingNew = inSameShot(digest, reachingCalibrations(calibrations, range.from, range.to), range).every((now) => {
      const known = shot.calibrations.find((candidate) => sameAt(candidate.at, now.at ?? null));
      // One the run placed in another shot stays there however its lines move; one without a moment may land anywhere.
      return known !== undefined && (matches(known, now) || (!known.anchors && now.at !== undefined));
    });
    return anchored && nothingNew;
  });

/** Whether a moment can be tracked, and whether it must be. `tracking`: the clip's, null when it was never tracked. */
export const planTracking = (edit: ClipEdit, tracking: TrackingDigest | null, moment: TimeRange): Pick<MomentPlan, "calibration" | "tracking"> => {
  const calibrations = calibrationsOf(edit);
  const usable = tracking !== null && hasPitchCamera(tracking.cameras, moment);
  const covered = tracking !== null && covers(tracking, moment);
  const current = tracking !== null && covered && calibrationsHold(tracking, calibrations, moment);
  if (current && usable) {
    return { calibration: { state: "ready", reason: "The pitch is lined up." }, tracking: { state: "ready", reason: "The players and the ball are measured." } };
  }
  const stretch = { from: Math.max(0, moment.from - MOMENT_LEAD), to: moment.to + MOMENT_MARGIN };
  const reaching = inSameShot(tracking, reachingCalibrations(calibrations, stretch.from, stretch.to), moment);
  if (reaching.length === 0 || current) {
    const why = calibrations.length === 0 ? "This clip has no pitch calibration yet." : current ? "It was tracked, but no pitch calibration belongs to this shot." : "The clip's pitch calibrations are in another shot or too far away.";
    return {
      calibration: { state: "needed", reason: `${why} Set one inside the moment.` },
      tracking: { state: "blocked", reason: usable ? "It keeps its earlier tracking until the pitch is lined up again." : "It needs a pitch calibration first." },
    };
  }
  const reason =
    tracking === null || !tracking.ranges.some((range) => range.from < moment.to && range.to > moment.from)
      ? "It was never tracked."
      : !covered
        ? "The moment runs past the stretch that was tracked."
        : "Its pitch calibrations changed since it was tracked.";
  return { calibration: { state: "ready", reason: "The pitch is lined up." }, tracking: { state: "needed", reason } };
};

// ---------- direction ----------

/** JSON with every object's keys in order, so the same content always reads the same. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === "object" && inner !== null && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : inner,
  );

/** A fingerprint of the person's notes and drawings inside a stretch: what the director agent is given as its brief. */
export const briefFingerprint = (edit: ClipEdit, range: TimeRange): string => {
  const notes = edit.notes.filter((note) => note.t >= range.from - 1e-6 && note.t <= range.to + 1e-6).map(canonical).sort();
  const items = edit.items.filter((item) => drawingInside(item, range)).map(canonical).sort();
  return createHash("sha256").update(JSON.stringify([notes, items])).digest("hex").slice(0, 32);
};

const seconds = (value: number): string => String(Math.round(value * 10) / 10);

const planDirection = (edit: ClipEdit, entry: MomentScene | undefined, moment: TimeRange, canRun: boolean): PlanStep => {
  if (!hasStory(entry)) return canRun ? { state: "needed", reason: "It has no story yet." } : { state: "blocked", reason: "It needs a pitch calibration first." };
  const reasons: string[] = [];
  if (!storySpansMoment(entry, moment)) {
    const told = storyRange(entry);
    reasons.push(`Its story was told for ${seconds(told.from)}-${seconds(told.to)} s and does not cover the whole moment.`);
  }
  if (entry.directed !== undefined && briefFingerprint(edit, entry.directed) !== entry.directed.brief) reasons.push("The notes or drawings changed since the agent ran.");
  return reasons.length > 0 && canRun ? { state: "optional", reason: reasons.join(" ") } : { state: "ready", reason: "It has its story." };
};

// ---------- the whole clip ----------

const planRender = (options: RenderOptions, videos: Record<Resolution, EditedVideo | null>, waiting: boolean): RenderPlan => {
  const step = (resolution: Resolution, fps3d: Fps3d): PlanStep => {
    const video = videos[resolution];
    if (video === null) return { state: "needed", reason: "Not made yet" };
    if (video.stale) return { state: "needed", reason: `Out of date: ${changedWords(video.changed)} changed` };
    if (options.choosesFps3d && video.fps3d !== null && video.fps3d !== drawnFps3d(fps3d, options.fps)) return { state: "needed", reason: `Its 3D was drawn at ${video.fps3d} fps` };
    if (waiting) return { state: "needed", reason: "Made before the steps above" };
    return { state: "ready", reason: "Up to date" };
  };
  const both = (resolution: Resolution) => Object.fromEntries(FPS_3D_VALUES.map((fps3d) => [fps3d, step(resolution, fps3d)])) as Record<Fps3d, PlanStep>;
  return { full: both("full"), draft: options.draft === null ? null : both("draft") };
};

export const planClip = (input: {
  edit: ClipEdit;
  scene: Scene3d;
  tracking: TrackingDigest | null;
  /** What a render would offer and make now (server/clip-render.ts `status`). */
  options: RenderOptions | null;
  videos: Record<Resolution, EditedVideo | null>;
}): ClipPlan => {
  const { edit, scene, tracking } = input;
  const cameras = tracking?.cameras ?? [];
  const shown = new Set(buildTimeline(edit, scene, cameras).pieces.flatMap((piece) => (piece.kind === "3d" ? [piece.index] : [])));
  const moments = moments3dOf(edit).map((moment, index): MomentPlan => {
    const range = { from: moment.from, to: moment.to };
    const steps = planTracking(edit, tracking, range);
    const entry = sceneFor(scene, range);
    return {
      ...range,
      shows: shown.has(index) ? "3d" : moment.to <= edit.trim.start || moment.from >= edit.trim.end ? "outside" : "footage",
      ...steps,
      direction: planDirection(edit, entry, range, steps.calibration.state === "ready"),
      missing: missingPlayers(entry, range, tracking?.tracks ?? [], cameras, tracking?.renumbered ?? []),
    };
  });
  const waiting = moments.some((moment) => moment.shows !== "outside" && (moment.tracking.state === "needed" || moment.direction.state === "needed"));
  return { moments, render: input.options === null ? null : planRender(input.options, input.videos, waiting), cameras };
};
