/**
 * The grass of a 3D moment, measured from the clip's footage (ticket
 * scl-7rb.2, shared/clip-grass.ts): the frames at the moment's two
 * cross-fades - where the footage and the 3D are seen together - are
 * decoded the way the render decodes them (the clip's own YUV matrix), and
 * each is read through the broadcast camera the 3D starts or ends on
 * (`broadcastAt`, the same camera the cross-fade lines up). A frame
 * without a believable camera still gives its colour, just no stripes.
 *
 * Results are cached in memory per clip, moment, calibration and tracking
 * (one ffmpeg call per frame, so a miss costs a fraction of a second); the
 * edited-video render and the editor's `GET /api/clips/<id>/grass` read the
 * same function, so they draw the same grass.
 */

import { stat } from "node:fs/promises";
import { pitchToWorld, projectPoint } from "../shared/clip-camera3d.js";
import type { ClipEdit } from "../shared/clip-edit.js";
import { measureGrass, type GrassFrame, type GrassLook } from "../shared/clip-grass.js";
import { broadcastAt } from "../shared/clip-scene3d-state.js";
import type { ClipTracking } from "../shared/clip-tracking.js";
import { runProcess } from "./recorder.js";

/** The width frames are scaled to before sampling: plenty for 0.5 m cells, a quarter of the work of 720p. */
const SAMPLE_WIDTH = 640;
const FRAME_TIMEOUT_MS = 30_000;
const CACHE_SIZE = 64;

export type GrassSource = {
  ffmpeg: string;
  video: string;
  /** The clip's picture size and YUV matrix (server/clip-render.ts `probeVideo`). */
  info: { width: number; height: number; matrix: "bt709" | "bt601" };
  edit: Pick<ClipEdit, "camera" | "pitch" | "pitches" | "items" | "time">;
  /** Loads the clip's tracking (or a slice of it around the moment); null when never tracked. Only called on a cache miss. */
  tracking: () => Promise<ClipTracking | null>;
  /** Changes whenever the tracking file does (its mtime), for the cache. */
  trackingStamp: string;
};

const cache = new Map<string, GrassLook | null>();

const decode = async (source: GrassSource, at: number): Promise<{ pixels: Buffer; width: number; height: number } | null> => {
  const width = Math.min(SAMPLE_WIDTH, source.info.width);
  const height = Math.max(2, Math.round((width * source.info.height) / source.info.width / 2) * 2);
  const result = await runProcess(
    source.ffmpeg,
    [
      "-hide_banner", "-loglevel", "error", "-ss", Math.max(0, at).toFixed(6), "-i", source.video, "-frames:v", "1", "-an",
      "-vf", `scale=${width}:${height}:in_color_matrix=${source.info.matrix}:in_range=tv:flags=area`, "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1",
    ],
    FRAME_TIMEOUT_MS,
  );
  if (result.code !== 0 || result.stdout.byteLength < width * height * 3) return null;
  return { pixels: result.stdout, width, height };
};

/** The measured grass of the 3D moment [from, to] (source seconds); null when its frames show too little grass. */
export const measureMomentGrass = async (source: GrassSource, range: { from: number; to: number }): Promise<GrassLook | null> => {
  const key = JSON.stringify([source.video, range.from, range.to, source.edit.camera ?? null, source.edit.pitch ?? null, source.edit.pitches ?? null, source.trackingStamp]);
  if (cache.has(key)) return cache.get(key)!;
  const aspect = source.info.width / source.info.height;
  const input = { range, tracking: await source.tracking(), edit: source.edit, aspect, fps: 25, insetLabel: "" };
  const frames: GrassFrame[] = [];
  // The moment's last instant can sit on the clip's very last frame: read a frame earlier there.
  for (const at of [range.from, Math.max(range.from, range.to - 0.04)]) {
    const decoded = await decode(source, at);
    if (decoded === null) continue;
    const pose = broadcastAt(input, at);
    frames.push({
      pixels: decoded.pixels,
      width: decoded.width,
      height: decoded.height,
      channels: 3,
      project: pose === null ? null : (point) => projectPoint(pose, aspect, pitchToWorld(point)),
    });
  }
  const look = measureGrass(frames);
  cache.set(key, look);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return look;
};

/** The tracking file's cache stamp: its modification time, or "none". */
export const trackingStamp = async (file: string): Promise<string> =>
  stat(file).then(
    (info) => String(info.mtimeMs),
    () => "none",
  );
