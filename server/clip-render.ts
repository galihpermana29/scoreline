/**
 * The render of a clip edit into an edited video (ticket scl-lvy.8,
 * docs/clip-edit-format.md "Render"): the clip plus its clip edit become
 * `<id>.edited.mp4` in the Clip library, deterministically - the same
 * document always makes the same video. A render request picks the output
 * (ticket scl-hyt.3, shared/clip-render-options.ts): full resolution, or the
 * 720p Draft video `<id>.draft.mp4`, which is composed, overlaid and drawn in
 * 3D at 720p from the start and never touches the full-resolution one.
 *
 * How a frame is made - the same order the editor preview composites in
 * (src/editor/Stage.tsx), with the same scene renderer (shared/clip-scene.ts):
 *
 *   1. the output timeline (shared/clip-timeline.ts) says which source
 *      moment output frame i shows (trim, freezes, slow stretches);
 *   2. one ffmpeg decodes the trimmed clip into raw RGBA frames at the
 *      clip's own frame rate (no larger than a draft can show), read sequentially (the output never goes
 *      back in source time, so one pass is enough);
 *   3. here, in Node: the camera rectangle cropped and scaled to the
 *      output size (bilinear), each magnifier lens drawn into its circle,
 *      then the overlay SVG rasterised by resvg with the repo's font and
 *      blended on top;
 *   4. a second ffmpeg encodes the frames (H.264, the output's size and the
 *      clip's own frame rate) with the audio cut to the same timeline (AAC).
 *
 * The audio rule: normal stretches keep the clip's sound; freezes are
 * silent; slow stretches play the sound slowed to the same rate with its
 * pitch kept (ffmpeg atempo), so the crowd swells instead of growling.
 *
 * 3D moments (ticket scl-99s.2): inside a 3D moment the output frame comes
 * from the 3D scene instead - drawn by the app's own three.js view in
 * headless Chromium (server/scene3d-frames.ts), with the moment's footage
 * pasted into its inset here - and, during the cross-fades in and out, it
 * is blended over the footage frame at the moment's first or last frame.
 * A moment without usable tracking plays as footage instead (shared/clip-timeline.ts).
 * The sound of a 3D moment is silence. A render with no 3D moment never
 * starts a browser and makes exactly the video it made before.
 *
 * The frame route's `edit=1` (a still with the drawings and camera) uses
 * the same compositor on one decoded frame.
 *
 * One render per clip at a time; the job state lives in memory, the
 * finished file on disk (written as a hidden part file, renamed when done).
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, join, parse } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import type { ClipEdit } from "../shared/clip-edit.js";
import { buildEditedNotes, type NotesClip, type RenderDocument, type RenderInputs } from "../shared/clip-edited-notes.js";
import { CLIP_FONT_FAMILY, renderScene, type Lens, type Scene } from "../shared/clip-scene.js";
import type { Scene3d } from "../shared/clip-scene3d.js";
import { insetRect } from "../shared/clip-scene3d-state.js";
import { buildTimeline, momentAtOutput, momentAtSource, type Moment, type Timeline } from "../shared/clip-timeline.js";
import { pitchCameraRanges, sliceTracking, type ClipTracking } from "../shared/clip-tracking.js";
import { runProcess } from "./recorder.js";
import { startJobProcess, type JobProcess } from "./job-process.js";
import type { GrassLook } from "../shared/clip-grass.js";
import { measureMomentGrass, trackingStamp } from "./clip-grass.js";
import { openScenePage, type SceneFrame, type ScenePage } from "./scene3d-frames.js";
import { activeFormat, ballPassProblem, cropAt, cropSize, followPath, momentFrame, outputSize, type BallPass, type FollowPath } from "../shared/clip-format.js";
import type { CameraRect } from "../shared/clip-edit.js";
import { DEFAULT_FPS_3D, draftSize, drawnFps3d, latestResolution, renderOptions, RESOLUTIONS, type Fps3d, type RenderOptions, type Resolution } from "../shared/clip-render-options.js";
import type { EditedVideo } from "./clip-library.js";
import type { TrackingDigest } from "./clip-plan.js";

/** What one render makes: which edited video, and how often its 3D is drawn at most. */
export type RenderSettings = { resolution: Resolution; fps3d: Fps3d };

/** A clip's render job: one at a time, whichever video it makes. `done` is the video rendered last. */
export type RenderState =
  | { state: "idle" }
  | { state: "running"; resolution: Resolution; progress: number; startedAt: string }
  | { state: "done"; resolution: Resolution; renderedAt: string; sizeBytes: number; durationSeconds: number | null; renderSeconds: number | null; stale: boolean; changed: RenderDocument[] }
  | { state: "failed"; resolution: Resolution; message: string; finishedAt: string };

/** The job, both edited videos as they are now, and what the render dialog offers (null when the clip's video cannot be read). */
export type RenderStatus = RenderState & { videos: Record<Resolution, EditedVideo | null>; options: RenderOptions | null };

export type RenderStart = { kind: "started"; status: RenderStatus; finished: Promise<RenderEnd> } | { kind: "busy"; status: RenderStatus } | { kind: "no-clip" } | { kind: "no-draft" };

/** How a render ended, once nothing of it runs any more. */
export type RenderEnd = { ok: true; renderSeconds: number } | { ok: false; message: string };

/**
 * A run's snapshot (server/clip-run.ts): the render reads everything there
 * and writes its video there; `land` then moves it into the Clip library
 * (or throws when the run ended meanwhile), before the job counts as done.
 */
export type RenderScope = { library: RenderLibrary; libraryDir: string; land: () => Promise<void> };

/** What the renderer needs from the Clip library. */
export type RenderLibrary = {
  readEdit: (id: string) => Promise<{ edit: ClipEdit; saved: boolean } | null>;
  readScene3d: (id: string) => Promise<{ scene: Scene3d; saved: boolean } | null>;
  describe: (id: string) => Promise<NotesClip | null>;
  videoPath: (id: string) => string;
  /** The edited video of a resolution: `<id>.edited.mp4`, or the draft's `<id>.draft.mp4`. */
  editedPath: (id: string, resolution: Resolution) => string;
  /** That video's notes (`<id>.edited.json`, `<id>.draft.json`, ticket scl-7rb.16). */
  editedNotesPath: (id: string, resolution: Resolution) => string;
  trackingPath: (id: string) => string;
  scene3dPath: (id: string) => string;
  /** The stretches with a measured pitch camera, among what the planner reads of the tracking (server/clip-plan.ts). */
  trackingDigest: (id: string) => Promise<TrackingDigest | null>;
  /** The ball pass the crop frame's Follow ball follows (`<id>.ballpass.json`, ticket scl-7rb.21). */
  ballPassPath: (id: string) => string;
  /** Fingerprints of what a render would read now, and both edited videos with what changed since each was drawn (ticket scl-7rb.24). */
  renderInputs: (id: string) => Promise<RenderInputs | null>;
  editedVideos: (id: string) => Promise<Record<Resolution, EditedVideo | null>>;
};

