/**
 * Track on the Mac (ticket scl-7rb.10): the server keeps the only Clip
 * library, and a worker started on a faster machine on the LAN
 * (`npm run track:worker -- --server http://<server>:5188`,
 * server/track-worker-cli.ts) connects OUT to it and takes Track jobs. The
 * server never needs the worker's address.
 *
 * The worker's routes, all under `/api/track-worker/` (LAN only, like the
 * rest of the adapter):
 *
 * - `POST poll` `{worker, name}`: the worker waits for a job (held up to
 *   POLL_HOLD_MS, then 204). A held poll, or any contact in the last
 *   WORKER_ALIVE_MS, is what makes "Mac" available in the editor.
 * - The job it gets: `{job: {id, kind, clipId, range, edit}}`. The worker
 *   reads the clip video through the ordinary `GET /api/clips/<id>/video`
 *   route. `kind` "track" measures a tracking; "ballpass" (ticket
 *   scl-7rb.21) runs the ball detector alone over the whole clip for the
 *   crop frame's Follow ball.
 * - `POST jobs/<job>/progress` `{progress, stage}`: progress for the
 *   editor's bar and the heartbeat (the worker sends one every few
 *   seconds). Answers `{cancelled}`: a cancel from the editor reaches the
 *   worker here. An unknown job answers 410.
 * - `PUT jobs/<job>/result`: the measured tracking (the stretch alone, as
 *   server/tracking/pipeline.ts returns it) or ball pass. The server checks
 *   it belongs to the job's clip and stores it exactly as its own job would
 *   (`storeTracking`: merged, part file, rename; `storeBallPass`).
 * - `POST jobs/<job>/failed` `{message}`.
 * - `POST bye` `{worker}`: the worker is stopping (Ctrl-C); the editor stops
 *   offering the Mac at once instead of after WORKER_ALIVE_MS.
 *
 * A job nobody hears from for WORKER_ALIVE_MS (the worker was stopped,
 * crashed or the Mac went to sleep) fails with a clear message; nothing was
 * written, and the editor offers to run it on the server.
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ClipEdit } from "../shared/clip-edit.js";
import { ballPassProblem } from "../shared/clip-format.js";
import { TRACKING_VERSION, type ClipTracking } from "../shared/clip-tracking.js";

/** How long a worker's poll is held open before it answers "no job" (the worker polls again at once). */
export const POLL_HOLD_MS = 20_000;
/** A worker (or a job) silent for this long is gone. */
export const WORKER_ALIVE_MS = 30_000;
/** How often the server looks for silent jobs. */
const WATCH_EVERY_MS = 2_000;
/** The largest tracking document a worker may upload (a whole long clip is tens of MB). */
const MAX_RESULT_BYTES = 512 * 1024 * 1024;
const MAX_SMALL_BODY_BYTES = 16 * 1024;

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKER_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ROUTE = /^\/api\/track-worker\/(poll|bye|jobs\/([^/]+)\/(progress|result|failed))$/;

/** The job a worker receives: a Track (of a stretch, or the whole clip), or a ball pass over the whole clip. */
export type RemoteTrackJob = { id: string; kind: "track" | "ballpass"; clipId: string; range: { from: number; to: number } | null; edit: ClipEdit | null };

/** What the editor sees of the Mac worker. */
export type WorkerPresence = { connected: boolean; name: string | null };

type Worker = { id: string; name: string; lastSeen: number; waiting: ServerResponse | null; waitTimer: NodeJS.Timeout | null };

type Active = {
  job: RemoteTrackJob;
  workerId: string | null;
  workerName: string | null;
  /** When it was handed out (or queued), then the last word from its worker. */
  lastContact: number;
  onProgress: (progress: number, stage: string) => void;
  store: (measured: unknown) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  settled: boolean;
};

export type RemoteJob<T> = {
  result: Promise<T>;
  /** Cancels the job: it ends at once here, and the worker stops at its next heartbeat. */
  kill: () => void;
  readonly killed: boolean;
  /** Always undefined: the job runs on another machine (kept for the JobProcess shape). */
  pid: undefined;
};

const json = (res: ServerResponse, status: number, body: unknown): void => {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
};

