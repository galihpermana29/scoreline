/**
 * Heavy clip jobs in their own processes (ticket scl-eyt.1): Track, the
 * edited-video render and an import's conversion (ticket scl-7rb.23) each run in a child Node process (server/job-worker.ts)
 * at a lower CPU priority, so the web server only starts them, relays their
 * progress and kills them when asked.
 *
 * Why: run inside the web server, Track's JavaScript stages (tiling, NMS, the
 * tracker, the camera solve) held its one event loop, and on the home server
 * every request waited behind them (`/api/config` took ~1 s instead of a few
 * ms with the CPU not even full). In a child they hold only the child's loop,
 * and the niceness keeps them behind the web server and live streams when
 * the CPU does fill up.
 *
 * - Priority: the child starts under `nice -n <SCORELINE_JOB_NICE>` (default
 *   10), so every thread it ever creates (libuv, V8, onnxruntime) and every
 *   process it spawns (ffmpeg, Chromium) inherits it. Linux niceness is per
 *   thread, so lowering the pid after the start would leave the threads the
 *   runtime already made at full priority; `os.setPriority` is only the
 *   fallback when no `nice` binary exists.
 * - Progress and the outcome come back over the IPC channel; the child's
 *   own log lines go straight to the server's stdout/stderr.
 * - Kill: SIGTERM first, which the child turns into its own cancel (it stops
 *   ffmpeg and closes Chromium itself), then SIGKILL to its whole process
 *   group after a grace period. The child is the leader of its own group
 *   (`detached`), so ffmpeg goes with it.
 * - The child exits by itself when the IPC channel closes (the web server
 *   died), so no job outlives its server.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import type { ClipEdit } from "../shared/clip-edit.js";
import type { RendererConfig, RenderSettings } from "./clip-render.js";
import type { TrackerConfig, TrackRange } from "./clip-track.js";
import type { ImportConfig, ImportRequestBody } from "./clip-import-job.js";

/** What the web server asks a job process to do. */
export type JobRequest =
  | { kind: "track"; config: TrackerConfig; id: string; range: TrackRange | null }
  | { kind: "render"; config: RendererConfig; id: string; settings: RenderSettings }
  /**
   * The Mac worker's Track (server/track-worker-cli.ts): measures a downloaded clip video and writes
   * the measured tracking (not merged) to `output`; the server stores it.
   */
  | { kind: "measure"; config: TrackerConfig; clipId: string; video: string; edit: ClipEdit | null; range: TrackRange | null; output: string }
  /** The ball pass over a clip of the library (server/clip-ballpass.ts, ticket scl-7rb.21), stored beside it. */
  | { kind: "ballpass"; config: TrackerConfig; id: string }
  /** The Mac worker's ball pass over a downloaded clip video, written to `output`; the server stores it. */
  | { kind: "ballpass-measure"; config: TrackerConfig; clipId: string; video: string; output: string }
  /** An uploaded video file made into a Clip package (server/clip-import-job.ts, ticket scl-7rb.23). */
  | { kind: "import"; config: ImportConfig; upload: ImportRequestBody };

/** What a job process reports back. */
export type JobMessage =
  | { type: "progress"; progress: number; stage: string }
  | { type: "done"; result: unknown }
  | { type: "failed"; message: string };

export type JobProcess<T> = {
  /** The job's result; rejects with its error, or when the process died or was killed. */
  result: Promise<T>;
  /** Stops the job (SIGTERM, then SIGKILL to its process group). */
  kill: () => void;
  /** Whether kill() was called. */
  readonly killed: boolean;
  /** The process id (undefined only when the spawn itself failed). */
  pid: number | undefined;
};

const WORKER = fileURLToPath(new URL("./job-worker.js", import.meta.url));
const KILL_GRACE_MS = 5_000;
const DEFAULT_NICE = 10;
const NICE_PATHS = ["/usr/bin/nice", "/bin/nice"];

/** The niceness of job processes: `SCORELINE_JOB_NICE` (0..19), default 10. */
export const jobNiceFrom = (env: Record<string, string | undefined>): number => {
  const raw = (env["SCORELINE_JOB_NICE"] ?? "").trim();
  const value = raw === "" ? DEFAULT_NICE : Number.parseInt(raw, 10);
  return Number.isFinite(value) ? Math.min(19, Math.max(0, value)) : DEFAULT_NICE;
};

/** Starts a job in its own low-priority process; `onMessage` sees its progress messages. */
export const startJobProcess = <T>(request: JobRequest, onMessage: (message: JobMessage) => void): JobProcess<T> => {
  const niceness = jobNiceFrom(process.env);
  const nice = niceness > 0 ? NICE_PATHS.find((path) => existsSync(path)) : undefined;
  const command = nice ?? process.execPath;
  const args = nice !== undefined ? ["-n", String(niceness), process.execPath, WORKER] : [WORKER];
  const child: ChildProcess = spawn(command, args, { stdio: ["ignore", "inherit", "inherit", "ipc"], detached: true });
  if (nice === undefined && niceness > 0 && child.pid !== undefined) {
    try {
      setPriority(child.pid, niceness);
    } catch {
      // Best effort: without nice the job still runs, only at the server's priority.
    }
  }
  let killed = false;
  let exited = false;
  let outcome: { ok: true; result: T } | { ok: false; message: string } | null = null;

  const result = new Promise<T>((resolve, reject) => {
    child.on("message", (raw) => {
      const message = raw as JobMessage;
      if (message.type === "done") outcome = { ok: true, result: message.result as T };
      else if (message.type === "failed") outcome = { ok: false, message: message.message };
      else onMessage(message);
    });
    child.once("error", (error) => {
      exited = true;
      reject(error);
    });
    child.once("exit", (code, signal) => {
      exited = true;
      if (killed) reject(new Error("cancelled"));
      else if (outcome?.ok === true) resolve(outcome.result);
      else if (outcome?.ok === false) reject(new Error(outcome.message));
      else reject(new Error(`The job process stopped unexpectedly (${signal ?? `exit ${code}`}).`));
    });
  });

  const kill = (): void => {
    if (killed) return;
    killed = true;
    if (exited) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (exited || child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, KILL_GRACE_MS);
    timer.unref();
  };

  child.send(request);
  return {
    result,
    kill,
    get killed() {
      return killed;
    },
    pid: child.pid,
  };
};
