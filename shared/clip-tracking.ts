/**
 * A clip's tracking (ticket scl-99s.1, docs/clip-tracking-format.md): what
 * the server measured from the clip frame by frame - every person's track,
 * skeleton, team and pitch position, the ball, and how the camera maps the
 * picture onto the pitch. Written by server/tracking/ as
 * `<id>.tracking.json`; read by the 3D scene and the director agent.
 *
 * Units follow the clip edit (docs/clip-edit-format.md): picture positions
 * in normalised frame units ([0,0] top-left, [1,1] bottom-right), pitch
 * positions in metres on a 105 x 68 pitch (x from the left goal line, y
 * from the far touchline), times in source seconds.
 *
 * Types only, plus the skeleton's edge list: imported by the app and the
 * server.
 */

import type { Mat3, Vec2 } from "./clip-pitch.js";

export const TRACKING_VERSION = 1;

/** COCO-17 keypoint names, in the order every `keypoints` list uses. */
export const KEYPOINT_NAMES = [
  "nose", "left_eye", "right_eye", "left_ear", "right_ear",
  "left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_wrist", "right_wrist",
  "left_hip", "right_hip", "left_knee", "right_knee", "left_ankle", "right_ankle",
] as const;

/** The limbs of the stick figure: pairs of keypoint indices. */
export const SKELETON_EDGES: readonly (readonly [number, number])[] = [
  [5, 7], [7, 9], [6, 8], [8, 10], [5, 6], [5, 11], [6, 12], [11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [0, 5], [0, 6],
];

/** Who a track is: one of the two teams, a referee, a goalkeeper, or not decided. */
export type TrackRole = "team-a" | "team-b" | "referee" | "keeper" | "unknown";

export type TrackingFrame = {
  /** Analysis frame index (0-based). */
  i: number;
  /** Source seconds. */
  t: number;
  /** Index into `shots`. */
  shot: number;
  /** pitch metres -> picture (normalised); null when this frame's shot is not calibrated. */
  toImage: Mat3 | null;
  /** picture (normalised) -> pitch metres; null with `toImage`. */
  toPitch: Mat3 | null;
  /**
   * How the homography was obtained: "anchor" (a clip-edit calibration at this frame),
   * "lines" (carried by camera motion and snapped onto the painted lines),
   * "motion" (carried by camera motion only), or null when uncalibrated.
   */
  camera: "anchor" | "lines" | "motion" | null;
};

export type Shot = {
  index: number;
  /** Source seconds of its first and last analysed frame. */
  from: number;
  to: number;
  /** First and last analysis frame index. */
  firstFrame: number;
  lastFrame: number;
  /** Source times of the clip-edit calibrations that anchor this shot (empty = uncalibrated). */
  anchors: number[];
  /**
   * Every calibration the run could reach when it measured this shot, by content (ticket scl-hyt.4): a later change to
   * one that matters here makes the tracking out of date (server/clip-plan.ts). Absent in trackings made before that,
   * which are compared by the calibrations' times alone.
   */
  calibrations?: ShotCalibration[];
};

export type ShotCalibration = {
  /** Its `at` in the clip edit; null for one without a moment. */
  at: number | null;
  /** A fingerprint of its four points. */
  fingerprint: string;
  /** Whether it anchored this shot's camera; false: it was reached for, but belongs to another shot. */
  anchors: boolean;
};

export type TrackSample = {
  /** Analysis frame index. */
  f: number;
  /** [x1, y1, x2, y2], normalised. */
  box: [number, number, number, number];
  /** Detection confidence 0..1. */
  score: number;
  /** 17 COCO keypoints, each [x, y, confidence] (x, y normalised). */
  keypoints: [number, number, number][];
  /** The point the person stands on, in the picture: the ankles' midpoint, or the box's bottom centre. */
  foot: Vec2;
  /** Smoothed pitch position in metres; null when the frame is uncalibrated. */
  pitch: Vec2 | null;
  /** The foot point through the frame's homography, before smoothing. */
  pitchRaw: Vec2 | null;
  /** True when the tracker carried the track through this frame without a detection (box predicted, no keypoints). */
  predicted?: true;
};

export type Track = {
  /** Unique in the document, and kept when a stretch is tracked again (server/tracking/merge.ts). */
  id: number;
  role: TrackRole;
  /** Share of the track's frames whose colour voted for `role` (0..1). */
  roleConfidence: number;
  /** The median torso colour, #rrggbb. */
  colour: string;
  /** The shot of its first sample. */
  shot: number;
  firstFrame: number;
  lastFrame: number;
  samples: TrackSample[];
};

export type BallSample = {
  f: number;
  /** Picture position (normalised). */
  image: Vec2;
  /** Pitch metres, assuming the ball is on the ground (wrong while it is in the air); null when uncalibrated. */
  pitch: Vec2 | null;
  /** Detector confidence; 0 for interpolated samples. */
  score: number;
  source: "detected" | "interpolated";
};

export type ClipTracking = {
  version: typeof TRACKING_VERSION;
  clipId: string;
  createdAt: string;
  /** The clip's own picture. */
  source: { width: number; height: number; fps: number; durationSeconds: number };
  analysis: {
    /** Frames analysed per second of source time; frame i is at source second i / fps. */
    fps: number;
    frames: number;
    /** Wall-clock seconds the tracking took, and analysed frames per wall-clock second. */
    seconds: number;
    framesPerSecond: number;
    models: { pose: string; ball: string };
    /** The clip-edit calibrations used, with the analysis frame each was anchored at. */
    calibrations: { at: number; frame: number; located: boolean }[];
  };
  /**
   * The stretches of the clip that were tracked (source seconds), when not the whole clip: a 3D
   * moment's "Track" measures only that moment plus a second each side and merges it in. Frames,
   * tracks and the ball exist only inside these; look a frame up by its `i`, not its position.
   * Absent: the whole clip was tracked.
   */
  ranges?: { from: number; to: number }[];
  /** Source times where the picture cuts to another shot. */
  cuts: number[];
  shots: Shot[];
  frames: TrackingFrame[];
  /** The two teams' torso colours (#rrggbb); "team-a" is the team with more tracked players. */
  teams: { "team-a": string | null; "team-b": string | null };
  tracks: Track[];
  /**
   * The highest track id this clip ever used, written once a stretch was tracked again (ticket scl-hyt.1): ids no
   * track has any more are never given to someone else, because the 3D scene may still name them.
   */
  lastTrackId?: number;
  /**
   * Stretches (source seconds) where the person once measured as `track` is still in the picture but goes by another
   * number since a stretch was tracked again (ticket scl-hyt.5). A person who only left the picture is not here.
   */
  renumbered?: { track: number; from: number; to: number }[];
  ball: { samples: BallSample[]; note: string };
};

/** A stretch of source seconds. */
export type TimeRange = { from: number; to: number };

/** The stretches of the clip whose frames have a measured pitch camera (from their first to their last frame). */
export const pitchCameraRanges = (tracking: Pick<ClipTracking, "frames" | "analysis"> | null): TimeRange[] => {
  if (tracking === null) return [];
  const fps = tracking.analysis.fps;
  const out: { first: number; last: number }[] = [];
  for (const frame of [...tracking.frames].sort((a, b) => a.i - b.i)) {
    if (frame.toImage === null || frame.toPitch === null) continue;
    const open = out[out.length - 1];
    if (open !== undefined && frame.i === open.last + 1) open.last = frame.i;
    else out.push({ first: frame.i, last: frame.i });
  }
  return out.map(({ first, last }) => ({ from: first / fps, to: last / fps }));
};

/**
 * Whether a 3D moment has usable tracking: at least one frame inside the
 * moment itself (not its lead or margin) has a pitch camera. `cameras`:
 * `pitchCameraRanges` of the clip's tracking. Out-of-date tracking counts.
 */
export const hasPitchCamera = (cameras: readonly TimeRange[], range: TimeRange): boolean =>
  cameras.some((camera) => camera.from <= range.to + 1e-6 && camera.to >= range.from - 1e-6);

/** Seconds tracked (and sliced) after a 3D moment. */
export const MOMENT_MARGIN = 1;
/**
 * Seconds tracked (and sliced) before a 3D moment: the Ball mode reaches this far back (`BALL_LEAD`), where a long
 * ball kicked just before the 3D bar is keyed, so its kick lines up through measured cameras like the rest of the
 * flight instead of through an older calibration (ticket scl-7rb.17).
 */
export const MOMENT_LEAD = 2;

/**
 * The part of a tracking a stretch of the clip needs: its frames, the
 * samples of every track inside it and the ball there, `lead` seconds
 * before and `margin` seconds after. Shots, teams and the rest are kept whole.
 */
export const sliceTracking = (tracking: ClipTracking, from: number, to: number, margin = MOMENT_MARGIN, lead = MOMENT_LEAD): ClipTracking => {
  const first = Math.floor((from - lead) * tracking.analysis.fps);
  const last = Math.ceil((to + margin) * tracking.analysis.fps);
  const inside = (f: number) => f >= first && f <= last;
  return {
    ...tracking,
    frames: tracking.frames.filter((frame) => inside(frame.i)),
    tracks: tracking.tracks
      .filter((track) => track.lastFrame >= first && track.firstFrame <= last)
      .map((track) => ({ ...track, samples: track.samples.filter((sample) => inside(sample.f)) }))
      .filter((track) => track.samples.length > 0),
    ball: { ...tracking.ball, samples: tracking.ball.samples.filter((sample) => inside(sample.f)) },
  };
};
