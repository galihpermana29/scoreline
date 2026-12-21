/**
 * `npm run track:worker -- --server http://<server>:5188`: runs Track for
 * the self-hosted server on this machine (ticket scl-7rb.10,
 * server/track-remote.ts). It connects OUT to the server, waits for Track
 * jobs, downloads the clip video, measures it with the same tracker the
 * server runs (models from this checkout's `models/`, or
 * `SCORELINE_MODELS_DIR`), streams progress back and uploads the measured
 * tracking; the server stores it. The Clip library stays on the server.
 *
 * Ctrl-C stops it: a job in progress is reported failed (nothing is written
 * on the server) and can be run again on the server. The server URL may
 * also come from `SCORELINE_TRACK_SERVER`.
 */

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { modelsDirFrom } from "./clip-track.js";
import { startJobProcess } from "./job-process.js";
import { recorderConfigFrom } from "./recorder.js";
import type { RemoteTrackJob } from "./track-remote.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
/** A heartbeat (with the latest progress) at least this often; the server gives up after 30 s of silence. */
const HEARTBEAT_MS = 3_000;
/** Wait before polling again after the server could not be reached. */
const RETRY_MS = 3_000;

/** Each job's download and output live in `<tmp>/scoreline-track-worker/<pid>-<random>/`, removed when the job ends. */
const WORK_ROOT = join(tmpdir(), "scoreline-track-worker");

/** Removes the work folders of worker processes that no longer run (killed before they could clean up). */
const sweepWorkFolders = async (): Promise<void> => {
  const entries = await readdir(WORK_ROOT).catch(() => [] as string[]);
  for (const entry of entries) {
    const pid = Number.parseInt(entry.split("-")[0] ?? "", 10);
    let running = false;
    if (Number.isFinite(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        running = true;
      } catch {
        running = false;
      }
    }
    if (!running) await rm(join(WORK_ROOT, entry), { recursive: true, force: true });
  }
};

const log = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const usage = "usage: npm run track:worker -- --server http://<server>:5188   (or SCORELINE_TRACK_SERVER)";

