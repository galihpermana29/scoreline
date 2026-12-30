/**
 * Measures a clip into its tracking (docs/clip-tracking-format.md): one
 * ffmpeg decode at the analysis rate feeds, frame by frame, the camera
 * motion and cut measures, the people and ball detectors; then the camera
 * is solved from the clip edit's calibrations, people are tracked per
 * shot, given teams and pitch positions, and the ball path is picked.
 */

import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { deserialize, serialize } from "node:v8";
import type { ClipEdit } from "../../shared/clip-edit.js";
import { calibrationsOf } from "../../shared/clip-edit.js";
import { calibrationFingerprint, reachingCalibrations } from "./calibrations.js";
import { pitchMapping, type Mat3, type PitchCalibration, type Vec2 } from "../../shared/clip-pitch.js";
import { TRACKING_VERSION, type BallSample, type ClipTracking, type Track, type TrackSample } from "../../shared/clip-tracking.js";
import { frameReader, probeVideo } from "../clip-render.js";
import { runProcess } from "../recorder.js";
import { trackBall } from "./ball.js";
import {
  histogramDistance,
  ANCHOR_SNAP,
  snapToLines,
  loadOpenCv,
  mapFactor,
  measureMotion,
  createOverlayCells,
  type OverlayCells,
  solveCamera,
  toMapFrame,
  type MapBox,
  type MapFrame,
} from "./camera.js";
import { containment, createDetector, iou, type BallCandidate, type Detection } from "./detect.js";
import { invert, project, roundMat } from "./geometry.js";
import { BALL_MODEL, ensureModel, POSE_MODEL } from "./models.js";
import { assignTeams, toLab, torsoColour, type Lab, type Rgb } from "./teams.js";
import { joinTracks, trackShot, type RawTrack } from "./tracker.js";

export const DEFAULT_ANALYSIS_FPS = 25;

/** A cut: the colour histogram jumps, or jumps less but the motion cannot be measured at all. */
const CUT_HISTOGRAM = 0.3;
const CUT_HISTOGRAM_NO_MOTION = 0.05;
/** Pitch margin (metres) outside which a person is a spectator, coach or ball kid, not a player or official. */
const OFF_PITCH = 3;

export type TrackOptions = {
  ffmpeg: string;
  ffprobe: string;
  modelsDir: string;
  clipId: string;
  video: string;
  edit: ClipEdit | null;
  fps?: number;
  /** Analyse only the first this-many source seconds (a quick look while tuning); the whole clip when left out. */
  limitSeconds?: number;
  /**
   * Track only this stretch of source seconds (a 3D moment plus its margin). People and the ball are
   * detected inside it only; the decode reaches out to the nearest calibration on each side (at most
   * CARRY_SECONDS away) so the camera can be carried into the stretch. The document then holds this
   * stretch alone, with frame indices of the whole clip (server/tracking/merge.ts merges it in).
   */
  range?: { from: number; to: number };
  /** 0..1, called often. */
  onProgress?: (progress: number, stage: string) => void;
  isCancelled?: () => boolean;
  log?: (line: string) => void;
};

const r4 = (value: number): number => Math.round(value * 10000) / 10000;
const r2 = (value: number): number => Math.round(value * 100) / 100;

/** What one decode pass measured, frame by frame (before shots, camera and tracks are worked out). */
type Measured = {
  width: number;
  height: number;
  sourceFps: number;
  maps: MapFrame[];
  /** motion[f]: frame f-1 -> f as measured (null when it could not be), before cuts are decided. */
  motion: (Mat3 | null)[];
  /** Colour histogram change from the previous frame (0 = identical). */
  jumps: number[];
  people: Detection[][];
  balls: BallCandidate[][];
  colours: (Rgb | null)[][];
};

/** The decode pass: camera motion, cut measure, people, ball candidates and torso colours of every analysed frame. */
/** The frames one run decodes: [first, first + count) of the whole clip's analysis frames, people detected in [detectFirst, detectLast]. */
export type Window = { first: number; count: number; detectFirst: number; detectLast: number };

