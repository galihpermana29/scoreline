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
import type { Scene3d } from "../shared/clip-scene3d.js";
import type { ClipTracking } from "../shared/clip-tracking.js";
import { mergeTracking } from "./tracking/merge.js";
import { startJobProcess, type JobProcess } from "./job-process.js";
import type { TrackWorkerHub } from "./track-remote.js";
import { trackClip } from "./tracking/pipeline.js";

/** A stretch of source seconds to track; the whole clip when absent. */
export type TrackRange = { from: number; to: number };


/** Where a Track runs: in a job process on this server, or on the Mac worker (server/track-remote.ts). */
export type TrackWhere = "server" | "mac";

export type TrackStatus =
  | { state: "idle" }
  | { state: "running"; progress: number; stage: string; startedAt: string; range: TrackRange | null; where: TrackWhere }
  | {
      state: "done";
      trackedAt: string;
      sizeBytes: number;
      /** Wall-clock seconds and analysed frames per second of the last run in this process (null after a restart). */
      seconds: number | null;
      framesPerSecond: number | null;
      /** The stretches tracked (source seconds); null = the whole clip. */
      ranges: TrackRange[] | null;
    }
  | { state: "failed"; message: string; finishedAt: string; where: TrackWhere };

/** How a job ended, once nothing of it runs any more. */
export type JobEnd = { ok: true } | { ok: false; message: string };

export type TrackStart =
  | { kind: "started"; status: TrackStatus; finished: Promise<JobEnd> }
  | { kind: "busy"; status: TrackStatus; clipId: string }
  | { kind: "no-clip" }
  /** "mac" was asked for while no Mac worker is connected. */
  | { kind: "no-worker" };

export type TrackLibrary = {
  readEdit: (id: string) => Promise<{ edit: ClipEdit; saved: boolean } | null>;
  /** The clip's 3D scene, so tracking again keeps the players it names. */
  readScene3d: (id: string) => Promise<{ scene: Scene3d } | null>;
  videoPath: (id: string) => string;
  trackingPath: (id: string) => string;
};

export type TrackerConfig = { ffmpeg: string; ffprobe: string; modelsDir: string; libraryDir: string };

/** A run's snapshot (server/clip-run.ts): the Track reads its clip edit there and stores the result there, not in the live clip. */
export type TrackScope = { library: TrackLibrary; libraryDir: string };

type Job = { status: TrackStatus; process: Pick<JobProcess<TrackResult>, "result" | "kill" | "killed" | "pid"> | null };

/**
 * Tracks one clip to its tracking document: the shared body of the job and
 * the CLI. Returns the run's seconds and frames per second.
 */
export type TrackResult = { seconds: number; framesPerSecond: number; frames: number; tracks: number; ballFrames: number; cuts: number[] };

/** The hidden part file a tracking run in process `pid` writes before it is renamed into place. */
export const trackingPartPath = (libraryDir: string, id: string, pid: number): string => join(libraryDir, `.${id}.tracking.${pid}.part`);

/**
 * Stores a measured tracking as the clip's `<id>.tracking.json`, exactly as
 * every Track does whichever machine measured it: it is merged into the
 * clip's existing tracking, where every player it can match keeps their
 * track id, the document is written as a hidden part file and renamed into
 * place, so a reader never sees half a document.
 */