export type RendererConfig = {
  ffmpeg: string;
  ffprobe: string;
  fontFile: string;
  libraryDir: string;
  /** This server's `/scene3d.html`, which draws 3D moments. */
  scenePageUrl: string;
  /** The Chromium executable (`SCORELINE_CHROMIUM`); null = the newest one playwright cached. */
  chromium: string | null;
};

/** `matrix` is the YUV matrix the clip's pixels use, in ffmpeg's scale-filter spelling. */
export type VideoInfo = { width: number; height: number; rate: string; fps: number; hasAudio: boolean; matrix: "bt709" | "bt601" };

const FRAME_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 15_000;
/** Seconds of fade-free slack the decoder reads past the trim, so the last output frame always has a source frame. */
const DECODE_TAIL_FRAMES = 3;

// ---------- probing ----------

export const probeVideo = async (ffprobe: string, file: string): Promise<VideoInfo> => {
  const result = await runProcess(
    ffprobe,
    ["-v", "error", "-show_entries", "stream=codec_type,width,height,r_frame_rate,avg_frame_rate,color_space", "-of", "json", file],
    PROBE_TIMEOUT_MS,
  );
  if (result.code !== 0) throw new Error(`ffprobe could not read the clip: ${result.stderr.trim().slice(-300)}`);
  const streams = (JSON.parse(result.stdout.toString()) as { streams?: Record<string, unknown>[] }).streams ?? [];
  const video = streams.find((stream) => stream["codec_type"] === "video");
  if (video === undefined) throw new Error("The clip has no video stream.");
  const width = Number(video["width"]);
  const height = Number(video["height"]);
  const parse = (value: unknown): number | null => {
    if (typeof value !== "string") return null;
    const [num, den] = value.split("/").map(Number);
    if (num === undefined || !Number.isFinite(num) || num <= 0) return null;
    return den !== undefined && den > 0 ? num / den : num;
  };
  // r_frame_rate is the stream's nominal rate (30/1, 60000/1001); fall back to the average.
  let rate = typeof video["r_frame_rate"] === "string" ? (video["r_frame_rate"] as string) : "";
  let fps = parse(rate);
  if (fps === null || fps > 120) {
    rate = typeof video["avg_frame_rate"] === "string" ? (video["avg_frame_rate"] as string) : "30/1";
    fps = parse(rate) ?? 30;
  }
  if (!(width > 0 && height > 0)) throw new Error("The clip's picture size is unreadable.");
  // The source streams carry no colour tags, and browsers then read HD as BT.709 and SD as BT.601.
  // Decoding and encoding with that same matrix keeps the edited video's colours identical to the clip's
  // as the browser shows it (ffmpeg's own untagged default is BT.601, which tints HD green).
  const tagged = video["color_space"];
  const matrix = tagged === "bt709" ? "bt709" : tagged === "smpte170m" || tagged === "bt470bg" ? "bt601" : height >= 720 ? "bt709" : "bt601";
  return { width, height, rate, fps, hasAudio: streams.some((stream) => stream["codec_type"] === "audio"), matrix };
};

/** ffmpeg's colour tag names for a matrix, so players read the edited video's pixels the way they were written. */
const colourTags = (matrix: VideoInfo["matrix"]): string[] =>
  matrix === "bt709"
    ? ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]
    : ["-colorspace", "smpte170m", "-color_primaries", "smpte170m", "-color_trc", "smpte170m", "-color_range", "tv"];

/**
 * The same tags written onto the frames: ffmpeg 9 lets the frames' own (unknown) primaries and transfer win over
 * the `-color_*` output options, so without this the edited video was tagged with its matrix only.
 */
const colourParams = (matrix: VideoInfo["matrix"]): string => {
  const tag = matrix === "bt709" ? "bt709" : "smpte170m";
  return `setparams=color_primaries=${tag}:color_trc=${tag}:colorspace=${tag}:range=tv`;
};

// ---------- compositing ----------

/** Rasterises overlay SVGs with the clip font; identical SVGs (still drawings, freezes) are rasterised once. */
const createOverlayRasteriser = (fontFile: string) => {
  let lastSvg = "";
  let lastPixels: Buffer | null = null;
  return (scene: Scene, width: number, height: number): Buffer | null => {
    if (scene.svg === lastSvg) return lastPixels;
    lastSvg = scene.svg;
    // An overlay with no drawings is the bare <svg> element: nothing to blend.
    if (!scene.svg.includes("<g ")) {
      lastPixels = null;
      return null;
    }
    const image = new Resvg(scene.svg, {
      font: { fontFiles: [fontFile], loadSystemFonts: false, defaultFontFamily: CLIP_FONT_FAMILY },
      fitTo: { mode: "original" },
      shapeRendering: 2,
      textRendering: 1,
    }).render();
    lastPixels = image.width === width && image.height === height ? image.pixels : null;
    return lastPixels;
  };
};