/** The decode window of a run: the whole clip, its first seconds, or a range reaching out to the nearest calibrations. */
const decodeWindow = (options: TrackOptions, fps: number, fullDuration: number): Window => {
  const total = Math.max(1, Math.floor(fullDuration * fps));
  if (options.range === undefined) {
    const count = options.limitSeconds !== undefined ? Math.max(1, Math.min(total, Math.floor(options.limitSeconds * fps))) : total;
    return { first: 0, count, detectFirst: 0, detectLast: count - 1 };
  }
  const detectFirst = Math.max(0, Math.floor(options.range.from * fps));
  const detectLast = Math.min(total - 1, Math.max(detectFirst, Math.ceil(options.range.to * fps)));
  const ats = reachingCalibrations(options.edit === null ? [] : calibrationsOf(options.edit), detectFirst / fps, detectLast / fps).flatMap((calibration) => calibration.at ?? []);
  const first = Math.max(0, Math.min(detectFirst, ...ats.map((at) => Math.floor(at * fps))));
  const last = Math.min(total - 1, Math.max(detectLast, ...ats.map((at) => Math.ceil(at * fps))));
  return { first, count: last - first + 1, detectFirst, detectLast };
};

const measure = async (options: TrackOptions, fps: number, progress: (value: number, stage: string) => void, window: Window): Promise<Measured> => {
  const cancelled = options.isCancelled ?? (() => false);
  const log = options.log ?? (() => undefined);
  const [posePath, ballPath] = [await ensureModel(options.modelsDir, POSE_MODEL, log), await ensureModel(options.modelsDir, BALL_MODEL, log)];
  const detector = await createDetector(posePath, ballPath);
  try {
    return await measureWith(options, fps, progress, window, detector, cancelled);
  } finally {
    await detector.release();
  }
};