export const storeTracking = async (
  config: TrackerConfig,
  library: TrackLibrary,
  id: string,
  measured: ClipTracking,
): Promise<TrackResult> => {
  const part = trackingPartPath(config.libraryDir, id, process.pid);
  try {
    const old = await readFile(library.trackingPath(id), "utf8").then(
      (text) => JSON.parse(text) as ClipTracking,
      () => null,
    );
    const tracking = mergeTracking(old, measured, (await library.readScene3d(id))?.scene.moments ?? []);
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
  const measured = await trackClip({
    ffmpeg: config.ffmpeg,
    ffprobe: config.ffprobe,
    modelsDir: config.modelsDir,
    clipId: id,
    video: library.videoPath(id),
    edit: found.saved ? found.edit : null,
    ...hooks,
  });
  return storeTracking(config, library, id, measured);
};

export const createTrackingJobs = (config: TrackerConfig, library: TrackLibrary, macWorkers: TrackWorkerHub | null = null) => {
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
        ranges,
      };
    }
    return { state: "idle" };
  };

  /** Whether a Mac worker is connected right now (the editor offers "Run on: Mac" only then). */
  const macWorker = () => macWorkers?.presence() ?? { connected: false, name: null };

  const start = async (id: string, range?: TrackRange, where: TrackWhere = "server", scope: TrackScope | null = null): Promise<TrackStart> => {
    const source = scope?.library ?? library;
    const jobConfig = scope === null ? config : { ...config, libraryDir: scope.libraryDir };
    const busy = running();
    if (busy !== null) return { kind: "busy", status: busy[1].status, clipId: busy[0] };
    if (where === "mac" && (macWorkers === null || !macWorkers.presence().connected)) return { kind: "no-worker" };
    const found = await source.readEdit(id);
    if (found === null) return { kind: "no-clip" };
    const raced = running();
    if (raced !== null) return { kind: "busy", status: raced[1].status, clipId: raced[0] };
    const startedAt = new Date().toISOString();
    const job: Job = { status: { state: "running", progress: 0, stage: "starting", startedAt, range: range ?? null, where }, process: null };
    jobs.set(id, job);
    const progress = (value: number, stage: string): void => {
      if (job.status.state === "running") {
        job.status = { state: "running", progress: Math.round(value * 1000) / 1000, stage, startedAt, range: range ?? null, where };
      }
    };
    const child =
      where === "mac" && macWorkers !== null
        ? macWorkers.dispatch<TrackResult>({ kind: "track", clipId: id, range: range ?? null, edit: found.saved ? found.edit : null }, progress, (measured) =>
            storeTracking(jobConfig, source, id, measured),
          )
        : startJobProcess<TrackResult>({ kind: "track", config: jobConfig, id, range: range ?? null }, (message) => {
            if (message.type === "progress") progress(message.progress, message.stage);
          });
    job.process = child;
    const ended = child.result.then(
      (result): JobEnd => {
        if (jobs.get(id) !== job) return { ok: true };
        finished.set(id, { seconds: result.seconds, framesPerSecond: result.framesPerSecond });
        console.log(
          `${new Date().toISOString()} tracked ${id} on the ${where === "mac" ? "Mac" : "server"}: ${result.frames} frames in ${result.seconds}s (${result.framesPerSecond} fps), ${result.tracks} tracks, ball in ${result.ballFrames} frames, cuts ${result.cuts.join(", ") || "none"}`,
        );
        jobs.delete(id);
        return { ok: true };
      },
      async (error: unknown): Promise<JobEnd> => {
        // A killed process cannot clean up after itself: its part file goes here.
        if (child.pid !== undefined) await unlink(trackingPartPath(jobConfig.libraryDir, id, child.pid)).catch(() => undefined);
        if (child.killed || jobs.get(id) !== job) {
          if (jobs.get(id) === job) jobs.delete(id);
          return { ok: false, message: "Tracking was stopped." };
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`${new Date().toISOString()} tracking failed for ${id}: ${message}`);
        job.status = { state: "failed", message, finishedAt: new Date().toISOString(), where };
        return { ok: false, message };
      },
    );
    return { kind: "started", status: job.status, finished: ended };
  };

  /** Stops a running tracking of the clip (it is being deleted, or the director gave up): its job process is killed. */
  const cancel = (id: string): void => {
    const job = jobs.get(id);
    // The job stays listed (and blocks another tracking) until its process has exited.
    job?.process?.kill();
    finished.delete(id);
  };
  /** The clip's Track while it runs, else null. */
  const active = (id: string): Extract<TrackStatus, { state: "running" }> | null => {
    const now = jobs.get(id)?.status;
    return now?.state === "running" ? now : null;
  };
  return { start, status, active, cancel, macWorker };
};

export type TrackingJobs = ReturnType<typeof createTrackingJobs>;

/** Where the ONNX models live: `SCORELINE_MODELS_DIR`, else `<repo>/models` (gitignored). */
export const modelsDirFrom = (env: Record<string, string | undefined>, repoRoot: string): string =>
  (env["SCORELINE_MODELS_DIR"] ?? "").trim() || join(repoRoot, "models");