/** Bilinear sample of an RGBA frame at a (sub)pixel position, into out[o..o+2]. */
const sample = (src: Uint8Array, width: number, height: number, x: number, y: number, out: Uint8Array, o: number, alpha: number): void => {
  const cx = Math.min(Math.max(x, 0), width - 1);
  const cy = Math.min(Math.max(y, 0), height - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const a = (y0 * width + x0) * 4;
  const b = (y0 * width + x1) * 4;
  const c = (y1 * width + x0) * 4;
  const d = (y1 * width + x1) * 4;
  for (let channel = 0; channel < 3; channel += 1) {
    const top = src[a + channel]! + (src[b + channel]! - src[a + channel]!) * fx;
    const bottom = src[c + channel]! + (src[d + channel]! - src[c + channel]!) * fx;
    const value = top + (bottom - top) * fy;
    out[o + channel] = alpha >= 1 ? value : out[o + channel]! + (value - out[o + channel]!) * alpha;
  }
  out[o + 3] = 255;
};

/**
 * The source frame (`width` x `height`) cropped to the camera rectangle and
 * scaled to the output (`outWidth` x `outHeight`: the source's own size, or
 * a cropped format's).
 */
const drawCamera = (src: Uint8Array, width: number, height: number, camera: Scene["camera"], out: Uint8Array, outWidth = width, outHeight = height): void => {
  if (camera.x === 0 && camera.y === 0 && camera.w >= 1 && camera.h >= 1 && outWidth === width && outHeight === height) {
    out.set(src);
    return;
  }
  // Source pixels per output pixel (the original frame's exact expression when the sizes match).
  const stepX = outWidth === width ? camera.w : (camera.w * width) / outWidth;
  const stepY = outHeight === height ? camera.h : (camera.h * height) / outHeight;
  const xs = new Float64Array(outWidth);
  for (let ox = 0; ox < outWidth; ox += 1) xs[ox] = camera.x * width + (ox + 0.5) * stepX - 0.5;
  for (let oy = 0; oy < outHeight; oy += 1) {
    const sy = camera.y * height + (oy + 0.5) * stepY - 0.5;
    const cy = Math.min(Math.max(sy, 0), height - 1);
    const y0 = Math.floor(cy);
    const y1 = Math.min(y0 + 1, height - 1);
    const fy = cy - y0;
    const row0 = y0 * width * 4;
    const row1 = y1 * width * 4;
    let o = oy * outWidth * 4;
    for (let ox = 0; ox < outWidth; ox += 1) {
      const cx = Math.min(Math.max(xs[ox]!, 0), width - 1);
      const x0 = Math.floor(cx);
      const x1 = x0 + 1 < width ? x0 + 1 : x0;
      const fx = cx - x0;
      const a = row0 + x0 * 4;
      const b = row0 + x1 * 4;
      const c = row1 + x0 * 4;
      const d = row1 + x1 * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const top = src[a + channel]! + (src[b + channel]! - src[a + channel]!) * fx;
        const bottom = src[c + channel]! + (src[d + channel]! - src[c + channel]!) * fx;
        out[o + channel] = top + (bottom - top) * fy;
      }
      out[o + 3] = 255;
      o += 4;
    }
  }
};

/** A magnifier: the frame region scaled into its circle (the preview's round canvas), soft at the rim; the circle is in output pixels. */
const drawLens = (src: Uint8Array, width: number, height: number, lens: Lens, out: Uint8Array, outWidth = width, outHeight = height): void => {
  const { cx, cy, r } = lens.circle;
  if (r <= 0 || lens.opacity <= 0) return;
  const left = Math.max(0, Math.floor(cx - r));
  const right = Math.min(outWidth - 1, Math.ceil(cx + r));
  const top = Math.max(0, Math.floor(cy - r));
  const bottom = Math.min(outHeight - 1, Math.ceil(cy + r));
  for (let py = top; py <= bottom; py += 1) {
    for (let px = left; px <= right; px += 1) {
      const dx = px + 0.5 - cx;
      const dy = py + 0.5 - cy;
      const coverage = Math.min(1, Math.max(0, r - Math.hypot(dx, dy) + 0.5));
      if (coverage <= 0) continue;
      const u = (px + 0.5 - (cx - r)) / (2 * r);
      const v = (py + 0.5 - (cy - r)) / (2 * r);
      const sx = (lens.source.x + u * lens.source.w) * width - 0.5;
      const sy = (lens.source.y + v * lens.source.h) * height - 0.5;
      sample(src, width, height, sx, sy, out, (py * outWidth + px) * 4, coverage * lens.opacity);
    }
  }
};

/** Blends resvg's premultiplied RGBA over the frame. */
const blendOverlay = (overlay: Uint8Array, out: Uint8Array): void => {
  for (let index = 0; index < out.length; index += 4) {
    const alpha = overlay[index + 3]!;
    if (alpha === 0) continue;
    if (alpha === 255) {
      out[index] = overlay[index]!;
      out[index + 1] = overlay[index + 1]!;
      out[index + 2] = overlay[index + 2]!;
      continue;
    }
    const keep = (255 - alpha) / 255;
    out[index] = overlay[index]! + out[index]! * keep;
    out[index + 1] = overlay[index + 1]! + out[index + 1]! * keep;
    out[index + 2] = overlay[index + 2]! + out[index + 2]! * keep;
  }
};

/** One output frame: camera, lenses, overlay - the preview's compositing order. The output is the source's size unless given (a cropped format). */
export const composeFrame = (
  src: Uint8Array,
  width: number,
  height: number,
  scene: Scene,
  overlay: Uint8Array | null,
  out: Uint8Array,
  output: { width: number; height: number } = { width, height },
): void => {
  drawCamera(src, width, height, scene.camera, out, output.width, output.height);
  for (const lens of scene.lenses) drawLens(src, width, height, lens, out, output.width, output.height);
  if (overlay !== null) blendOverlay(overlay, out);
};

// ---------- the frame reader ----------

/** Pulls fixed-size raw frames off a decoder's stdout with backpressure. */
export const frameReader = (child: ChildProcessWithoutNullStreams, frameBytes: number) => {
  const chunks: Buffer[] = [];
  let buffered = 0;
  let ended = false;
  let wake: (() => void) | null = null;
  const notify = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  child.stdout.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    buffered += chunk.byteLength;
    if (buffered > frameBytes * 3) child.stdout.pause();
    notify();
  });
  child.stdout.on("end", () => {
    ended = true;
    notify();
  });
  child.stdout.on("error", () => {
    ended = true;
    notify();
  });
  return async (): Promise<Buffer | null> => {
    while (buffered < frameBytes) {
      if (ended) return null;
      child.stdout.resume();
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    const frame = Buffer.allocUnsafe(frameBytes);
    let offset = 0;
    while (offset < frameBytes) {
      const chunk = chunks[0]!;
      const take = Math.min(chunk.byteLength, frameBytes - offset);
      chunk.copy(frame, offset, 0, take);
      offset += take;
      if (take === chunk.byteLength) chunks.shift();
      else chunks[0] = chunk.subarray(take);
    }
    buffered -= frameBytes;
    if (buffered <= frameBytes * 3) child.stdout.resume();
    return frame;
  };
};

// ---------- audio ----------

