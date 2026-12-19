/**
 * The tracking job (ticket scl-99s.1, docs/clip-tracking-format.md): turns
 * a clip of the Clip library into `<id>.tracking.json` with
 * server/tracking/pipeline.ts. Run from the self-hosted server
 * (`POST/GET /api/clips/<id>/track`) or the CLI (`npm run clip:track`).
 *
 * One tracking at a time across the whole library: it keeps every CPU core
 * (or the Apple Neural Engine) busy for minutes, and two at once would
 * only both be slower. The job state lives in memory; the finished
 * document on disk (written as a hidden part file, renamed when done).
 */

import { rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ClipEdit } from "../shared/clip-edit.js";
import { trackClip } from "./tracking/pipeline.js";

export type TrackStatus =
  | { state: "idle" }
  | { state: "running"; progress: number; stage: string; startedAt: string }
  | {
      state: "done";
      trackedAt: string;
      sizeBytes: number;
      /** Wall-clock seconds and analysed frames per second of the last run in this process (null after a restart). */
      seconds: number | null;
      framesPerSecond: number | null;
      /** The clip edit changed after the tracking: its calibrations may differ. */
      stale: boolean;
    }
  | { state: "failed"; message: string; finishedAt: string };

export type TrackStart = { kind: "started"; status: TrackStatus } | { kind: "busy"; status: TrackStatus; clipId: string } | { kind: "no-clip" };

export type TrackLibrary = {
  readEdit: (id: string) => Promise<{ edit: ClipEdit; saved: boolean } | null>;
  videoPath: (id: string) => string;
  editPath: (id: string) => string;
  trackingPath: (id: string) => string;
};

export type TrackerConfig = { ffmpeg: string; ffprobe: string; modelsDir: string; libraryDir: string };

type Job = { status: TrackStatus; cancelled: boolean };

/**
 * Tracks one clip to its tracking document: the shared body of the job and
 * the CLI. Returns the run's seconds and frames per second.
 */
export const runTracking = async (
  config: TrackerConfig,
  library: TrackLibrary,
  id: string,
  hooks: {
    onProgress?: (progress: number, stage: string) => void;
    isCancelled?: () => boolean;
    log?: (line: string) => void;
    limitSeconds?: number;
  } = {},
): Promise<{ seconds: number; framesPerSecond: number; frames: number; tracks: number; ballFrames: number; cuts: number[] }> => {
  const found = await library.readEdit(id);
  if (found === null) throw new Error("No such clip.");
  const part = join(config.libraryDir, `.${id}.tracking.${process.pid}.part`);
  try {
    const tracking = await trackClip({
      ffmpeg: config.ffmpeg,
      ffprobe: config.ffprobe,
      modelsDir: config.modelsDir,
      clipId: id,
      video: library.videoPath(id),
      edit: found.saved ? found.edit : null,
      ...hooks,
    });
    await writeFile(part, JSON.stringify(tracking));
    await rename(part, library.trackingPath(id));
    return {
      seconds: tracking.analysis.seconds,
      framesPerSecond: tracking.analysis.framesPerSecond,
      frames: tracking.analysis.frames,
      tracks: tracking.tracks.length,
      ballFrames: tracking.ball.samples.filter((sample) => sample.source === "detected").length,
      cuts: tracking.cuts,
    };
  } catch (error) {
    await unlink(part).catch(() => undefined);
    throw error;
  }
};

export const createTrackingJobs = (config: TrackerConfig, library: TrackLibrary) => {
  const jobs = new Map<string, Job>();
  const finished = new Map<string, { seconds: number; framesPerSecond: number }>();

  const running = (): [string, Job] | null => {
    for (const entry of jobs) if (entry[1].status.state === "running") return entry;
    return null;
  };

  const status = async (id: string): Promise<TrackStatus> => {
    const job = jobs.get(id);
    if (job !== undefined && job.status.state === "running") return job.status;
    const file = await stat(library.trackingPath(id)).catch(() => null);
    if (job !== undefined && job.status.state === "failed" && (file === null || Date.parse(job.status.finishedAt) > file.mtimeMs)) return job.status;
    if (file !== null && file.isFile()) {
      const edit = await stat(library.editPath(id)).catch(() => null);
      const last = finished.get(id);
      return {
        state: "done",
        trackedAt: file.mtime.toISOString(),
        sizeBytes: file.size,
        seconds: last?.seconds ?? null,
        framesPerSecond: last?.framesPerSecond ?? null,
        stale: edit !== null && edit.mtimeMs > file.mtimeMs,
      };
    }
    return { state: "idle" };
  };

  const start = async (id: string): Promise<TrackStart> => {
    const busy = running();
    if (busy !== null) return { kind: "busy", status: busy[1].status, clipId: busy[0] };
    if ((await library.readEdit(id)) === null) return { kind: "no-clip" };
    const raced = running();
    if (raced !== null) return { kind: "busy", status: raced[1].status, clipId: raced[0] };
    const job: Job = { status: { state: "running", progress: 0, stage: "starting", startedAt: new Date().toISOString() }, cancelled: false };
    jobs.set(id, job);
    const startedAt = (job.status as { startedAt: string }).startedAt;
    void runTracking(config, library, id, {
      onProgress: (progress, stage) => {
        if (job.status.state === "running") job.status = { state: "running", progress: Math.round(progress * 1000) / 1000, stage, startedAt };
      },
      isCancelled: () => job.cancelled,
      log: (line) => console.log(`${new Date().toISOString()} track ${id}: ${line}`),
    }).then(
      (result) => {
        finished.set(id, { seconds: result.seconds, framesPerSecond: result.framesPerSecond });
        console.log(
          `${new Date().toISOString()} tracked ${id}: ${result.frames} frames in ${result.seconds}s (${result.framesPerSecond} fps), ${result.tracks} tracks, ball in ${result.ballFrames} frames, cuts ${result.cuts.join(", ") || "none"}`,
        );
        jobs.delete(id);
      },
      (error: unknown) => {
        if (job.cancelled) {
          jobs.delete(id);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`${new Date().toISOString()} tracking failed for ${id}: ${message}`);
        job.status = { state: "failed", message, finishedAt: new Date().toISOString() };
      },
    );
    return { kind: "started", status: job.status };
  };

  /** Stops a running tracking of the clip (it is being deleted). */
  const cancel = (id: string): void => {
    const job = jobs.get(id);
    if (job !== undefined) job.cancelled = true;
    finished.delete(id);
  };

  return { start, status, cancel };
};

export type TrackingJobs = ReturnType<typeof createTrackingJobs>;

/** Where the ONNX models live: `SCORELINE_MODELS_DIR`, else `<repo>/models` (gitignored). */
export const modelsDirFrom = (env: Record<string, string | undefined>, repoRoot: string): string =>
  (env["SCORELINE_MODELS_DIR"] ?? "").trim() || join(repoRoot, "models");