const readBody = async (req: IncomingMessage, max: number): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.byteLength;
    if (size > max) return { ok: false, status: 413, message: "The body is too large." };
    chunks.push(buffer);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
  } catch {
    return { ok: false, status: 400, message: "The body is not JSON." };
  }
};

/** Why an uploaded document cannot be this job's result, or null when it can. */
const resultProblem = (value: unknown, job: RemoteTrackJob): string | null => (job.kind === "ballpass" ? ballPassProblem(value, job.clipId) : trackingProblem(value, job));

/** Why an uploaded document cannot be this job's tracking, or null when it can. */
const trackingProblem = (value: unknown, job: RemoteTrackJob): string | null => {
  if (typeof value !== "object" || value === null) return "not a tracking document";
  const doc = value as Partial<ClipTracking>;
  if (doc.version !== TRACKING_VERSION) return `version must be ${TRACKING_VERSION} (the worker and the server run different code: update the Mac's checkout)`;
  if (doc.clipId !== job.clipId) return `it tracks clip ${String(doc.clipId)}, the job is clip ${job.clipId}`;
  if (typeof doc.analysis !== "object" || doc.analysis === null || typeof doc.source !== "object" || doc.source === null) return "analysis or source missing";
  if (!Array.isArray(doc.frames) || !Array.isArray(doc.tracks) || !Array.isArray(doc.shots) || !Array.isArray(doc.cuts)) return "frames, tracks, shots or cuts missing";
  if (typeof doc.ball !== "object" || doc.ball === null || !Array.isArray(doc.ball.samples)) return "ball missing";
  if (typeof doc.teams !== "object" || doc.teams === null) return "teams missing";
  return null;
};