const measureWith = async (
  options: TrackOptions,
  fps: number,
  progress: (value: number, stage: string) => void,
  window: Window,
  detector: Awaited<ReturnType<typeof createDetector>>,
  cancelled: () => boolean,
): Promise<Measured> => {
  const cv = await loadOpenCv();
  const info = await probeVideo(options.ffprobe, options.video);
  const { width, height } = info;
  const detected = window.detectLast - window.detectFirst + 1;
  // Progress weighs detected frames (slow) far above camera-only frames (fast).
  const expected = detected + (window.count - detected) * 0.05;
  let done = 0;
  const factor = mapFactor(width);

  const decoder = spawn(
    options.ffmpeg,
    [
      "-hide_banner", "-loglevel", "error",
      ...(window.first > 0 ? ["-ss", (window.first / fps).toFixed(6)] : []),
      "-i", options.video,
      "-frames:v", String(window.count),
      "-an", "-vf", `fps=${fps},scale=in_color_matrix=${info.matrix}:in_range=tv`, "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  decoder.stdin.end();
  let decoderErr = "";
  decoder.stderr.on("data", (chunk: Buffer) => {
    decoderErr += chunk.toString();
  });
  const next = frameReader(decoder, width * height * 3);
  const out: Measured = { width, height, sourceFps: info.fps, maps: [], motion: [], jumps: [], people: [], balls: [], colours: [] };
  let previous: MapFrame | null = null;
  let overlay: OverlayCells | null = null;
  try {
    for (let f = 0; ; f += 1) {
      if (cancelled()) throw new Error("cancelled");
      const rgb = await next();
      if (rgb === null) break;
      const map = toMapFrame(rgb, width, height);
      const global = window.first + f;
      const inside = global >= window.detectFirst && global <= window.detectLast;
      const found = inside ? await detector.detect(rgb, width, height) : { people: [], balls: [] };
      out.people.push(found.people);
      out.balls.push(found.balls);
      out.colours.push(found.people.map((detection) => torsoColour(rgb, width, height, detection)));
      if (previous === null) {
        out.motion.push(null);
        out.jumps.push(0);
      } else {
        const masked = (out.people[f - 1] ?? []).map((d) => toMapBox(d.box, factor, 2));
        overlay ??= createOverlayCells(map.width, map.height);
        out.motion.push(measureMotion(cv, previous, map, masked, overlay).toNext);
        out.jumps.push(histogramDistance(previous.histogram, map.histogram));
      }
      // Only the line bits and histogram stay in memory for the camera solve; the grey picture was for motion.
      previous = map;
      out.maps.push({ ...map, gray: new Uint8Array(0) });
      done += inside ? 1 : 0.05;
      progress(Math.min(0.9, (done / expected) * 0.9), "measuring");
    }
  } finally {
    decoder.kill("SIGKILL");
  }
  if (out.maps.length === 0) throw new Error(`ffmpeg decoded no frames: ${decoderErr.trim().slice(-300) || "empty clip"}`);
  return out;
};

/**
 * `SCORELINE_TRACK_CACHE=<file>` (tuning only): the decode pass is read
 * from that file when it exists and written to it otherwise, so the camera,
 * tracker and ball stages can be re-run in seconds instead of minutes.
 */
const measureCached = async (options: TrackOptions, fps: number, progress: (value: number, stage: string) => void, window: Window): Promise<Measured> => {
  const cache = (process.env["SCORELINE_TRACK_CACHE"] ?? "").trim();
  if (cache === "") return measure(options, fps, progress, window);
  const stored = await readFile(cache).catch(() => null);
  if (stored !== null) {
    (options.log ?? (() => undefined))(`measurements read from ${cache}`);
    return deserialize(stored) as Measured;
  }
  const measured = await measure(options, fps, progress, window);
  await writeFile(cache, serialize(measured));
  return measured;
};

export const trackClip = async (options: TrackOptions): Promise<ClipTracking> => {
  const started = Date.now();
  const fps = options.fps ?? DEFAULT_ANALYSIS_FPS;
  const progress = options.onProgress ?? (() => undefined);
  const durationSeconds = await clipDuration(options.ffprobe, options.video);
  const window = decodeWindow(options, fps, durationSeconds);
  const measured = await measureCached(options, fps, progress, window);
  const { width, height, maps, people, balls, colours } = measured;
  const factor = mapFactor(width);
  const frames = maps.length;
  // A cut: the colour histogram jumps, or jumps less while no single camera motion explains the change.
  const cutScore = measured.jumps.map((jump, f) => (f > 0 && (jump > CUT_HISTOGRAM || (measured.motion[f] === null && jump > CUT_HISTOGRAM_NO_MOTION)) ? 1 : 0));
  const motion = measured.motion.map((m, f) => (cutScore[f] === 1 ? null : m));

  // ---- shots ----
  const cuts: number[] = [];
  const shots: { firstFrame: number; lastFrame: number }[] = [];
  let shotStart = 0;
  for (let f = 1; f < frames; f += 1) {
    if (cutScore[f] === 1) {
      shots.push({ firstFrame: shotStart, lastFrame: f - 1 });
      cuts.push(r2(f / fps));
      shotStart = f;
    }
  }
  shots.push({ firstFrame: shotStart, lastFrame: frames - 1 });
  const shotOf = new Array<number>(frames);
  shots.forEach((shot, index) => {
    for (let f = shot.firstFrame; f <= shot.lastFrame; f += 1) shotOf[f] = index;
  });

  // ---- camera ----
  progress(0.91, "camera");
  const masked: MapBox[][] = people.map((list) => list.map((d) => toMapBox(d.box, factor, 1)));
  const calibrations = options.edit === null ? [] : calibrationsOf(options.edit);
  const anchors: { frame: number; toImage: Mat3; at: number; located: boolean }[] = [];
  // Recorded with every shot, whether it could be placed or not: the planner compares them with the clip edit's (server/clip-plan.ts).
  const reached = new Set(options.range === undefined ? calibrations : reachingCalibrations(calibrations, window.detectFirst / fps, window.detectLast / fps));
  const considered: { at: number | null; fingerprint: string; frame: number | null }[] = [];
  for (const calibration of calibrations) {
    const mapping = pitchMapping(calibration);
    if (mapping === null) continue;
    // A calibration outside this run's decode window cannot anchor anything here.
    const outside = calibration.at !== undefined && (calibration.at * fps < window.first - 0.5 || calibration.at * fps > window.first + frames - 0.5);
    if (outside && !reached.has(calibration)) continue;
    const seen = { at: calibration.at ?? null, fingerprint: calibrationFingerprint(calibration), frame: null as number | null };
    considered.push(seen);
    if (outside) continue;
    const placed = placeCalibration(calibration, mapping.toImage, maps, masked, fps, window.first);
    if (anchors.some((anchor) => anchor.frame === placed.frame)) continue;
    anchors.push({ ...placed, toImage: mapping.toImage });
    seen.frame = placed.frame;
  }
  const camera = solveCamera({ frames: maps, motion, masked, shots, anchors });
  const toImage = camera.map((frame) => frame.toImage);
  const toPitch = toImage.map((m) => (m === null ? null : invert(m)));

  // ---- people ----
  progress(0.94, "tracks");
  const onPitch = (f: number, d: Detection): boolean => {
    const m = toPitch[f];
    if (m === null || m === undefined) return true;
    const at = project(m, footOf(d, width, height));
    return at !== null && at[0] > -OFF_PITCH && at[0] < 105 + OFF_PITCH && at[1] > -OFF_PITCH && at[1] < 68 + OFF_PITCH;
  };
  const kept = people.map((list, f) => list.filter((d) => onPitch(f, d)));
  const detectionColour = new Map<Detection, Rgb | null>();
  people.forEach((list, f) => list.forEach((d, i) => detectionColour.set(d, colours[f]![i] ?? null)));
  const detectionLab = new Map<Detection, Lab | null>();
  const labOf = (d: Detection): Lab | null => {
    if (!detectionLab.has(d)) {
      const rgb = detectionColour.get(d) ?? null;
      detectionLab.set(d, rgb === null ? null : toLab(rgb));
    }
    return detectionLab.get(d)!;
  };
  // People exist only where they were looked for: frames decoded just to carry the camera have no detections.
  const lookedFirst = window.detectFirst - window.first;
  const lookedLast = window.detectLast - window.first;
  const coloursOf = (track: RawTrack): (Rgb | null)[] =>
    track.samples.map((sample) => (sample.detection === null ? null : (detectionColour.get(sample.detection) ?? null)));
  const pitchOfSample = (sample: { frame: number; detection: Detection | null; box: [number, number, number, number] }): [number, number] | null => {
    const m = toPitch[sample.frame];
    if (m === null || m === undefined) return null;
    const foot = sample.detection !== null ? footOf(sample.detection, width, height) : ([(sample.box[0] + sample.box[2]) / 2 / width, sample.box[3] / height] as Vec2);
    return project(m, foot);
  };
  const log = options.log ?? (() => undefined);
  /** Tracks every shot, then joins a team's track that ends to one starting close by soon after (re-identification). */
  const trackPeople = (quiet: boolean): RawTrack[] => {
    let ids = 0;
    const tracked = shots.flatMap((shot, index) => {
      const first = Math.max(shot.firstFrame, lookedFirst);
      const last = Math.min(shot.lastFrame, lookedLast);
      return last < first ? [] : trackShot(index, first, last, kept, motion, width, height, fps, labOf, () => (ids += 1));
    });
    const firstVote = assignTeams(tracked.map((track) => ({ colours: coloursOf(track), positions: track.samples.map(pitchOfSample).filter((p): p is [number, number] => p !== null) })));
    // Median CIELAB torso colour of a track, for the join's colour gate.
    const trackColour = (track: RawTrack): Lab | null => {
      const labs: Lab[] = [];
      for (const sample of track.samples) {
        if (sample.detection === null) continue;
        const lab = labOf(sample.detection);
        if (lab !== null) labs.push(lab);
      }
      if (labs.length < 3) return null;
      const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
      return [median(labs.map((lab) => lab[0])), median(labs.map((lab) => lab[1])), median(labs.map((lab) => lab[2]))];
    };
    const joined = joinTracks({ tracks: tracked, roles: firstVote.roles.map((role) => role.role), pitchOf: pitchOfSample, toImage: (f) => toImage[f] ?? null, width, height, fps, colourOf: trackColour });
    if (!quiet) for (const join of joined.joins) log(`joined track ${join.joined} into ${join.kept} (gap ${join.gap} frames, ${join.metres} m off)`);
    return joined.tracks;
  };
  let raw = trackPeople(true);
  // A second, closer look where someone was hidden: the frames of every predicted sample inside the
  // picture are decoded again and the pose model runs on an enlarged square around the prediction.
  // A person it finds there that the whole-frame pass missed joins that frame's detections, and the
  // people are tracked again with them.
  const hidden = hiddenSpots(raw, width, height);
  if (hidden.size > 0) {
    progress(0.95, "second look");
    const found = await lookAgain(options, fps, window, hidden, kept, (f, d) => onPitch(f, d), options.isCancelled ?? (() => false));
    for (const [f, list] of found) {
      for (const { detection, colour } of list) {
        kept[f]!.push(detection);
        detectionColour.set(detection, colour);
      }
    }
    log(`second look: ${hidden.size} frames, ${[...hidden.values()].reduce((n, l) => n + l.length, 0)} hidden spots, ${[...found.values()].reduce((n, l) => n + l.length, 0)} people found`);
  }
  raw = trackPeople(false);

  const tracks: Track[] = raw.map((track) => {
    const samples: TrackSample[] = track.samples.map((sample) => {
      const d = sample.detection;
      const foot = d !== null ? footOf(d, width, height) : ([(sample.box[0] + sample.box[2]) / 2 / width, sample.box[3] / height] as Vec2);
      const m = toPitch[sample.frame];
      const pitchRaw = m === null || m === undefined ? null : project(m, foot);
      const out: TrackSample = {
        f: sample.frame,
        box: [r4(sample.box[0] / width), r4(sample.box[1] / height), r4(sample.box[2] / width), r4(sample.box[3] / height)],
        score: d === null ? 0 : r2(d.score),
        keypoints: d === null ? [] : d.keypoints.map(([x, y, s]) => [r4(x / width), r4(y / height), r2(s)] as [number, number, number]),
        foot: [r4(foot[0]), r4(foot[1])],
        pitch: null,
        pitchRaw: pitchRaw === null ? null : [r2(pitchRaw[0]), r2(pitchRaw[1])],
      };
      if (d === null) out.predicted = true;
      return out;
    });
    smoothPositions(samples);
    return { id: track.id, role: "unknown", roleConfidence: 0, colour: "#808080", shot: track.shot, firstFrame: samples[0]!.f, lastFrame: samples.at(-1)!.f, samples };
  });
  const teamResult = assignTeams(
    raw.map((track, index) => ({
      colours: coloursOf(track),
      positions: tracks[index]!.samples.map((sample) => sample.pitch).filter((p): p is Vec2 => p !== null),
    })),
  );
  tracks.forEach((track, index) => {
    const role = teamResult.roles[index]!;
    track.role = role.role;
    track.roleConfidence = role.confidence;
    track.colour = role.colour;
  });

  // ---- ball ----
  progress(0.97, "ball");
  // No on-pitch filter for ball candidates: a lofted ball's ground projection leaves the pitch
  // (measured: 79 of 194 hand-checked frames of the c0ca lob were beyond the touchline, which
  // the old -5..110 / -5..73 filter dropped). The beam linker above rejects stray detections by
  // trajectory; every candidate here is raw full-frame detector output.
  const ballSamples: BallSample[] = shots.flatMap((shot) =>
    trackBall(balls, shot.firstFrame, shot.lastFrame, motion, width, height, toImage, toPitch).map((point) => {
      const m = toPitch[point.frame];
      const pitch = m === null || m === undefined ? null : project(m, point.image);
      return {
        f: point.frame,
        image: [r4(point.image[0]), r4(point.image[1])] as Vec2,
        pitch: pitch === null ? null : ([r2(pitch[0]), r2(pitch[1])] as Vec2),
        score: r2(point.score),
        source: point.source,
      };
    }),
  );
  const detectedBall = ballSamples.filter((sample) => sample.source === "detected").length;

  const seconds = (Date.now() - started) / 1000;
  progress(1, "done");
  const local: ClipTracking = {
    version: TRACKING_VERSION,
    clipId: options.clipId,
    createdAt: new Date().toISOString(),
    source: { width, height, fps: measured.sourceFps, durationSeconds: r2(durationSeconds) },
    analysis: {
      fps,
      frames,
      seconds: Math.round(seconds * 10) / 10,
      framesPerSecond: r2(frames / seconds),
      models: { pose: POSE_MODEL.name, ball: BALL_MODEL.name },
      calibrations: anchors.map((anchor) => ({ at: anchor.at, frame: anchor.frame, located: anchor.located })),
    },
    cuts,
    shots: shots.map((shot, index) => ({
      index,
      from: r2(shot.firstFrame / fps),
      to: r2(shot.lastFrame / fps),
      firstFrame: shot.firstFrame,
      lastFrame: shot.lastFrame,
      anchors: anchors.filter((anchor) => anchor.frame >= shot.firstFrame && anchor.frame <= shot.lastFrame).map((anchor) => anchor.at),
      calibrations: considered.map(({ at, fingerprint, frame }) => ({ at, fingerprint, anchors: frame !== null && frame >= shot.firstFrame && frame <= shot.lastFrame })),
    })),
    frames: camera.map((frame, i) => ({
      i,
      t: r2(i / fps),
      shot: shotOf[i]!,
      toImage: frame.toImage === null ? null : roundMat(frame.toImage),
      toPitch: toPitch[i] === null || toPitch[i] === undefined ? null : roundMat(toPitch[i]!),
      camera: frame.camera,
    })),
    teams: teamResult.teams,
    tracks,
    ball: {
      samples: ballSamples,
      note:
        detectedBall === 0
          ? "No ball was found: the detector saw no consistent sports-ball candidates."
          : `Ball found in ${detectedBall} of ${frames} frames (${Math.round((detectedBall / frames) * 100)}%), ${ballSamples.length - detectedBall} more interpolated across gaps up to 12 frames. Pitch positions assume the ball is on the ground.`,
    },
  };
  return toClipFrames(local, window, fps, options.range);
};

/**
 * A run's document in the whole clip's frame numbers: every index and time
 * shifted by the decode window's start. A range run keeps only its stretch
 * (the frames decoded beyond it carried the camera in, nothing more) and
 * lists it in `ranges`.
 */
const toClipFrames = (doc: ClipTracking, window: Window, fps: number, range: TrackOptions["range"]): ClipTracking => {
  const shift = window.first;
  if (shift === 0 && range === undefined) return doc;
  const lo = window.detectFirst - shift;
  const hi = window.detectLast - shift;
  const keep = (f: number) => f >= lo && f <= hi;
  const at = (f: number) => r2((f + shift) / fps);
  const shotMap = new Map<number, number>();
  const shots: ClipTracking["shots"] = [];
  for (const shot of doc.shots) {
    const firstFrame = Math.max(shot.firstFrame, lo);
    const lastFrame = Math.min(shot.lastFrame, hi);
    if (lastFrame < firstFrame) continue;
    shotMap.set(shot.index, shots.length);
    shots.push({ ...shot, index: shots.length, from: at(firstFrame), to: at(lastFrame), firstFrame: firstFrame + shift, lastFrame: lastFrame + shift });
  }
  const frames = doc.frames.filter((frame) => keep(frame.i)).map((frame) => ({ ...frame, i: frame.i + shift, t: at(frame.i), shot: shotMap.get(frame.shot) ?? 0 }));
  const tracks = doc.tracks
    .map((track) => ({ ...track, samples: track.samples.filter((sample) => keep(sample.f)).map((sample) => ({ ...sample, f: sample.f + shift })) }))
    .filter((track) => track.samples.length > 0)
    .map((track) => ({ ...track, shot: shotMap.get(track.shot) ?? 0, firstFrame: track.samples[0]!.f, lastFrame: track.samples.at(-1)!.f }));
  const ballSamples = doc.ball.samples.filter((sample) => keep(sample.f)).map((sample) => ({ ...sample, f: sample.f + shift }));
  const detected = ballSamples.filter((sample) => sample.source === "detected").length;
  return {
    ...doc,
    analysis: {
      ...doc.analysis,
      frames: frames.length,
      calibrations: doc.analysis.calibrations.map((calibration) => ({ ...calibration, frame: calibration.frame + shift })),
    },
    ranges: range === undefined ? undefined : [{ from: at(lo), to: at(hi) }],
    cuts: doc.cuts.map((cut) => r2(cut + shift / fps)).filter((cut) => cut * fps >= window.detectFirst - 0.5 && cut * fps <= window.detectLast + 0.5),
    shots,
    frames,
    tracks,
    ball: {
      samples: ballSamples,
      note:
        detected === 0
          ? "No ball was found: the detector saw no consistent sports-ball candidates."
          : `Ball found in ${detected} of ${frames.length} frames (${Math.round((detected / Math.max(1, frames.length)) * 100)}%), ${ballSamples.length - detected} more interpolated across gaps up to 12 frames. Pitch positions assume the ball is on the ground.`,
    },
  };
};

/** The square a second look runs on around a hidden person's predicted box: about two and a half bodies tall. */
const lookSquare = (box: readonly number[]): { x: number; y: number; size: number } => {
  const size = Math.round(Math.min(400, Math.max(192, (box[3]! - box[1]!) * 2.5)));
  return { x: Math.round((box[0]! + box[2]!) / 2 - size / 2), y: Math.round((box[1]! + box[3]!) / 2 - size / 2), size };
};

/** Predicted samples inside the picture, by frame: where someone should have been seen and was not. */
const hiddenSpots = (tracks: RawTrack[], width: number, height: number): Map<number, [number, number, number, number][]> => {
  const out = new Map<number, [number, number, number, number][]>();
  for (const track of tracks) {
    for (const sample of track.samples) {
      if (sample.detection !== null) continue;
      const b = sample.box;
      if (b[2] < 0 || b[0] > width || b[3] < 0 || b[1] > height) continue;
      const list = out.get(sample.frame) ?? [];
      list.push(b);
      out.set(sample.frame, list);
    }
  }
  return out;
};

/** A box this much over the prediction counts as the hidden person; one this much inside a detection already found is that one. */
const LOOK_ON_SPOT = 0.2;
const LOOK_SAME_IOU = 0.5;
const LOOK_SAME_INSIDE = 0.9;

/**
 * The second look (ticket scl-7rb.20): decodes the frames holding hidden spots again and runs the
 * pose model on an enlarged square around each. Keeps a person found there who sits on the spot
 * and is not one the whole-frame pass already had (measured on the Arsenal clips: it recovered
 * linesmen, a goalkeeper lying on the grass and players half behind others, and found nobody where
 * nobody was; ~40 ms per spot on an M4).
 */
const lookAgain = async (
  options: TrackOptions,
  fps: number,
  window: Window,
  hidden: Map<number, [number, number, number, number][]>,
  existing: Detection[][],
  onPitch: (f: number, d: Detection) => boolean,
  cancelled: () => boolean,
): Promise<Map<number, { detection: Detection; colour: Rgb | null }[]>> => {
  const frames = [...hidden.keys()].sort((a, b) => a - b);
  const first = frames[0]!;
  const last = frames.at(-1)!;
  const info = await probeVideo(options.ffprobe, options.video);
  const { width, height } = info;
  const detector = await createDetector(await ensureModel(options.modelsDir, POSE_MODEL), await ensureModel(options.modelsDir, BALL_MODEL));
  const decoder = spawn(
    options.ffmpeg,
    [
      "-hide_banner", "-loglevel", "error",
      "-ss", ((window.first + first) / fps).toFixed(6),
      "-i", options.video,
      "-frames:v", String(last - first + 1),
      "-an", "-vf", `fps=${fps},scale=in_color_matrix=${info.matrix}:in_range=tv`, "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  decoder.stdin.end();
  const next = frameReader(decoder, width * height * 3);
  const out = new Map<number, { detection: Detection; colour: Rgb | null }[]>();
  const grown = (b: readonly number[]): number[] => {
    const w = (b[2]! - b[0]!) * 0.3;
    const h = (b[3]! - b[1]!) * 0.3;
    return [b[0]! - w, b[1]! - h, b[2]! + w, b[3]! + h];
  };
  try {
    for (let f = first; f <= last; f += 1) {
      if (cancelled()) throw new Error("cancelled");
      const rgb = await next();
      if (rgb === null) break;
      const spots = hidden.get(f);
      if (spots === undefined) continue;
      const added: { detection: Detection; colour: Rgb | null }[] = [];
      for (const spot of spots) {
        for (const detection of await detector.detectIn(rgb, width, height, lookSquare(spot))) {
          if (iou(grown(spot), grown(detection.box)) < LOOK_ON_SPOT) continue;
          const known = [...(existing[f] ?? []), ...added.map((entry) => entry.detection)];
          if (known.some((other) => iou(other.box, detection.box) >= LOOK_SAME_IOU || containment(other.box, detection.box) > LOOK_SAME_INSIDE)) continue;
          if (!onPitch(f, detection)) continue;
          added.push({ detection, colour: torsoColour(rgb, width, height, detection) });
        }
      }
      if (added.length > 0) out.set(f, added);
    }
  } finally {
    decoder.kill("SIGKILL");
    await detector.release();
  }
  return out;
};

/** A pixel box on the map grid, grown by `pad` map pixels. */
const toMapBox = (box: readonly number[], factor: number, pad: number): MapBox => [
  box[0]! / factor - pad,
  box[1]! / factor - pad,
  box[2]! / factor + pad,
  box[3]! / factor + pad,
];

/** The point a person stands on (normalised): the ankles' midpoint when both are seen, else the box's bottom centre. */
const footOf = (d: Detection, width: number, height: number): Vec2 => {
  const left = d.keypoints[15];
  const right = d.keypoints[16];
  if (left !== undefined && right !== undefined && left[2] >= 0.4 && right[2] >= 0.4) {
    // The ankle sits a little above the sole: drop by a tenth of the box height's share, no lower than the box.
    const y = Math.min(d.box[3], (left[1] + right[1]) / 2 + (d.box[3] - d.box[1]) * 0.03);
    return [(left[0] + right[0]) / 2 / width, y / height];
  }
  return [(d.box[0] + d.box[2]) / 2 / width, d.box[3] / height];
};

/**
 * Smooths a track's pitch positions in place: a 5-frame median (kills
 * single-frame foot glitches), then a 7-frame centred mean, within each run
 * of consecutive calibrated frames.
 */
const smoothPositions = (samples: TrackSample[]): void => {
  let start = 0;
  while (start < samples.length) {
    if (samples[start]!.pitchRaw === null) {
      start += 1;
      continue;
    }
    let end = start;
    while (end + 1 < samples.length && samples[end + 1]!.pitchRaw !== null && samples[end + 1]!.f === samples[end]!.f + 1) end += 1;
    const run = samples.slice(start, end + 1).map((sample) => sample.pitchRaw!);
    const med = run.map((_, i) => {
      const window = run.slice(Math.max(0, i - 2), i + 3);
      return [mid(window.map((p) => p[0])), mid(window.map((p) => p[1]))] as Vec2;
    });
    med.forEach((_, i) => {
      const window = med.slice(Math.max(0, i - 3), i + 4);
      samples[start + i]!.pitch = [r2(window.reduce((s, p) => s + p[0], 0) / window.length), r2(window.reduce((s, p) => s + p[1], 0) / window.length)];
    });
    start = end + 1;
  }
};

const mid = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

/**
 * The analysis frame a calibration belongs to: its `at` when it has one;
 * otherwise the frame where it snaps best onto the painted lines (every
 * third frame is tried, then the neighbours of the best). The first frame
 * when it fits nowhere.
 */
const placeCalibration = (
  calibration: PitchCalibration,
  toImage: Mat3,
  maps: MapFrame[],
  masked: MapBox[][],
  fps: number,
  first: number,
): { frame: number; at: number; located: boolean } => {
  if (calibration.at !== undefined) {
    const frame = Math.min(maps.length - 1, Math.max(0, Math.round(calibration.at * fps) - first));
    return { frame, at: calibration.at, located: false };
  }
  const scoreAt = (f: number): number => snapToLines(toImage, maps[f]!, masked[f] ?? [], ANCHOR_SNAP)?.score ?? -1;
  let best = 0;
  let bestScore = -1;
  for (let f = 0; f < maps.length; f += 3) {
    const score = scoreAt(f);
    if (score > bestScore) {
      bestScore = score;
      best = f;
    }
  }
  for (const f of [best - 2, best - 1, best + 1, best + 2]) {
    if (f < 0 || f >= maps.length) continue;
    const score = scoreAt(f);
    if (score > bestScore) {
      bestScore = score;
      best = f;
    }
  }
  return { frame: best, at: r2((best + first) / fps), located: true };
};

export const clipDuration = async (ffprobe: string, file: string): Promise<number> => {
  const result = await runProcess(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], 15_000);
  const value = Number.parseFloat(result.stdout.toString());
  return Number.isFinite(value) && value > 0 ? value : 0;
};