const seconds = (value: number): string => Math.max(0, value).toFixed(6);

/**
 * The ffmpeg filter graph that cuts the clip's audio to the output
 * timeline: plays keep their sound (slowed with atempo, pitch kept),
 * holds are silence; the result is exactly the output's length. Input 1 is
 * the clip (or a silent source when the clip has no audio).
 */
export const audioGraph = (timeline: Timeline, hasAudio: boolean): string => {
  const format = "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo";
  const silence = (duration: number) => `anullsrc=r=48000:cl=stereo,atrim=duration=${seconds(duration)},${format}`;
  if (!hasAudio) return `${silence(timeline.duration)}[a]`;
  const plays = timeline.pieces.filter((piece) => piece.kind === "play");
  const parts: string[] = [`[1:a:0]${format},asplit=${Math.max(1, plays.length)}${plays.map((_, index) => `[s${index}]`).join("")}`];
  const labels: string[] = [];
  let play = 0;
  timeline.pieces.forEach((piece, index) => {
    const label = `[p${index}]`;
    labels.push(label);
    if (piece.kind !== "play") {
      // Freezes and 3D moments are silent.
      parts.push(`${silence(piece.outTo - piece.outFrom)}${label}`);
      return;
    }
    const tempo = piece.rate >= 1 ? "" : piece.rate >= 0.5 ? ",atempo=0.5" : ",atempo=0.5,atempo=0.5";
    parts.push(`[s${play}]atrim=start=${seconds(piece.srcFrom)}:end=${seconds(piece.srcTo)},asetpts=PTS-STARTPTS${tempo}${label}`);
    play += 1;
  });
  parts.push(`${labels.join("")}concat=n=${labels.length}:v=0:a=1,apad,atrim=end=${seconds(timeline.duration)}[a]`);
  return parts.join(";");
};

// ---------- 3D moments ----------

/** Everything a render or a still needs to draw the clip's 3D moments, loaded once. */
type ThreeSetup = {
  page: ScenePage;
  insets: Map<number, { frames: Buffer[]; rect: ReturnType<typeof insetRect> }>;
  /** A 3D frame drawn at the render's 3D rate, reused across the output frames it is held for. */
  cache?: { fps: number; tick: number; index: number; frame: SceneFrame | null };
};

/** The 3D pieces of a timeline. */
const threePieces = (timeline: Timeline) => timeline.pieces.flatMap((piece) => (piece.kind === "3d" ? [piece] : []));

/**
 * The tracking slices of the timeline's 3D moments - exactly what the
 * editor holds - for the 2D overlay to build pitch-plane shapes through the
 * measured camera of the frame on screen (shared/clip-scene.ts).
 */
const momentTrackings = async (library: RenderLibrary, id: string, timeline: Timeline): Promise<ClipTracking[]> => {
  const pieces = threePieces(timeline);
  if (pieces.length === 0) return [];
  const tracking = await readFile(library.trackingPath(id), "utf8").then(
    (text) => JSON.parse(text) as ClipTracking,
    () => null,
  );
  return tracking === null ? [] : pieces.map((piece) => sliceTracking(tracking, piece.from, piece.to));
};

/**
 * The edited video's frame (ticket scl-7rb.21, shared/clip-format.ts): its
 * pixel size, and the crop frame at each source second - the clip edit's
 * zoom alone for the original format; for a cropped one, the crop frame
 * following the ball (the ball pass, the 3D moments' tracking and the
 * person's ball corrections) or the person's manual keys.
 */
type Framing = {
  width: number;
  height: number;
  follow: FollowPath | null;
  /** The crop frame at a source second (frame units), or undefined for the clip edit's own camera. */
  crop: (source: number) => CameraRect | undefined;
  /** A 3D moment's crop frame at its ends, as windows of the footage's picture. */
  momentFrame: (piece: { from: number; to: number }) => ReturnType<typeof momentFrame>;
};

const readBallPass = async (library: RenderLibrary, id: string): Promise<BallPass | null> => {
  const text = await readFile(library.ballPassPath(id), "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return ballPassProblem(value, id) === null ? (value as BallPass) : null;
  } catch {
    return null;
  }
};

const framingFor = async (library: RenderLibrary, id: string, edit: ClipEdit, scene: Scene3d | null, info: VideoInfo, tracking: readonly ClipTracking[], resolution: Resolution): Promise<Framing> => {
  const format = activeFormat(edit);
  const full = outputSize(format?.ratio ?? "original", info);
  const size = resolution === "full" ? full : draftSize(full);
  if (size === null) throw new Error(NO_DRAFT);
  if (format === null) return { width: size.width, height: size.height, follow: null, crop: () => undefined, momentFrame: () => null };
  const aspect = info.width / info.height;
  const follow = format.frame === "follow" ? followPath({ aspect, edit, ballPass: await readBallPass(library, id), scene, tracking }, format.ratio) : null;
  return {
    width: size.width,
    height: size.height,
    follow,
    crop: (source) => cropAt(edit, follow, aspect, source) ?? undefined,
    momentFrame: (piece) => momentFrame(edit, follow, aspect, piece),
  };
};

/**
 * The size the footage is decoded at. The full-resolution video reads the
 * clip's own pixels. A draft reads no more of them than its closest view
 * shows (the zoom's tightest key, the format's crop), so nothing is enlarged
 * from too few pixels and an unzoomed draft needs no scaling here at all;
 * a magnifier looks closer than any view, so it keeps the clip's own size.
 */
const decodeSize = (edit: ClipEdit, info: VideoInfo, output: { width: number }, resolution: Resolution): { width: number; height: number } => {
  const own = { width: info.width, height: info.height };
  if (resolution === "full" || edit.items.some((item) => item.kind === "magnifier")) return own;
  const format = activeFormat(edit);
  const tightest = Math.min(1, ...edit.camera.map((key) => key.w));
  const shown = tightest * (format === null ? 1 : cropSize(format.ratio, info.width / info.height, { x: 0, y: 0, w: 1, h: 1 }).w);
  const scale = output.width / (shown * info.width);
  if (scale >= 1) return own;
  const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);
  return { width: even(info.width * scale), height: even(info.height * scale) };
};