export const createTrackWorkerHub = () => {
  const workers = new Map<string, Worker>();
  /** The job waiting for a worker to poll (one tracking runs at a time). */
  let queued: Active | null = null;
  const active = new Map<string, Active>();
  /** Jobs cancelled here whose worker may still be running them: its next heartbeat learns it. */
  const cancelled = new Map<string, number>();

  const forget = (worker: Worker): void => {
    if (worker.waitTimer !== null) clearTimeout(worker.waitTimer);
    worker.waitTimer = null;
    workers.delete(worker.id);
  };

  const alive = (worker: Worker, now: number): boolean => worker.waiting !== null || now - worker.lastSeen < WORKER_ALIVE_MS;

  const presence = (): WorkerPresence => {
    const now = Date.now();
    let best: Worker | null = null;
    for (const worker of workers.values()) if (alive(worker, now) && (best === null || worker.lastSeen > best.lastSeen)) best = worker;
    return { connected: best !== null, name: best?.name ?? null };
  };

  const settle = (entry: Active, outcome: { ok: true; value: unknown } | { ok: false; error: Error }): void => {
    if (entry.settled) return;
    entry.settled = true;
    active.delete(entry.job.id);
    if (queued === entry) queued = null;
    if (outcome.ok) entry.resolve(outcome.value);
    else entry.reject(outcome.error);
  };

  const deliver = (worker: Worker, entry: Active): void => {
    const res = worker.waiting;
    if (res === null) return;
    if (worker.waitTimer !== null) clearTimeout(worker.waitTimer);
    worker.waiting = null;
    worker.waitTimer = null;
    queued = null;
    entry.workerId = worker.id;
    entry.workerName = worker.name;
    entry.lastContact = Date.now();
    active.set(entry.job.id, entry);
    entry.onProgress(0, `sent to the Mac (${worker.name})`);
    json(res, 200, { job: entry.job });
  };

  // The watchdog: a silent worker fails its job, a queued job nobody takes fails too.
  const watch = setInterval(() => {
    const now = Date.now();
    for (const [id, at] of cancelled) if (now - at > 10 * 60_000) cancelled.delete(id);
    if (queued !== null && now - queued.lastContact > WORKER_ALIVE_MS) {
      settle(queued, { ok: false, error: new Error("No Mac worker took the job within 30 s (it disconnected). Nothing was written: track it on the server instead.") });
    }
    for (const entry of [...active.values()]) {
      const silent = now - entry.lastContact;
      if (silent > WORKER_ALIVE_MS) {
        if (entry.workerId !== null) {
          const worker = workers.get(entry.workerId);
          if (worker !== undefined && worker.waiting === null) forget(worker);
        }
        settle(entry, {
          ok: false,
          error: new Error(
            `The Mac (${entry.workerName ?? "worker"}) stopped answering during tracking: nothing heard for ${Math.round(silent / 1000)} s (the worker was stopped, crashed, lost the network or the Mac went to sleep). Nothing was written: track it on the server instead.`,
          ),
        });
      }
    }
  }, WATCH_EVERY_MS);
  watch.unref();

  /** Hands a job to the Mac worker; `store` writes the uploaded tracking (or ball pass) into the library. */
  const dispatch = <T, D = ClipTracking>(
    job: Omit<RemoteTrackJob, "id">,
    onProgress: (progress: number, stage: string) => void,
    store: (measured: D) => Promise<T>,
  ): RemoteJob<T> => {
    let killed = false;
    let entry!: Active;
    const result = new Promise<T>((resolve, reject) => {
      entry = {
        job: { ...job, id: randomUUID() },
        workerId: null,
        workerName: null,
        lastContact: Date.now(),
        onProgress,
        store: (measured) => store(measured as D),
        resolve: (value) => resolve(value as T),
        reject,
        settled: false,
      };
    });
    queued = entry;
    onProgress(0, "waiting for the Mac");
    const now = Date.now();
    const waiting = [...workers.values()].filter((worker) => worker.waiting !== null && alive(worker, now)).sort((a, b) => b.lastSeen - a.lastSeen)[0];
    if (waiting !== undefined) deliver(waiting, entry);
    return {
      result,
      kill: () => {
        if (killed) return;
        killed = true;
        cancelled.set(entry.job.id, Date.now());
        settle(entry, { ok: false, error: new Error("cancelled") });
      },
      get killed() {
        return killed;
      },
      pid: undefined,
    };
  };

  /** Serves `/api/track-worker/...`; false when the path is not one of its routes. */
  const route = async (req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> => {
    const match = ROUTE.exec(pathname);
    if (match === null) return false;
    const [, head, jobId, action] = match;
    const expected = action === "result" ? "PUT" : "POST";
    if (req.method !== expected) {
      res.setHeader("allow", expected);
      json(res, 405, { message: `${expected} only.` });
      return true;
    }
    if (head === "bye") {
      const body = await readBody(req, MAX_SMALL_BODY_BYTES);
      const { worker: workerId } = (body.ok && typeof body.value === "object" && body.value !== null ? body.value : {}) as { worker?: unknown };
      const worker = typeof workerId === "string" ? workers.get(workerId) : undefined;
      if (worker !== undefined) {
        if (worker.waiting !== null) json(worker.waiting, 204, {});
        worker.waiting = null;
        forget(worker);
        console.log(`${new Date().toISOString()} track worker stopped: ${worker.name}`);
      }
      json(res, 200, { ok: true });
      return true;
    }
    if (jobId === undefined) {
      // The poll.
      const body = await readBody(req, MAX_SMALL_BODY_BYTES);
      const { worker: workerId, name } = (body.ok && typeof body.value === "object" && body.value !== null ? body.value : {}) as { worker?: unknown; name?: unknown };
      if (typeof workerId !== "string" || !WORKER_ID.test(workerId)) {
        json(res, 400, { message: "worker must be the worker's id (8-64 letters, digits, - or _)." });
        return true;
      }
      const label = typeof name === "string" && name.trim() !== "" ? name.trim().slice(0, 64) : "Mac";
      const now = Date.now();
      let worker = workers.get(workerId);
      if (worker === undefined) {
        worker = { id: workerId, name: label, lastSeen: now, waiting: null, waitTimer: null };
        workers.set(workerId, worker);
        console.log(`${new Date().toISOString()} track worker connected: ${label}`);
      }
      // A worker polling while one of its jobs is still active has restarted: that job is lost.
      for (const entry of [...active.values()]) {
        if (entry.workerId === workerId) settle(entry, { ok: false, error: new Error(`The Mac (${label}) restarted during tracking. Nothing was written: track it again.`) });
      }
      if (worker.waiting !== null) {
        if (worker.waitTimer !== null) clearTimeout(worker.waitTimer);
        json(worker.waiting, 204, {});
      }
      worker.name = label;
      worker.lastSeen = now;
      worker.waiting = res;
      const held = worker;
      held.waitTimer = setTimeout(() => {
        if (held.waiting !== res) return;
        held.waiting = null;
        held.waitTimer = null;
        res.statusCode = 204;
        res.end();
      }, POLL_HOLD_MS);
      // The worker went away while waiting (stopped, crashed): it is no longer available.
      res.once("close", () => {
        if (held.waiting === res && !res.writableEnded) {
          held.waiting = null;
          forget(held);
          console.log(`${new Date().toISOString()} track worker disconnected: ${held.name}`);
        }
      });
      if (queued !== null) deliver(held, queued);
      return true;
    }
    if (!JOB_ID.test(jobId)) {
      json(res, 404, { message: "No such job." });
      return true;
    }
    const entry = active.get(jobId);
    if (entry === undefined) {
      // Drain the body so the worker sees the answer, not a reset.
      req.resume();
      json(res, 410, { message: cancelled.has(jobId) ? "This job was cancelled." : "This job is no longer running here.", cancelled: true });
      return true;
    }
    entry.lastContact = Date.now();
    const worker = entry.workerId !== null ? workers.get(entry.workerId) : undefined;
    if (worker !== undefined) worker.lastSeen = entry.lastContact;
    if (action === "progress") {
      const body = await readBody(req, MAX_SMALL_BODY_BYTES);
      const { progress, stage } = (body.ok && typeof body.value === "object" && body.value !== null ? body.value : {}) as { progress?: unknown; stage?: unknown };
      if (typeof progress === "number" && Number.isFinite(progress) && typeof stage === "string") {
        entry.onProgress(Math.min(1, Math.max(0, progress)), `${stage.slice(0, 120)} (on the Mac)`);
      }
      json(res, 200, { cancelled: false });
      return true;
    }
    if (action === "failed") {
      const body = await readBody(req, MAX_SMALL_BODY_BYTES);
      const { message } = (body.ok && typeof body.value === "object" && body.value !== null ? body.value : {}) as { message?: unknown };
      const text = typeof message === "string" && message.trim() !== "" ? message.trim().slice(0, 500) : "no reason given";
      settle(entry, { ok: false, error: new Error(`Tracking on the Mac (${entry.workerName ?? "worker"}) failed: ${text}`) });
      json(res, 200, { ok: true });
      return true;
    }
    // The result.
    entry.onProgress(1, "storing the Mac's tracking");
    const body = await readBody(req, MAX_RESULT_BYTES);
    if (!body.ok) {
      json(res, body.status, { message: body.message });
      settle(entry, { ok: false, error: new Error(`The Mac's tracking could not be read: ${body.message}`) });
      return true;
    }
    const problem = resultProblem(body.value, entry.job);
    if (problem !== null) {
      json(res, 422, { message: `Not this job's tracking: ${problem}.` });
      settle(entry, { ok: false, error: new Error(`The Mac's tracking was refused: ${problem}.`) });
      return true;
    }
    // Cancelled while the upload was in flight: nothing is written.
    if (entry.settled) {
      json(res, 410, { message: "This job was cancelled.", cancelled: true });
      return true;
    }
    try {
      const stored = await entry.store(body.value);
      json(res, 200, { ok: true });
      settle(entry, { ok: true, value: stored });
    } catch (error) {
      // Cancelled while it was being stored (its run's snapshot is gone): the worker hears just that.
      if (entry.settled) {
        json(res, 410, { message: "This job was cancelled.", cancelled: true });
        return true;
      }
      const message = error instanceof Error ? error.message : String(error);
      json(res, 500, { message: `The server could not store the tracking: ${message}` });
      settle(entry, { ok: false, error: new Error(`The server could not store the Mac's tracking: ${message}`) });
    }
    return true;
  };

  return { presence, dispatch, route };
};

export type TrackWorkerHub = ReturnType<typeof createTrackWorkerHub>;
