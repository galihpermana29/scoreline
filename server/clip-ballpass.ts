/**
 * The ball pass job (ticket scl-7rb.21, docs/clip-ballpass-format.md): the
 * ball detector alone over the whole clip (server/tracking/ballpass.ts),
 * stored beside the clip as `<id>.ballpass.json` for the edited video's crop
 * frame to follow the ball. It runs like a Track: in a low-priority job
 * process on this server, or on the Mac worker (server/track-remote.ts),
 * one at a time across the library, re-runnable; the document is written as
 * a hidden part file and renamed into place.
 *
 * Routes (server/selfhost.ts): `POST /api/clips/<id>/ballpass` `{where}`
 * starts it, `GET` answers its status (and whether a Mac worker is
 * connected), `DELETE` stops it; `GET /api/clips/<id>/ballpass.json` serves
 * the document.
 */

import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BallPass } from "../shared/clip-format.js";
import { startJobProcess, type JobProcess } from "./job-process.js";
import type { TrackerConfig, TrackWhere } from "./clip-track.js";
import type { TrackWorkerHub } from "./track-remote.js";
import { measureBallPass } from "./tracking/ballpass.js";

export type BallPassStatus =
  | { state: "idle" }
  | { state: "running"; progress: number; stage: string; startedAt: string; where: TrackWhere }
  | { state: "done"; passedAt: string; sizeBytes: number; seconds: number | null; detected: number | null; frames: number | null }
  | { state: "failed"; message: string; finishedAt: string; where: TrackWhere };

export type BallPassStart =
  | { kind: "started"; status: BallPassStatus }
  | { kind: "busy"; status: BallPassStatus; clipId: string }
  | { kind: "no-clip" }
  | { kind: "no-worker" };

export type BallPassLibrary = {
  describe: (id: string) => Promise<unknown>;
  videoPath: (id: string) => string;
  ballPassPath: (id: string) => string;
};

export type BallPassResult = { seconds: number; frames: number; detected: number };

/** The hidden part file a ball pass stored by process `pid` writes before it is renamed into place. */
export const ballPassPartPath = (libraryDir: string, id: string, pid: number): string => join(libraryDir, `.${id}.ballpass.${pid}.part`);

/** Stores a measured ball pass as the clip's `<id>.ballpass.json`, whichever machine measured it. */
export const storeBallPass = async (config: TrackerConfig, library: BallPassLibrary, id: string, measured: BallPass): Promise<BallPassResult> => {
  const part = ballPassPartPath(config.libraryDir, id, process.pid);
  try {
    await writeFile(part, JSON.stringify(measured));
    await rename(part, library.ballPassPath(id));
  } catch (error) {
    await unlink(part).catch(() => undefined);
    throw error;
  }
  return { seconds: measured.analysis.seconds, frames: measured.analysis.frames, detected: measured.samples.filter((sample) => sample.source === "detected").length };
};

/** The ball pass of one clip here: measured, then stored (the job process's body). */
export const runBallPass = async (
  config: TrackerConfig,
  library: BallPassLibrary,
  id: string,
  hooks: { onProgress?: (progress: number, stage: string) => void; isCancelled?: () => boolean; log?: (line: string) => void } = {},
): Promise<BallPassResult> => {
  if ((await library.describe(id)) === null) throw new Error("No such clip.");
  const measured = await measureBallPass({ ffmpeg: config.ffmpeg, ffprobe: config.ffprobe, modelsDir: config.modelsDir, clipId: id, video: library.videoPath(id), ...hooks });
  return storeBallPass(config, library, id, measured);
};

type Job = { status: BallPassStatus; process: Pick<JobProcess<BallPassResult>, "result" | "kill" | "killed" | "pid"> | null };

export const createBallPassJobs = (config: TrackerConfig, library: BallPassLibrary, macWorkers: TrackWorkerHub | null) => {
  const jobs = new Map<string, Job>();
  const finished = new Map<string, BallPassResult>();

  const running = (): [string, Job] | null => {
    for (const entry of jobs) if (entry[1].status.state === "running") return entry;
    return null;
  };

  const status = async (id: string): Promise<BallPassStatus> => {
    const job = jobs.get(id);
    if (job !== undefined && job.status.state === "running") return job.status;
    const file = await stat(library.ballPassPath(id)).catch(() => null);
    if (job !== undefined && job.status.state === "failed" && (file === null || Date.parse(job.status.finishedAt) > file.mtimeMs)) return job.status;
    if (file !== null && file.isFile()) {
      // After a restart (or for a pass stored by another process) the numbers come from the document itself.
      const last =
        finished.get(id) ??
        (await readFile(library.ballPassPath(id), "utf8")
          .then((text) => {
            const pass = JSON.parse(text) as BallPass;
            return { seconds: pass.analysis.seconds, frames: pass.analysis.frames, detected: pass.samples.filter((sample) => sample.source === "detected").length };
          })
          .catch(() => undefined));
      return { state: "done", passedAt: file.mtime.toISOString(), sizeBytes: file.size, seconds: last?.seconds ?? null, detected: last?.detected ?? null, frames: last?.frames ?? null };
    }
    return { state: "idle" };
  };

  const macWorker = () => macWorkers?.presence() ?? { connected: false, name: null };

  const start = async (id: string, where: TrackWhere = "server"): Promise<BallPassStart> => {
    const busy = running();
    if (busy !== null) return { kind: "busy", status: busy[1].status, clipId: busy[0] };
    if (where === "mac" && (macWorkers === null || !macWorkers.presence().connected)) return { kind: "no-worker" };
    if ((await library.describe(id)) === null) return { kind: "no-clip" };
    const raced = running();
    if (raced !== null) return { kind: "busy", status: raced[1].status, clipId: raced[0] };
    const startedAt = new Date().toISOString();
    const job: Job = { status: { state: "running", progress: 0, stage: "starting", startedAt, where }, process: null };
    jobs.set(id, job);
    const progress = (value: number, stage: string): void => {
      if (job.status.state === "running") job.status = { state: "running", progress: Math.round(value * 1000) / 1000, stage, startedAt, where };
    };
    const child =
      where === "mac" && macWorkers !== null
        ? macWorkers.dispatch<BallPassResult, BallPass>({ kind: "ballpass", clipId: id, range: null, edit: null }, progress, (measured) => storeBallPass(config, library, id, measured))
        : startJobProcess<BallPassResult>({ kind: "ballpass", config, id }, (message) => {
            if (message.type === "progress") progress(message.progress, message.stage);
          });
    job.process = child;
    child.result.then(
      (result) => {
        if (jobs.get(id) !== job) return;
        finished.set(id, result);
        console.log(`${new Date().toISOString()} ball pass of ${id} on the ${where === "mac" ? "Mac" : "server"}: ${result.frames} frames in ${result.seconds}s, ball in ${result.detected}`);
        jobs.delete(id);
      },
      async (error: unknown) => {
        if (child.pid !== undefined) await unlink(ballPassPartPath(config.libraryDir, id, child.pid)).catch(() => undefined);
        if (child.killed || jobs.get(id) !== job) {
          if (jobs.get(id) === job) jobs.delete(id);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`${new Date().toISOString()} ball pass failed for ${id}: ${message}`);
        job.status = { state: "failed", message, finishedAt: new Date().toISOString(), where };
      },
    );
    return { kind: "started", status: job.status };
  };

  const cancel = (id: string): void => {
    jobs.get(id)?.process?.kill();
    finished.delete(id);
  };

  return { start, status, cancel, macWorker };
};

export type BallPassJobs = ReturnType<typeof createBallPassJobs>;