const serverFrom = (args: string[]): URL | null => {
  const at = args.indexOf("--server");
  const raw = (at >= 0 ? args[at + 1] : undefined) ?? process.env["SCORELINE_TRACK_SERVER"] ?? "";
  try {
    const url = new URL(raw.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
};

const main = async (): Promise<number> => {
  const server = serverFrom(process.argv.slice(2));
  if (server === null) {
    console.error(usage);
    return 2;
  }
  const api = (path: string): string => new URL(path, server).toString();
  const recorder = recorderConfigFrom(process.env, REPO_ROOT);
  const modelsDir = modelsDirFrom(process.env, REPO_ROOT);
  const workerId = randomUUID().replace(/-/g, "");
  const name = hostname().replace(/\.local$/, "");

  let stopping = false;
  /** The running job's stop: kills the measure and reports the job failed. */
  let stopJob: ((reason: string) => Promise<void>) | null = null;
  let poll: AbortController | null = null;
  /** Tells the server this worker is gone, so the editor stops offering the Mac at once. */
  const bye = (): Promise<unknown> =>
    fetch(api("/api/track-worker/bye"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ worker: workerId, name }) }).catch(
      () => undefined,
    );
  const stop = (): void => {
    if (stopping) process.exit(130);
    stopping = true;
    log("stopping (Ctrl-C again to quit at once)");
    poll?.abort();
    const job = stopJob !== null ? stopJob("The Mac worker was stopped.") : Promise.resolve();
    void job.then(bye).finally(() => process.exit(130));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  const runJob = async (job: RemoteTrackJob): Promise<void> => {
    const range = job.range === null ? "the whole clip" : `${job.range.from.toFixed(2)}-${job.range.to.toFixed(2)} s`;
    const what = job.kind === "ballpass" ? "the ball pass" : "the tracking";
    log(job.kind === "ballpass" ? `job ${job.id}: ball pass of clip ${job.clipId}` : `job ${job.id}: Track clip ${job.clipId}, ${range}`);
    const started = Date.now();
    const jobApi = (action: string): string => api(`/api/track-worker/jobs/${job.id}/${action}`);
    await mkdir(WORK_ROOT, { recursive: true });
    const dir = await mkdtemp(join(WORK_ROOT, `${process.pid}-`));
    let latest = { progress: 0, stage: "downloading the clip" };
    let cancelled = false;
    let failedSent = false;
    let child: ReturnType<typeof startJobProcess<unknown>> | null = null;
    const download = new AbortController();

    const fail = async (message: string): Promise<void> => {
      if (failedSent) return;
      failedSent = true;
      await fetch(jobApi("failed"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message }) }).catch(() => undefined);
    };
    stopJob = async (reason) => {
      cancelled = true;
      download.abort();
      child?.kill();
      await fail(reason);
      // The process exits right after: the measure child is gone or going (it stops on the IPC disconnect too).
      await child?.result.catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    };

    // The heartbeat: the latest progress every few seconds; a cancel from the editor comes back here.
    const beat = async (): Promise<void> => {
      try {
        const response = await fetch(jobApi("progress"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(latest) });
        const body = (await response.json().catch(() => ({}))) as { cancelled?: boolean };
        if ((response.status === 410 || body.cancelled === true) && !cancelled) {
          log(`job ${job.id}: cancelled on the server`);
          cancelled = true;
          download.abort();
          child?.kill();
        }
      } catch {
        // The server is unreachable for a moment: the next beat tries again (it gives up after 30 s).
      }
    };
    const heartbeat = setInterval(() => void beat(), HEARTBEAT_MS);
    void beat();

    try {
      const video = join(dir, `${job.clipId}.mp4`);
      const response = await fetch(api(`/api/clips/${encodeURIComponent(job.clipId)}/video`), { signal: download.signal });
      if (!response.ok || response.body === null) throw new Error(`the server answered ${response.status} for the clip video`);
      await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), createWriteStream(video));
      if (cancelled) return;
      latest = { progress: 0, stage: "starting" };
      const output = join(dir, job.kind === "ballpass" ? "ballpass.json" : "tracking.json");
      const config = { ffmpeg: recorder.ffmpeg, ffprobe: recorder.ffprobe, modelsDir, libraryDir: dir };
      child = startJobProcess<unknown>(
        job.kind === "ballpass"
          ? { kind: "ballpass-measure", config, clipId: job.clipId, video, output }
          : { kind: "measure", config, clipId: job.clipId, video, edit: job.edit, range: job.range, output },
        (message) => {
          if (message.type === "progress") latest = { progress: message.progress, stage: message.stage };
        },
      );
      await child.result;
      if (cancelled) return;
      latest = { progress: 1, stage: `uploading ${what}` };
      const upload = await fetch(jobApi("result"), { method: "PUT", headers: { "content-type": "application/json" }, body: await readFile(output) });
      const answer = (await upload.json().catch(() => ({}))) as { message?: string };
      if (upload.status === 410) {
        log(`job ${job.id}: cancelled on the server before the upload landed`);
        return;
      }
      if (!upload.ok) throw new Error(`the server refused ${what}: ${answer.message ?? upload.status}`);
      log(`job ${job.id}: done in ${Math.round((Date.now() - started) / 100) / 10} s`);
    } catch (error) {
      if (cancelled) return;
      const message = error instanceof Error ? error.message : String(error);
      log(`job ${job.id}: failed: ${message}`);
      await fail(message);
    } finally {
      clearInterval(heartbeat);
      stopJob = null;
      await rm(dir, { recursive: true, force: true });
    }
  };

  await sweepWorkFolders();
  log(`Track worker ${name}: waiting for Track jobs from ${server.origin} (models in ${modelsDir})`);
  let reachable = true;
  while (!stopping) {
    poll = new AbortController();
    try {
      const response = await fetch(api("/api/track-worker/poll"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ worker: workerId, name }),
        signal: poll.signal,
      });
      if (!reachable) log(`connected to ${server.origin} again`);
      reachable = true;
      if (response.status === 204) continue;
      const body = (await response.json().catch(() => ({}))) as { job?: RemoteTrackJob; message?: string };
      if (response.ok && body.job !== undefined) await runJob(body.job);
      else {
        log(`the server answered ${response.status}: ${body.message ?? "no job"}`);
        await sleep(RETRY_MS);
      }
    } catch (error) {
      if (stopping) break;
      if (reachable) log(`cannot reach ${server.origin} (${error instanceof Error ? error.message : String(error)}); retrying every ${RETRY_MS / 1000} s`);
      reachable = false;
      await sleep(RETRY_MS);
    }
  }
  // Stopping: stop() reports the job, says goodbye and exits the process itself.
  await new Promise(() => undefined);
  return 0;
};

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`track worker failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
