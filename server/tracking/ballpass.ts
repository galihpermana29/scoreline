/**
 * The ball pass (ticket scl-7rb.21, docs/clip-ballpass-format.md): the
 * ball detector alone, run over the WHOLE clip, for the edited video's crop
 * frame to follow the ball. No pose model runs, so it costs a fraction of a
 * Track. One ffmpeg decode at the analysis rate feeds, frame by frame, the
 * camera motion and cut measure (the same as Track's, so a candidate is
 * linked across a pan) and the ball detector; the candidates are then linked
 * per shot into one path by Track's own ball linker (server/tracking/ball.ts).
 */

import { spawn } from "node:child_process";
import { BALL_PASS_VERSION, type BallPass } from "../../shared/clip-format.js";
import type { Mat3, Vec2 } from "../../shared/clip-pitch.js";
import { frameReader, probeVideo } from "../clip-render.js";
import { trackBall } from "./ball.js";
import { createOverlayCells, histogramDistance, loadOpenCv, measureMotion, toMapFrame, type MapFrame, type OverlayCells } from "./camera.js";
import { createDetector, type BallCandidate } from "./detect.js";
import { BALL_MODEL, ensureModel } from "./models.js";
import { clipDuration, DEFAULT_ANALYSIS_FPS } from "./pipeline.js";

/** Track's cut rule: the colour histogram jumps, or jumps less while no single camera motion explains the change. */
const CUT_HISTOGRAM = 0.3;
const CUT_HISTOGRAM_NO_MOTION = 0.05;

export type BallPassOptions = {
  ffmpeg: string;
  ffprobe: string;
  modelsDir: string;
  clipId: string;
  video: string;
  fps?: number;
  onProgress?: (progress: number, stage: string) => void;
  isCancelled?: () => boolean;
  log?: (line: string) => void;
};

const r4 = (value: number): number => Math.round(value * 10000) / 10000;
const r2 = (value: number): number => Math.round(value * 100) / 100;

export const measureBallPass = async (options: BallPassOptions): Promise<BallPass> => {
  const started = Date.now();
  const fps = options.fps ?? DEFAULT_ANALYSIS_FPS;
  const progress = options.onProgress ?? (() => undefined);
  const cancelled = options.isCancelled ?? (() => false);
  const log = options.log ?? (() => undefined);
  const durationSeconds = await clipDuration(options.ffprobe, options.video);
  const info = await probeVideo(options.ffprobe, options.video);
  const { width, height } = info;
  const expected = Math.max(1, Math.floor(durationSeconds * fps));
  const cv = await loadOpenCv();
  const detector = await createDetector(null, await ensureModel(options.modelsDir, BALL_MODEL, log));
  const balls: BallCandidate[][] = [];
  const motion: (Mat3 | null)[] = [];
  const jumps: number[] = [];
  try {
    const decoder = spawn(
      options.ffmpeg,
      ["-hide_banner", "-loglevel", "error", "-i", options.video, "-an", "-vf", `fps=${fps},scale=in_color_matrix=${info.matrix}:in_range=tv`, "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    decoder.stdin.end();
    let decoderErr = "";
    decoder.stderr.on("data", (chunk: Buffer) => {
      decoderErr += chunk.toString();
    });
    const next = frameReader(decoder, width * height * 3);
    let previous: MapFrame | null = null;
    let overlay: OverlayCells | null = null;
    try {
      for (let f = 0; ; f += 1) {
        if (cancelled()) throw new Error("cancelled");
        const rgb = await next();
        if (rgb === null) break;
        const map = toMapFrame(rgb, width, height);
        balls.push(await detector.detectBalls(rgb, width, height));
        if (previous === null) {
          motion.push(null);
          jumps.push(0);
        } else {
          overlay ??= createOverlayCells(map.width, map.height);
          motion.push(measureMotion(cv, previous, map, [], overlay).toNext);
          jumps.push(histogramDistance(previous.histogram, map.histogram));
        }
        previous = map;
        progress(Math.min(0.97, ((f + 1) / expected) * 0.97), "finding the ball");
      }
    } finally {
      decoder.kill("SIGKILL");
    }
    if (balls.length === 0) throw new Error(`ffmpeg decoded no frames: ${decoderErr.trim().slice(-300) || "empty clip"}`);
  } finally {
    await detector.release();
  }

  // Shots: Track's cut rule. The ball is linked within each shot only.
  const frames = balls.length;
  const cutAt = jumps.map((jump, f) => f > 0 && (jump > CUT_HISTOGRAM || (motion[f] === null && jump > CUT_HISTOGRAM_NO_MOTION)));
  const shots: { first: number; last: number }[] = [];
  const cuts: number[] = [];
  let first = 0;
  for (let f = 1; f < frames; f += 1) {
    if (!cutAt[f]) continue;
    shots.push({ first, last: f - 1 });
    cuts.push(r2(f / fps));
    first = f;
  }
  shots.push({ first, last: frames - 1 });
  const linked = motion.map((m, f) => (cutAt[f] ? null : m));
  const none: (Mat3 | null)[] = new Array(frames).fill(null);
  progress(0.98, "linking the ball");
  const samples = shots.flatMap((shot) =>
    trackBall(balls, shot.first, shot.last, linked, width, height, none, none).map((point) => ({
      f: point.frame,
      image: [r4(point.image[0]), r4(point.image[1])] as Vec2,
      score: r2(point.score),
      source: point.source,
    })),
  );
  const seconds = (Date.now() - started) / 1000;
  const detected = samples.filter((sample) => sample.source === "detected").length;
  log(`ball pass: ${frames} frames in ${seconds.toFixed(1)} s, ball detected in ${detected} (${Math.round((detected / frames) * 100)}%), ${shots.length} shots`);
  progress(1, "done");
  return {
    version: BALL_PASS_VERSION,
    clipId: options.clipId,
    createdAt: new Date().toISOString(),
    source: { width, height, fps: info.fps, durationSeconds: r2(durationSeconds) },
    analysis: { fps, frames, seconds: Math.round(seconds * 10) / 10, framesPerSecond: r2(frames / Math.max(seconds, 1e-3)), model: BALL_MODEL.name },
    cuts,
    samples,
  };
};