/** Decodes a stretch of the clip, scaled to the inset's size, into memory (one RGBA buffer per frame at the clip's rate). */
const decodeInset = async (ffmpeg: string, input: string, info: VideoInfo, from: number, to: number, rect: { w: number; h: number }): Promise<Buffer[]> => {
  const result = await runProcess(
    ffmpeg,
    [
      "-hide_banner", "-loglevel", "error", "-ss", seconds(from), "-i", input, "-t", seconds(to - from + DECODE_TAIL_FRAMES / info.fps),
      "-an", "-vf", `fps=${info.rate},scale=${rect.w}:${rect.h}:in_color_matrix=${info.matrix}:in_range=tv:flags=area`, "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1",
    ],
    120_000,
  );
  if (result.code !== 0) throw new Error(`ffmpeg could not read the inset footage: ${result.stderr.trim().slice(-300)}`);
  const size = rect.w * rect.h * 4;
  const frames: Buffer[] = [];
  for (let offset = 0; offset + size <= result.stdout.byteLength; offset += size) frames.push(result.stdout.subarray(offset, offset + size));
  return frames;
};

/**
 * Opens the scene page for a clip's 3D moments and decodes each moment's
 * inset footage; null when the timeline has no 3D moment (no browser then).
 */
const setupThree = async (
  config: RendererConfig,
  library: RenderLibrary,
  id: string,
  edit: ClipEdit,
  scene: Scene3d | null,
  timeline: Timeline,
  info: VideoInfo,
  framing: Framing,
): Promise<ThreeSetup | null> => {
  const pieces = threePieces(timeline);
  if (pieces.length === 0) return null;
  const tracking = await readFile(library.trackingPath(id), "utf8").then(
    (text) => JSON.parse(text) as ClipTracking,
    () => null,
  );
  const description = await library.describe(id);
  const stamp = await trackingStamp(library.trackingPath(id));
  const slices = [];
  for (const piece of pieces) {
    const slice = tracking === null ? null : sliceTracking(tracking, piece.from, piece.to);
    const grass = await measureMomentGrass({ ffmpeg: config.ffmpeg, video: library.videoPath(id), info, edit, tracking: async () => slice, trackingStamp: stamp }, piece);
    slices.push({ from: piece.from, to: piece.to, tracking: slice, grass, frame: framing.momentFrame(piece) });
  }
  const page = await openScenePage(config.scenePageUrl, config.chromium, {
    look: { width: info.width, height: info.height, fps: info.fps, insetLabel: `Original · ${description?.channel.label ?? "clip"}` },
    ...(framing.width === info.width && framing.height === info.height ? {} : { output: { width: framing.width, height: framing.height } }),
    edit,
    scene,
    cameras: pitchCameraRanges(tracking),
    slices,
  });
  try {
    const rect = insetRect(framing.width, framing.height, info.width / info.height);
    const insets = new Map<number, { frames: Buffer[]; rect: typeof rect }>();
    for (const piece of pieces) insets.set(piece.index, { frames: await decodeInset(config.ffmpeg, library.videoPath(id), info, piece.from, piece.to, rect), rect });
    return { page, insets };
  } catch (error) {
    await page.close();
    throw error;
  }
};

/**
 * One 3D output frame into `out`: the scene page's picture, the moment's
 * footage pasted into its inset, then - during a cross-fade - blended over
 * the footage frame already in `out`.
 */
const composeThree = async (three: ThreeSetup, moment: Moment, output: number, width: number, height: number, fps: number, out: Buffer, capFps: number | null = null): Promise<boolean> => {
  if (moment.three === undefined) return false;
  let frame: SceneFrame | null;
  if (capFps === null || capFps >= fps) frame = await three.page.frame(output);
  else {
    const tick = Math.floor(output * capFps + 1e-6);
    if (three.cache !== undefined && three.cache.fps === capFps && three.cache.index === moment.three.index && three.cache.tick === tick) {
      frame = three.cache.frame;
    } else {
      frame = await three.page.frame(output);
      three.cache = { fps: capFps, tick, index: moment.three.index, frame };
    }
  }
  if (frame === null) return false;
  let pixels = frame.pixels;
  if (pixels.byteLength !== width * height * 4) throw new Error(`The 3D page drew ${pixels.byteLength} bytes for a ${width}x${height} frame.`);
  const inset = three.insets.get(moment.three.index);
  if (frame.inset && frame.hud > 0.001 && inset !== undefined && inset.frames.length > 0) {
    // The inset is blended into a copy: at 30 fps this frame's pixels are reused by the next output frame.
    pixels = Buffer.from(pixels);
    const index = Math.min(inset.frames.length - 1, Math.max(0, Math.floor((frame.source - moment.three.from) * fps + 1e-3)));
    const source = inset.frames[index]!;
    const { x, y, w, h } = inset.rect;
    const a = frame.hud;
    for (let row = 0; row < h; row += 1) {
      if (y + row < 0 || y + row >= height) continue;
      for (let col = 0; col < w; col += 1) {
        if (x + col < 0 || x + col >= width) continue;
        const o = ((y + row) * width + x + col) * 4;
        const i = (row * w + col) * 4;
        for (let channel = 0; channel < 3; channel += 1) pixels[o + channel] = Math.round(pixels[o + channel]! + (source[i + channel]! - pixels[o + channel]!) * a);
      }
    }
  }
  const alpha = frame.alpha;
  if (alpha >= 1) {
    out.set(pixels);
    return true;
  }
  for (let index = 0; index < out.length; index += 4) {
    out[index] = Math.round(out[index]! + (pixels[index]! - out[index]!) * alpha);
    out[index + 1] = Math.round(out[index + 1]! + (pixels[index + 1]! - out[index + 1]!) * alpha);
    out[index + 2] = Math.round(out[index + 2]! + (pixels[index + 2]! - out[index + 2]!) * alpha);
    out[index + 3] = 255;
  }
  return true;
};

// ---------- the renderer ----------

/** A running render's cancel switch: `cancel` is installed by the render, flips `cancelled` and stops its ffmpeg and browser. */
export type RenderControl = { cancelled: boolean; cancel: () => void };

export type RenderResult = { totalFrames: number; durationSeconds: number; renderSeconds: number };

/** Which source frame (0 = the first frame of the trim, at the clip's rate) an output moment shows. */
const sourceFrameIndex = (moment: Moment, timeline: Timeline, fps: number): number =>
  Math.max(0, Math.floor((moment.source - timeline.trim.start) * fps + 1e-3));

/** The hidden part file beside a video or its notes, written first and then renamed into place. */
const partPath = (file: string): string => {
  const { dir, name, ext } = parse(file);
  return join(dir, `.${name}.part${ext}`);
};

