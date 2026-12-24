/**
 * People and ball detection on one frame (docs/clip-tracking-format.md
 * "How it is measured"): RTMO pose and a COCO detector's "sports ball"
 * class, both run on 640x640 tiles of the frame because both models see a
 * 640-pixel square and broadcast players are small.
 *
 * - Native tiles cover the whole frame at its own resolution with wide
 *   overlaps (a player is always whole in at least one tile).
 * - A far band (the top part of the picture, where the far touchline and
 *   its players sit, about 30 px tall at 720p) is covered again with
 *   upscaled tiles, so the pose model sees far players at a size it finds.
 * - A detection touching a tile edge inside the frame is dropped (it is cut
 *   off; the overlapping tile sees it whole), then boxes from all tiles are
 *   merged by non-maximum suppression, including containment (a partial
 *   body inside a whole one).
 *
 * Coordinates out of here are source pixels of the frame.
 */

import { readFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import ort from "onnxruntime-node";

export type Detection = {
  box: [number, number, number, number];
  score: number;
  /** 17 x [x, y, confidence] in frame pixels. */
  keypoints: [number, number, number][];
};

export type BallCandidate = { x: number; y: number; size: number; score: number };

type Tile = { x: number; y: number; size: number };

const INPUT = 640;
const POSE_MIN_SCORE = 0.3;
const BALL_MIN_SCORE = 0.08;
const BALL_CLASS = 32;
const EDGE_PX = 3;
/** The far band, as fractions of the frame height, and how much its tiles are enlarged. */
const FAR_BAND: [number, number] = [0.08, 0.62];
const FAR_SCALE = 1.8;
/**
 * Ball tiles: 480 px source squares enlarged to the 640 model input (1.33x).
 * The ball is 4-10 px in broadcast frames and COCO's sports-ball detector
 * finds it noticeably more often when it is a little larger (measured on the
 * two hand-checked clips, ticket tracking-upgrade phase 1); 640 px tiles
 * stay for people only.
 */
const BALL_TILE = 480;

/** Start positions of `size`-long windows covering `total` with at least `minOverlap` between neighbours. */
const spread = (total: number, size: number, minOverlap: number): number[] => {
  if (size >= total) return [0];
  const count = Math.max(2, Math.ceil((total - minOverlap) / (size - minOverlap)));
  return Array.from({ length: count }, (_, index) => Math.round(((total - size) * index) / (count - 1)));
};

export const tileLayout = (width: number, height: number): { native: Tile[]; far: Tile[]; ball: Tile[] } => {
  const nativeSize = Math.min(INPUT, width, height);
  const native: Tile[] = [];
  for (const y of spread(height, nativeSize, nativeSize / 3)) for (const x of spread(width, nativeSize, nativeSize / 3)) native.push({ x, y, size: nativeSize });
  const far: Tile[] = [];
  const size = Math.round(INPUT / FAR_SCALE);
  const top = Math.round(height * FAR_BAND[0]);
  const bottom = Math.round(height * FAR_BAND[1]);
  if (size < height && size < width) {
    for (const y of spread(bottom - top, size, size / 6)) for (const x of spread(width, size, size / 6)) far.push({ x, y: top + y, size });
  }
  const ball: Tile[] = [];
  const ballSize = Math.min(BALL_TILE, width, height);
  for (const y of spread(height, ballSize, ballSize / 3)) for (const x of spread(width, ballSize, ballSize / 3)) ball.push({ x, y, size: ballSize });
  return { native, far, ball };
};

/** Fills `out` (planar RGB, 640x640) from a square of the RGB24 frame, bilinear when it is scaled. */
const fillTile = (rgb: Buffer, width: number, height: number, tile: Tile, scale: number, out: Float32Array): void => {
  const plane = INPUT * INPUT;
  const step = tile.size / INPUT;
  if (step === 1) {
    for (let y = 0; y < INPUT; y += 1) {
      const sy = Math.min(height - 1, tile.y + y);
      for (let x = 0; x < INPUT; x += 1) {
        const i = (sy * width + Math.min(width - 1, tile.x + x)) * 3;
        const o = y * INPUT + x;
        out[o] = rgb[i]! * scale;
        out[plane + o] = rgb[i + 1]! * scale;
        out[2 * plane + o] = rgb[i + 2]! * scale;
      }
    }
    return;
  }
  for (let y = 0; y < INPUT; y += 1) {
    const fy = Math.min(height - 1.001, Math.max(0, tile.y + (y + 0.5) * step - 0.5));
    const y0 = Math.floor(fy);
    const ay = fy - y0;
    for (let x = 0; x < INPUT; x += 1) {
      const fx = Math.min(width - 1.001, Math.max(0, tile.x + (x + 0.5) * step - 0.5));
      const x0 = Math.floor(fx);
      const ax = fx - x0;
      const i00 = (y0 * width + x0) * 3;
      const i01 = i00 + 3;
      const i10 = i00 + width * 3;
      const i11 = i10 + 3;
      const o = y * INPUT + x;
      for (let c = 0; c < 3; c += 1) {
        const top = rgb[i00 + c]! * (1 - ax) + rgb[i01 + c]! * ax;
        const bottom = rgb[i10 + c]! * (1 - ax) + rgb[i11 + c]! * ax;
        out[c * plane + o] = (top * (1 - ay) + bottom * ay) * scale;
      }
    }
  }
};

export const iou = (a: readonly number[], b: readonly number[]): number => {
  const x1 = Math.max(a[0]!, b[0]!);
  const y1 = Math.max(a[1]!, b[1]!);
  const x2 = Math.min(a[2]!, b[2]!);
  const y2 = Math.min(a[3]!, b[3]!);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = (a[2]! - a[0]!) * (a[3]! - a[1]!) + (b[2]! - b[0]!) * (b[3]! - b[1]!) - inter;
  return union > 0 ? inter / union : 0;
};

/** Intersection over the smaller box's area: 1 when one box sits inside the other. */
export const containment = (a: readonly number[], b: readonly number[]): number => {
  const x1 = Math.max(a[0]!, b[0]!);
  const y1 = Math.max(a[1]!, b[1]!);
  const x2 = Math.min(a[2]!, b[2]!);
  const y2 = Math.min(a[3]!, b[3]!);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const smaller = Math.min((a[2]! - a[0]!) * (a[3]! - a[1]!), (b[2]! - b[0]!) * (b[3]! - b[1]!));
  return smaller > 0 ? inter / smaller : 0;
};

/** True when the box touches an edge of the tile that is not also an edge of the frame. */
const cutByTile = (box: readonly number[], tile: Tile, width: number, height: number): boolean =>
  (tile.x > 0 && box[0]! <= tile.x + EDGE_PX) ||
  (tile.y > 0 && box[1]! <= tile.y + EDGE_PX) ||
  (tile.x + tile.size < width && box[2]! >= tile.x + tile.size - EDGE_PX) ||
  (tile.y + tile.size < height && box[3]! >= tile.y + tile.size - EDGE_PX);

/** Non-maximum suppression of people, best score first: a box overlapping (IoU > 0.45) or mostly inside (> 0.75) a kept one goes. */
const suppress = (raw: Detection[]): Detection[] => {
  const people: Detection[] = [];
  for (const candidate of [...raw].sort((a, b) => b.score - a.score)) {
    if (people.some((kept) => iou(kept.box, candidate.box) > 0.45 || containment(kept.box, candidate.box) > 0.75)) continue;
    people.push(candidate);
  }
  return people;
};

export type Detector = {
  detect: (rgb: Buffer, width: number, height: number) => Promise<{ people: Detection[]; balls: BallCandidate[] }>;
  /** The ball candidates alone (the crop frame's ball pass, ticket scl-7rb.21): no pose model runs. */
  detectBalls: (rgb: Buffer, width: number, height: number) => Promise<BallCandidate[]>;
  /**
   * People inside one square of the frame (`x`, `y`, `size` in frame pixels), enlarged to the pose
   * model's 640 input: a close second look where the whole-frame pass lost someone (ticket scl-7rb.20).
   * Boxes cut by the square's edge are dropped, the rest merged like `detect`'s.
   */
  detectIn: (rgb: Buffer, width: number, height: number, square: { x: number; y: number; size: number }) => Promise<Detection[]>;
  tilesPerFrame: (width: number, height: number) => number;
  /** Frees both sessions and the CoreML models they compiled into the temp folder. */
  release: () => Promise<void>;
};

/**
 * CoreML writes every session's model into the temp folder as
 * `onnxruntime-*.mlmodelc` folders or `onnxruntime-*.model.mlmodel` files
 * (up to ~49 MB each) and never removes them.
 */
const compiledModels = async (): Promise<Set<string>> => {
  const names = await readdir(tmpdir()).catch(() => [] as string[]);
  return new Set(names.filter((name) => name.startsWith("onnxruntime-") && (name.endsWith(".mlmodelc") || name.endsWith(".mlmodel"))));
};

/** Physical cores from Linux's /proc/cpuinfo (distinct physical id + core id pairs); null elsewhere. */
const physicalCores = (): number | null => {
  try {
    const cores = new Set<string>();
    let socket = "0";
    for (const line of readFileSync("/proc/cpuinfo", "utf8").split("\n")) {
      const [key, value] = line.split(":").map((part) => part.trim());
      if (key === "physical id") socket = value ?? "0";
      else if (key === "core id") cores.add(`${socket}:${value ?? ""}`);
    }
    return cores.size > 0 ? cores.size : null;
  } catch {
    return null;
  }
};

/**
 * How many threads one inference may use (ticket scl-eyt.1):
 * `SCORELINE_ONNX_THREADS`, else one per physical core and never every
 * hardware thread, so a Track always leaves one free for the web server and
 * live streams. Physical, not hardware threads: on the home server (2 cores,
 * 4 threads) a third thread shares a core with another and made Track ~16%
 * slower (1606 s against 1378 s with 2, the same output).
 */
export const onnxThreadsFrom = (env: Record<string, string | undefined>): number => {
  const set = Number.parseInt((env["SCORELINE_ONNX_THREADS"] ?? "").trim(), 10);
  if (Number.isFinite(set) && set > 0) return set;
  const threads = availableParallelism();
  return Math.max(1, Math.min(physicalCores() ?? threads, threads - 1));
};

/** `posePath` null: a ball-only detector (`detect` then finds no people). */
export const createDetector = async (posePath: string | null, ballPath: string): Promise<Detector> => {
  // CoreML is 2-3x faster on Apple silicon; elsewhere (the home server's Linux) the CPU provider runs.
  const providers = process.platform === "darwin" ? ["coreml", "cpu"] : ["cpu"];
  const before = await compiledModels();
  const options: ort.InferenceSession.SessionOptions = {
    executionProviders: providers,
    logSeverityLevel: 3,
    intraOpNumThreads: onnxThreadsFrom(process.env),
    // The sessions run their graphs sequentially (the default), so one inter-op thread is all they use.
    interOpNumThreads: 1,
  };
  const pose = posePath === null ? null : await ort.InferenceSession.create(posePath, options);
  const ball = await ort.InferenceSession.create(ballPath, options);
  const poseInput = pose?.inputNames[0] ?? "";
  const ballInput = ball.inputNames[0]!;
  const buffer = new Float32Array(3 * INPUT * INPUT);

  const runPose = async (rgb: Buffer, width: number, height: number, tile: Tile, into: Detection[]): Promise<void> => {
    if (pose === null) return;
    fillTile(rgb, width, height, tile, 1, buffer);
    const result = await pose.run({ [poseInput]: new ort.Tensor("float32", buffer, [1, 3, INPUT, INPUT]) });
    const dets = result["dets"];
    const kps = result["keypoints"];
    if (dets === undefined || kps === undefined) throw new Error("The pose model answered without dets/keypoints.");
    const d = dets.data as Float32Array;
    const k = kps.data as Float32Array;
    const count = dets.dims[1] ?? 0;
    const joints = kps.dims[2] ?? 17;
    const depth = kps.dims[3] ?? 3;
    const s = tile.size / INPUT;
    for (let index = 0; index < count; index += 1) {
      const score = d[index * 5 + 4]!;
      if (!(score >= POSE_MIN_SCORE)) continue;
      const box: [number, number, number, number] = [
        tile.x + d[index * 5]! * s,
        tile.y + d[index * 5 + 1]! * s,
        tile.x + d[index * 5 + 2]! * s,
        tile.y + d[index * 5 + 3]! * s,
      ];
      if (!(box[2] > box[0] && box[3] > box[1]) || cutByTile(box, tile, width, height)) continue;
      const keypoints: [number, number, number][] = [];
      for (let j = 0; j < joints; j += 1) {
        const o = (index * joints + j) * depth;
        keypoints.push([tile.x + k[o]! * s, tile.y + k[o + 1]! * s, depth > 2 ? Math.min(1, Math.max(0, k[o + 2]!)) : 1]);
      }
      into.push({ box, score, keypoints });
    }
  };

  const runBall = async (rgb: Buffer, width: number, height: number, tile: Tile, into: BallCandidate[]): Promise<void> => {
    fillTile(rgb, width, height, tile, 1 / 255, buffer);
    const result = await ball.run({ [ballInput]: new ort.Tensor("float32", buffer, [1, 3, INPUT, INPUT]) });
    const output = result[ball.outputNames[0]!];
    if (output === undefined) return;
    const d = output.data as Float32Array;
    const rows = output.dims[1] ?? 0;
    const s = tile.size / INPUT;
    for (let index = 0; index < rows; index += 1) {
      const o = index * 6;
      if (d[o + 5] !== BALL_CLASS || !(d[o + 4]! >= BALL_MIN_SCORE)) continue;
      const box = [tile.x + d[o]! * s, tile.y + d[o + 1]! * s, tile.x + d[o + 2]! * s, tile.y + d[o + 3]! * s];
      if (cutByTile(box, tile, width, height)) continue;
      into.push({ x: (box[0]! + box[2]!) / 2, y: (box[1]! + box[3]!) / 2, size: Math.max(box[2]! - box[0]!, box[3]! - box[1]!), score: d[o + 4]! });
    }
  };

  const detectBalls = async (rgb: Buffer, width: number, height: number): Promise<BallCandidate[]> => {
    const rawBalls: BallCandidate[] = [];
    for (const tile of tileLayout(width, height).ball) await runBall(rgb, width, height, tile, rawBalls);
    rawBalls.sort((a, b) => b.score - a.score);
    const balls: BallCandidate[] = [];
    for (const candidate of rawBalls) {
      if (balls.some((kept) => Math.hypot(kept.x - candidate.x, kept.y - candidate.y) < Math.max(6, kept.size))) continue;
      balls.push(candidate);
    }
    return balls;
  };

  const detect = async (rgb: Buffer, width: number, height: number) => {
    const { native, far } = tileLayout(width, height);
    const raw: Detection[] = [];
    for (const tile of native) await runPose(rgb, width, height, tile, raw);
    for (const tile of far) await runPose(rgb, width, height, tile, raw);
    const people = suppress(raw);
    return { people, balls: await detectBalls(rgb, width, height) };
  };

  const detectIn = async (rgb: Buffer, width: number, height: number, square: Tile): Promise<Detection[]> => {
    const raw: Detection[] = [];
    await runPose(rgb, width, height, square, raw);
    return suppress(raw);
  };

  const release = async () => {
    await pose?.release().catch(() => undefined);
    await ball.release().catch(() => undefined);
    for (const name of await compiledModels()) {
      if (!before.has(name)) await rm(join(tmpdir(), name), { recursive: true, force: true }).catch(() => undefined);
    }
  };

  return {
    detect,
    detectBalls,
    detectIn,
    release,
    tilesPerFrame: (width, height) => {
      const layout = tileLayout(width, height);
      return layout.native.length * 2 + layout.far.length + layout.ball.length;
    },
  };
};
