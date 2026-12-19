/**
 * The tracking job (ticket scl-99s.1, docs/clip-tracking-format.md): turns
 * a clip of the Clip library into `<id>.tracking.json` with
 * server/tracking/pipeline.ts. Run from the self-hosted server
 * (`POST/GET /api/clips/<id>/track`) or the CLI (`npm run clip:track`).
 *
 * A run can cover the whole clip or one stretch (a 3D moment plus a second
 * each side, ticket scl-99s.2): a stretch is merged into the clip's
 * existing tracking (server/tracking/merge.ts), replacing what was measured
 * there before and keeping the rest.
 *
 * One tracking at a time across the whole library: it keeps every CPU core
 * (or the Apple Neural Engine) busy for minutes, and two at once would
 * only both be slower. The web server runs each one in its own
 * low-priority job process (server/job-process.ts, ticket scl-eyt.1) and
 * keeps only the job state, in memory; the finished document lands on disk
 * (written as a hidden part file, renamed when done).
 */

import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ClipEdit } from "../shared/clip-edit.js";
import type { ClipTracking } from "../shared/clip-tracking.js";
import { mergeTracking } from "./tracking/merge.js";
import { startJobProcess, type JobProcess } from "./job-process.js";
import { trackClip } from "./tracking/pipeline.js";

/** A stretch of source seconds to track; the whole clip when absent. */
export type TrackRange = { from: number; to: number };

/** Seconds tracked beyond each side of a 3D moment. */
export const MOMENT_MARGIN = 1;

export type TrackStatus =
  | { state: "idle" }
  | { state: "running"; progress: number; stage: string; startedAt: string; range: TrackRange | null }
  | {
      state: "done";
      trackedAt: string;
      sizeBytes: number;
      /** Wall-clock seconds and analysed frames per second of the last run in this process (null after a restart). */
      seconds: number | null;
      framesPerSecond: number | null;
      /** The clip edit changed after the tracking: its calibrations may differ. */
      stale: boolean;
      /** The stretches tracked (source seconds); null = the whole clip. */
      ranges: TrackRange[] | null;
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

type Job = { status: TrackStatus; process: JobProcess<TrackResult> | null };

/**
 * Tracks one clip to its tracking document: the shared body of the job and
 * the CLI. Returns the run's seconds and frames per second.
 */
export type TrackResult = { seconds: number; framesPerSecond: number; frames: number; tracks: number; ballFrames: number; cuts: number[] };

/** The hidden part file a tracking run in process `pid` writes before it is renamed into place. */
export const trackingPartPath = (libraryDir: string, id: string, pid: number): string => join(libraryDir, `.${id}.tracking.${pid}.part`);

export const runTracking = async (
  config: TrackerConfig,
  library: TrackLibrary,
  id: string,
  hooks: {
    onProgress?: (progress: number, stage: string) => void;
    isCancelled?: () => boolean;
    log?: (line: string) => void;
    limitSeconds?: number;
    /** Track this stretch only and merge it into the clip's tracking. */
    range?: TrackRange;
  } = {},
): Promise<TrackResult> => {
  const found = await library.readEdit(id);
  if (found === null) throw new Error("No such clip.");
  const part = trackingPartPath(config.libraryDir, id, process.pid);
  try {
    const measured = await trackClip({
      ffmpeg: config.ffmpeg,
      ffprobe: config.ffprobe,
      modelsDir: config.modelsDir,
      clipId: id,
      video: library.videoPath(id),
      edit: found.saved ? found.edit : null,
      ...hooks,
    });
    let tracking = measured;
    if (hooks.range !== undefined) {
      const old = await readFile(library.trackingPath(id), "utf8").then(
        (text) => JSON.parse(text) as ClipTracking,
        () => null,
      );
      tracking = mergeTracking(old, measured);
    }
    await writeFile(part, JSON.stringify(tracking));
    await rename(part, library.trackingPath(id));
    return {
      seconds: measured.analysis.seconds,
      framesPerSecond: measured.analysis.framesPerSecond,
      frames: measured.analysis.frames,
      tracks: measured.tracks.length,
      ballFrames: measured.ball.samples.filter((sample) => sample.source === "detected").length,
      cuts: measured.cuts,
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
      const ranges = await readFile(library.trackingPath(id), "utf8").then(
        (text) => (JSON.parse(text) as ClipTracking).ranges ?? null,
        () => null,
      );
      return {
        state: "done",
        trackedAt: file.mtime.toISOString(),
        sizeBytes: file.size,
        seconds: last?.seconds ?? null,
        framesPerSecond: last?.framesPerSecond ?? null,
        stale: edit !== null && edit.mtimeMs > file.mtimeMs,
        ranges,
      };
    }
    return { state: "idle" };
  };

  const start = async (id: string, range?: TrackRange): Promise<TrackStart> => {
    const busy = running();
    if (busy !== null) return { kind: "busy", status: busy[1].status, clipId: busy[0] };
    if ((await library.readEdit(id)) === null) return { kind: "no-clip" };
    const raced = running();
    if (raced !== null) return { kind: "busy", status: raced[1].status, clipId: raced[0] };
    const startedAt = new Date().toISOString();
    const job: Job = { status: { state: "running", progress: 0, stage: "starting", startedAt, range: range ?? null }, process: null };
    jobs.set(id, job);
    const child = startJobProcess<TrackResult>({ kind: "track", config, id, range: range ?? null }, (message) => {
      if (message.type === "progress" && job.status.state === "running") {
        job.status = { state: "running", progress: Math.round(message.progress * 1000) / 1000, stage: message.stage, startedAt, range: range ?? null };
      }
    });
    job.process = child;
    child.result.then(
      (result) => {
        if (jobs.get(id) !== job) return;
        finished.set(id, { seconds: result.seconds, framesPerSecond: result.framesPerSecond });
        console.log(
          `${new Date().toISOString()} tracked ${id}: ${result.frames} frames in ${result.seconds}s (${result.framesPerSecond} fps), ${result.tracks} tracks, ball in ${result.ballFrames} frames, cuts ${result.cuts.join(", ") || "none"}`,
        );
        jobs.delete(id);
      },
      async (error: unknown) => {
        // A killed process cannot clean up after itself: its part file goes here.
        if (child.pid !== undefined) await unlink(trackingPartPath(config.libraryDir, id, child.pid)).catch(() => undefined);
        if (child.killed || jobs.get(id) !== job) {
          if (jobs.get(id) === job) jobs.delete(id);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`${new Date().toISOString()} tracking failed for ${id}: ${message}`);
        job.status = { state: "failed", message, finishedAt: new Date().toISOString() };
      },
    );
    return { kind: "started", status: job.status };
  };

  /** Stops a running tracking of the clip (it is being deleted, or the director gave up): its job process is killed. */
  const cancel = (id: string): void => {
    const job = jobs.get(id);
    // The job stays listed (and blocks another tracking) until its process has exited.
    job?.process?.kill();
    finished.delete(id);
  };
  return { start, status, cancel };
};

export type TrackingJobs = ReturnType<typeof createTrackingJobs>;

/** Where the ONNX models live: `SCORELINE_MODELS_DIR`, else `<repo>/models` (gitignored). */
export const modelsDirFrom = (env: Record<string, string | undefined>, repoRoot: string): string =>
  (env["SCORELINE_MODELS_DIR"] ?? "").trim() || join(repoRoot, "models");