const NO_DRAFT = "A draft is only made when the full-resolution video is larger than 720p.";

/**
 * Renders the clip's saved edit (or the starter: the trimmed clip as is)
 * into `<id>.edited.mp4`, or into the Draft video `<id>.draft.mp4`. Runs inside the job process (server/job-worker.ts),
 * never in the web server: composing every frame holds the thread it runs on.
 * Throws "cancelled" when `control.cancel()` stopped it; the part file is gone
 * either way when it throws.
 */
export const renderEditedVideo = async (
  config: RendererConfig,
  library: RenderLibrary,
  id: string,
  settings: RenderSettings,
  control: RenderControl,
  onProgress: (progress: number) => void,
): Promise<RenderResult> => {
  const startedAt = Date.now();
  // Before anything is read: whatever is saved from here on is not (surely) in this video, so it must read as a change.
  const inputs = await library.renderInputs(id);
  const found = await library.readEdit(id);
  if (found === null) throw new Error("No such clip.");
  const edit = found.edit;
  const scene = (await library.readScene3d(id))?.scene ?? null;
  // The notes describe exactly what this render draws: the documents and the tracking as read now.
  const notesTracking = await readFile(library.trackingPath(id), "utf8").then(
    (text) => JSON.parse(text) as ClipTracking,
    () => null,
  );
  const rasterise = () => createOverlayRasteriser(config.fontFile);
  const input = library.videoPath(id);
  const { resolution, fps3d } = settings;
  const target = library.editedPath(id, resolution);
  const notesTarget = library.editedNotesPath(id, resolution);
  const part = partPath(target);
  const notesPart = partPath(notesTarget);
  const children: ChildProcessWithoutNullStreams[] = [];
  let three: ThreeSetup | null = null;
  control.cancel = () => {
    control.cancelled = true;
    for (const child of children) child.kill("SIGKILL");
    void three?.page.close();
  };
  if (control.cancelled) throw new Error("cancelled");
  try {
    const info = await probeVideo(config.ffprobe, input);
    const { width, height, fps } = info;
    const timeline = buildTimeline(edit, scene, pitchCameraRanges(notesTracking));
    const tracking = await momentTrackings(library, id, timeline);
    const framing = await framingFor(library, id, edit, scene, info, tracking, resolution);
    const output = { width: framing.width, height: framing.height };
    const decoded = decodeSize(edit, info, output, resolution);
    three = await setupThree(config, library, id, edit, scene, timeline, info, framing);
    if (control.cancelled) throw new Error("cancelled");
    const totalFrames = Math.max(1, Math.round(timeline.duration * fps));
    const frameBytes = decoded.width * decoded.height * 4;
    const outBytes = output.width * output.height * 4;

    const decoder = spawn(
      config.ffmpeg,
      [
        "-hide_banner", "-loglevel", "error",
        "-ss", seconds(timeline.trim.start), "-i", input,
        "-t", seconds(timeline.trim.end - timeline.trim.start + DECODE_TAIL_FRAMES / fps),
        "-an", "-vf", `fps=${info.rate},scale=${decoded.width}:${decoded.height}:in_color_matrix=${info.matrix}:in_range=tv`, "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    children.push(decoder);
    let decoderErr = "";
    decoder.stderr.on("data", (chunk: Buffer) => {
      decoderErr += chunk.toString();
    });
    decoder.stdin.end();

    const audioArgs = info.hasAudio ? ["-i", input] : [];
    const encoder = spawn(
      config.ffmpeg,
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${output.width}x${output.height}`, "-framerate", info.rate, "-i", "pipe:0",
        ...audioArgs,
        "-filter_complex", `[0:v]scale=out_color_matrix=${info.matrix}:out_range=tv,format=yuv420p,${colourParams(info.matrix)}[v];${audioGraph(timeline, info.hasAudio)}`,
        "-map", "[v]", "-map", "[a]",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", ...colourTags(info.matrix), "-r", info.rate,
        "-c:a", "aac", "-b:a", "160k", "-ar", "48000",
        "-movflags", "+faststart", "-t", seconds(timeline.duration), "-f", "mp4", part,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    children.push(encoder);
    let encoderErr = "";
    encoder.stderr.on("data", (chunk: Buffer) => {
      encoderErr += chunk.toString();
    });
    encoder.stdout.resume();
    encoder.stdin.on("error", () => undefined);
    const encoderDone = once(encoder, "close") as Promise<[number | null]>;

    const next = frameReader(decoder, frameBytes);
    const overlay = rasterise();
    const out = Buffer.allocUnsafe(outBytes);
    let current: Buffer | null = await next();
    if (current === null) throw new Error(`ffmpeg decoded no frames: ${decoderErr.trim().slice(-300) || "empty clip"}`);
    let currentIndex = 0;
    for (let index = 0; index < totalFrames; index += 1) {
      if (control.cancelled) throw new Error("cancelled");
      const at = index / fps;
      const moment = momentAtOutput(timeline, at);
      // Inside a 3D moment the footage is only seen during its cross-fades (held at its first or last frame).
      const footage = moment.three === undefined || moment.three.at.alpha < 1;
      if (footage) {
        const wanted = sourceFrameIndex(moment, timeline, fps);
        while (currentIndex < wanted) {
          const frame = await next();
          if (frame === null) break;
          current = frame;
          currentIndex += 1;
        }
        const crop = framing.crop(moment.source);
        const drawn = renderScene(edit, timeline, moment, output, crop === undefined ? { tracking } : { tracking, frame: crop });
        composeFrame(current, decoded.width, decoded.height, drawn, overlay(drawn, output.width, output.height), out, output);
      }
      if (moment.three !== undefined) {
        if (three === null || !(await composeThree(three, moment, at, output.width, output.height, fps, out, fps3d))) throw new Error("A 3D moment's frame could not be drawn.");
      }
      // The encoder copies the bytes before the callback; wait for the pipe when it is full.
      if (!encoder.stdin.write(Buffer.from(out))) await once(encoder.stdin, "drain");
      onProgress((index + 1) / totalFrames);
    }
    encoder.stdin.end();
    decoder.kill("SIGKILL");
    const [code] = await encoderDone;
    if (control.cancelled) throw new Error("cancelled");
    if (code !== 0) throw new Error(`ffmpeg could not encode the edited video: ${encoderErr.trim().slice(-400) || `exit ${code}`}`);
    await three?.page.close();
    three = null;
    // The notes (ticket scl-7rb.16) are written beside the finished video, then both are renamed into place: the
    // video first, so a reader never finds new notes over an old video; the notes carry the video's size, and the
    // library offers them only while that size matches.
    // Notes that cannot be built never cost the video: it lands without them, and the previous render's are removed.
    let wroteNotes = false;
    try {
      const clip = await library.describe(id);
      if (clip === null) throw new Error("No such clip.");
      const notes = buildEditedNotes({
        clip,
        video: {
          file: basename(target),
          resolution,
          sizeBytes: (await stat(part)).size,
          width: output.width,
          height: output.height,
          fps,
          fps3d: threePieces(timeline).length === 0 ? null : drawnFps3d(fps3d, fps),
          renderedAt: new Date().toISOString(),
        },
        edit,
        scene,
        tracking: notesTracking,
        source: { width, height },
        follow: framing.follow,
        inputs,
      });
      await writeFile(notesPart, `${JSON.stringify(notes, null, 2)}\n`, "utf8");
      wroteNotes = true;
    } catch (error) {
      console.error(`${new Date().toISOString()} the edited video's notes could not be written for ${id}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    }
    if (control.cancelled) throw new Error("cancelled");
    await rename(part, target);
    const notesLanded = wroteNotes && (await rename(notesPart, notesTarget).then(() => true, () => false));
    // Never leave the previous render's notes beside the new video.
    if (!notesLanded) {
      await unlink(notesTarget).catch(() => undefined);
      // Without notes nothing records what was read, and the files' times decide: the video then carries the time the
      // render started, so a save made while it ran is still newer than it.
      await utimes(target, new Date(startedAt), new Date(startedAt)).catch(() => undefined);
    }
    return { totalFrames, durationSeconds: Math.round(timeline.duration * 1000) / 1000, renderSeconds: Math.round((Date.now() - startedAt) / 100) / 10 };
  } catch (error) {
    for (const child of children) child.kill("SIGKILL");
    await three?.page.close();
    await unlink(part).catch(() => undefined);
    await unlink(notesPart).catch(() => undefined);
    throw error;
  }
};

type Job = { status: RenderState; process: JobProcess<RenderResult> | null };

/**
 * The edited-video jobs of the web server: each render runs in its own
 * low-priority job process (server/job-process.ts), so the web server only
 * starts it, relays its progress and kills it when asked.
 */
export const createRenderer = (config: RendererConfig, library: RenderLibrary) => {
  const jobs = new Map<string, Job>();
  /** The last finished render per clip and resolution, for its output length and render time. */
  const finished = new Map<string, { durationSeconds: number; renderSeconds: number }>();
  const finishedKey = (id: string, resolution: Resolution): string => `${id}:${resolution}`;
  /** Each clip's own size and rate, probed once: the clip itself never changes. */
  const probed = new Map<string, VideoInfo>();
  const rasterise = () => createOverlayRasteriser(config.fontFile);

  const optionsFor = async (id: string, videos: Record<Resolution, EditedVideo | null>): Promise<RenderOptions | null> => {
    const found = await library.readEdit(id);
    if (found === null) return null;
    try {
      const info = probed.get(id) ?? (await probeVideo(config.ffprobe, library.videoPath(id)));
      probed.set(id, info);
      return renderOptions(found.edit, info, videos, (await library.trackingDigest(id))?.cameras ?? []);
    } catch {
      return null;
    }
  };

  const status = async (id: string): Promise<RenderStatus> => {
    const videos = await library.editedVideos(id);
    const options = await optionsFor(id, videos);
    const state = ((): RenderState => {
      const job = jobs.get(id);
      if (job?.status.state === "running") return job.status;
      // A failed re-render leaves the previous edited video in place; the failure is the news until
      // a later render of that video succeeds.
      if (job?.status.state === "failed") {
        const kept = videos[job.status.resolution];
        if (kept === null || Date.parse(job.status.finishedAt) > Date.parse(kept.renderedAt)) return job.status;
      }
      const resolution = latestResolution(videos);
      const video = resolution === null ? null : videos[resolution];
      if (resolution === null || video === null) return { state: "idle" };
      const last = finished.get(finishedKey(id, resolution));
      return {
        state: "done",
        resolution,
        renderedAt: video.renderedAt,
        sizeBytes: video.sizeBytes,
        durationSeconds: last?.durationSeconds ?? null,
        renderSeconds: last?.renderSeconds ?? null,
        // Something it is drawn from changed after this render read it: the video no longer shows it.
        stale: video.stale,
        changed: video.changed,
      };
    })();
    return { ...state, videos, options };
  };

  /** A clip's running render: which video it makes and how far it is (0..1); null when none runs. */
  const progress = (id: string): { resolution: Resolution; progress: number } | null => {
    const job = jobs.get(id);
    return job?.status.state === "running" ? { resolution: job.status.resolution, progress: job.status.progress } : null;
  };

  /**
   * Starts a render of the clip's saved edit (or the starter: the trimmed
   * clip as is). Without `fps3d` that video's own last choice is used.
   */
  const start = async (id: string, wanted: { resolution: Resolution; fps3d: Fps3d | null }, scope: RenderScope | null = null): Promise<RenderStart> => {
    const { resolution } = wanted;
    const source = scope?.library ?? library;
    const jobConfig = scope === null ? config : { ...config, libraryDir: scope.libraryDir };
    if ((await library.readEdit(id)) === null) return { kind: "no-clip" };
    const before = await status(id);
    // Asked after the last await: two quick POSTs must not start two renders.
    const running = jobs.get(id);
    if (running?.status.state === "running") return { kind: "busy", status: { ...before, ...running.status } };
    // A run checked its choice against its own snapshot at Start.
    if (scope === null && resolution === "draft" && before.options !== null && before.options.draft === null) return { kind: "no-draft" };
    const settings: RenderSettings = { resolution, fps3d: wanted.fps3d ?? before.options?.last.fps3d[resolution] ?? DEFAULT_FPS_3D[resolution] };
    const startedAt = new Date().toISOString();
    const job: Job = { status: { state: "running", resolution, progress: 0, startedAt }, process: null };
    jobs.set(id, job);
    const child = startJobProcess<RenderResult>({ kind: "render", config: jobConfig, id, settings }, (message) => {
      if (message.type === "progress" && job.status.state === "running") {
        job.status = { state: "running", resolution, progress: Math.round(message.progress * 1000) / 1000, startedAt };
      }
    });
    job.process = child;
    const landed = child.result.then(async (result) => {
      await scope?.land();
      return result;
    });
    const ended = landed.then(
      (result): RenderEnd => {
        if (jobs.get(id) !== job) return { ok: true, renderSeconds: result.renderSeconds };
        finished.set(finishedKey(id, resolution), { durationSeconds: result.durationSeconds, renderSeconds: result.renderSeconds });
        console.log(`${new Date().toISOString()} rendered ${id} (${resolution}, 3D at most ${settings.fps3d} fps): ${result.totalFrames} frames, ${result.durationSeconds.toFixed(2)}s of video in ${result.renderSeconds}s`);
        jobs.delete(id);
        return { ok: true, renderSeconds: result.renderSeconds };
      },
      async (error: unknown): Promise<RenderEnd> => {
        // A killed process cannot clean up after itself: its part file goes here.
        await unlink(partPath(source.editedPath(id, resolution))).catch(() => undefined);
        await unlink(partPath(source.editedNotesPath(id, resolution))).catch(() => undefined);
        if (child.killed || jobs.get(id) !== job) {
          if (jobs.get(id) === job) jobs.delete(id);
          return { ok: false, message: "The render was stopped." };
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`${new Date().toISOString()} render failed for ${id} (${resolution}): ${message}`);
        job.status = { state: "failed", resolution, message, finishedAt: new Date().toISOString() };
        return { ok: false, message };
      },
    );
    return { kind: "started", status: { ...before, ...job.status }, finished: ended };
  };

  /** Stops a running render (the clip is being deleted, or its run was stopped): its job process is killed and its part file removed. */
  const cancel = (id: string): void => {
    const job = jobs.get(id);
    job?.process?.kill();
    jobs.delete(id);
    for (const resolution of RESOLUTIONS) finished.delete(finishedKey(id, resolution));
    probed.delete(id);
  };

  /**
   * A still PNG of one moment of the edited video - camera, lenses and
   * drawings applied by the render's own compositor - at source time
   * `source` (the first output moment showing it) or output time `output`.
   */
  const frame = async (id: string, at: { source: number } | { output: number }, outWidth: number | null): Promise<Buffer | null> => {
    const found = await library.readEdit(id);
    if (found === null) return null;
    const scene = (await library.readScene3d(id))?.scene ?? null;
    const input = library.videoPath(id);
    const info = await probeVideo(config.ffprobe, input);
    const { width, height, fps } = info;
    const timeline = buildTimeline(found.edit, scene, (await library.trackingDigest(id))?.cameras ?? []);
    const moment = "output" in at ? momentAtOutput(timeline, at.output) : momentAtSource(timeline, at.source);
    // The render's own frame choice: the source frame at the clip's rate, from the trim's start.
    const inside = moment.source >= timeline.trim.start && moment.source <= timeline.trim.end;
    const sourceAt = inside ? timeline.trim.start + sourceFrameIndex(moment, timeline, fps) / fps : moment.source;
    const decoded = await runProcess(
      config.ffmpeg,
      ["-hide_banner", "-loglevel", "error", "-ss", seconds(sourceAt), "-i", input, "-frames:v", "1", "-vf", `scale=in_color_matrix=${info.matrix}:in_range=tv`, "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1"],
      FRAME_TIMEOUT_MS,
    );
    if (decoded.code !== 0 || decoded.stdout.byteLength < width * height * 4) {
      throw new Error(`ffmpeg could not read the frame: ${decoded.stderr.trim().slice(-300) || `exit ${decoded.code}`}`);
    }
    const tracking = await momentTrackings(library, id, timeline);
    const framing = await framingFor(library, id, found.edit, scene, info, tracking, "full");
    const output = { width: framing.width, height: framing.height };
    const crop = framing.crop(moment.source);
    const drawn = renderScene(found.edit, timeline, moment, output, crop === undefined ? { tracking } : { tracking, frame: crop });
    const out = Buffer.allocUnsafe(output.width * output.height * 4);
    composeFrame(decoded.stdout, width, height, drawn, rasterise()(drawn, output.width, output.height), out, output);
    if (moment.three !== undefined) {
      // A still inside a 3D moment: one short browser session draws it.
      const only = { ...timeline, pieces: timeline.pieces.filter((piece) => piece.kind === "3d" && piece.index === moment.three!.index) };
      const three = await setupThree(config, library, id, found.edit, scene, only, info, framing);
      try {
        if (three !== null) await composeThree(three, moment, moment.output, output.width, output.height, fps, out);
      } finally {
        await three?.page.close();
      }
    }
    const args = ["-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${output.width}x${output.height}`, "-i", "pipe:0"];
    if (outWidth !== null) args.push("-vf", `scale=${Math.round(Math.min(1920, Math.max(64, outWidth)) / 2) * 2}:-2`);
    args.push("-frames:v", "1", "-pix_fmt", "rgb24", "-f", "image2pipe", "-c:v", "png", "pipe:1");
    const png = await runProcess(config.ffmpeg, args, FRAME_TIMEOUT_MS, out);
    if (png.code !== 0 || png.stdout.byteLength === 0) throw new Error(`ffmpeg could not encode the frame: ${png.stderr.trim().slice(-300)}`);
    return png.stdout;
  };

  /**
   * The grass of the 3D moment [from, to] measured from the clip's footage
   * (server/clip-grass.ts), as the render draws it; undefined when the clip
   * does not exist.
   */
  const grass = async (id: string, range: { from: number; to: number }): Promise<GrassLook | null | undefined> => {
    const found = await library.readEdit(id);
    if (found === null) return undefined;
    const input = library.videoPath(id);
    const info = await probeVideo(config.ffprobe, input);
    const trackingFile = library.trackingPath(id);
    return measureMomentGrass(
      {
        ffmpeg: config.ffmpeg,
        video: input,
        info,
        edit: found.edit,
        tracking: () =>
          readFile(trackingFile, "utf8").then(
            (text) => sliceTracking(JSON.parse(text) as ClipTracking, range.from, range.to),
            () => null,
          ),
        trackingStamp: await trackingStamp(trackingFile),
      },
      range,
    );
  };

  return { start, status, progress, cancel, frame, grass };
};

export type Renderer = ReturnType<typeof createRenderer>;
