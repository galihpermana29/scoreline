/**
 * The run (ticket scl-hyt.5): one press of Start tracks, directs and renders
 * what was ticked, in order, with nobody waiting beside it. It drives the
 * existing jobs (server/clip-track.ts, clip-direct.ts, clip-render.ts) and
 * adds no step of its own.
 *
 * - One run per clip. While it goes, the routes refuse a manual Track, Ask
 *   the agent, render and a second Start on that clip; everything else stays
 *   open, editing above all.
 * - Start takes a snapshot: a folder with the Clip library's layout
 *   (`<library>/.runs/<run id>/`, the clip's video linked in), so the library
 *   code works on it unchanged. Every step reads it and adds its result to
 *   it. The agent talks to it through its own base address
 *   (`/api/runs/<run id>/...`, server/selfhost.ts), so nothing it does
 *   reaches the live clip.
 * - After each step the result is also saved to the live clip: the tracking
 *   as it is, the agent's story merged with what the person changed since
 *   (server/clip-run-merge.ts), the video moved into place. The video carries
 *   the snapshot's fingerprints, so a later edit shows as a change.
 * - Any failure ends the run; finished steps stay saved. A result that comes
 *   after the end is dropped. There is no resume: the next press plans again
 *   from the saved documents and takes a new snapshot.
 * - The snapshot goes when the run ends. One found at start-up means the
 *   server went down in the middle: the run is reported as interrupted.
 *
 * It sits inside the library folder because that folder outlives a restart
 * (and a new container), and because a video can be linked and moved there
 * without copying it.
 */

import { randomUUID } from "node:crypto";
import { copyFile, link, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { moments3dOf } from "../shared/clip-edit.js";
import { momentPlanOf } from "../shared/clip-plan.js";
import { stepWords, type ClipRun, type RunRequest, type RunStep } from "../shared/clip-run.js";
import { emptyScene3d, sceneFor, type Scene3d } from "../shared/clip-scene3d.js";
import { hasPitchCamera, MOMENT_LEAD, MOMENT_MARGIN, type TimeRange } from "../shared/clip-tracking.js";
import { mergeStory } from "./clip-run-merge.js";
import type { DirectorJobs } from "./clip-direct.js";
import { createClipLibrary, type ClipLibrary } from "./clip-library.js";
import { planClip } from "./clip-plan.js";
import { createRenderer, type Renderer, type RendererConfig } from "./clip-render.js";
import type { TrackingJobs } from "./clip-track.js";

/** The documents a snapshot holds besides the video. */
const DOCUMENTS = [".json", ".edit.json", ".scene3d.json", ".tracking.json", ".ballpass.json"];
const RUNS_DIR = ".runs";
const RECORD = "run.json";
/** How often a run asks again while another clip has the one Track or agent there is. */
const BUSY_POLL_MS = 1000;

export type RunStart =
  | { kind: "started"; run: ClipRun }
  | { kind: "no-clip" }
  /** Something else is working on the clip. */
  | { kind: "busy"; message: string }
  /** The request does not fit the saved clip (it changed since the dialog opened). */
  | { kind: "invalid"; message: string }
  /** The Mac or the agent it needs is not there. */
  | { kind: "unavailable"; message: string };

type Scope = { library: ClipLibrary; renderer: Renderer };

type Run = {
  status: ClipRun;
  dir: string;
  scope: Scope;
  /** The 3D scene at Start: what the person's later changes are told apart from. */
  base: Scene3d;
  /** The moment the agent works on now: only then does the snapshot take its saves. */
  directing: boolean;
  /** Ends the active step's job. */
  kill: (() => void) | null;
  /** Settles when the run ended and its snapshot is gone. */
  over: Promise<void>;
};

class Stopped extends Error {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The snapshot's video: the same file under another name, or a copy where the disk cannot link. */
const linkVideo = (from: string, to: string): Promise<void> => link(from, to).catch(() => copyFile(from, to));

const removeSnapshot = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

export const createRuns = (deps: {
  library: ClipLibrary;
  rendererConfig: RendererConfig;
  tracking: TrackingJobs;
  director: DirectorJobs;
  renderer: Renderer;
  /** This server's own origin, the one the agent talks to. */
  origin: string;
}) => {
  const { library, rendererConfig, tracking, director, renderer } = deps;
  const root = join(rendererConfig.libraryDir, RUNS_DIR);
  /** The clips with a run; null while Start still checks it. */
  const active = new Map<string, Run | null>();
  /** Each clip's last ended run. */
  const ended = new Map<string, ClipRun>();

  /** Renamed into place, so a server that dies mid-write still leaves a record to report as interrupted. */
  const record = async (run: Run): Promise<void> => {
    const part = join(run.dir, `.${RECORD}.part`);
    try {
      await writeFile(part, JSON.stringify(run.status));
      await rename(part, join(run.dir, RECORD));
    } catch (error) {
      console.error(`${new Date().toISOString()} run ${run.status.id}: its record could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const clipName = async (id: string): Promise<string> => {
    const clip = await library.describe(id);
    return clip?.title ?? ([clip?.match.home, clip?.match.away].filter((name) => name !== undefined && name !== "").join(" v ") || id);
  };

  // ---------- the steps ----------

  const assertGoing = (run: Run): void => {
    if (run.status.stopping) throw new Stopped();
  };

  /** Starts a job that may have to wait for another clip's (one Track and one agent run at a time across the library). */
  const whenFree = async <T extends { kind: string }>(run: Run, step: RunStep, start: () => Promise<T>, busyWith: (started: T) => string | null, what: string): Promise<T> => {
    for (;;) {
      assertGoing(run);
      const started = await start();
      const other = busyWith(started);
      if (other === null) return started;
      step.stage = `Waiting: ${other === run.status.clipId ? "this clip" : `the clip "${await clipName(other)}"`} is ${what}`;
      await sleep(BUSY_POLL_MS);
    }
  };

  /** Waits for a job; `kill` reaches it even when Stop was pressed while it was starting. */
  const follow = async <T>(run: Run, kill: () => void, finished: Promise<T>): Promise<T> => {
    run.kill = kill;
    if (run.status.stopping) kill();
    const result = await finished;
    run.kill = null;
    assertGoing(run);
    return result;
  };

  const track = async (run: Run, step: RunStep, moment: TimeRange): Promise<void> => {
    const { clipId, where } = run.status;
    const { library: snapshot } = run.scope;
    const range = { from: Math.max(0, moment.from - MOMENT_LEAD), to: moment.to + MOMENT_MARGIN };
    const started = await whenFree(
      run,
      step,
      () => tracking.start(clipId, range, where, { library: snapshot, libraryDir: run.dir }),
      (answer) => (answer.kind === "busy" ? answer.clipId : null),
      "being tracked",
    );
    if (started.kind === "no-worker") throw new Error("The Mac is not connected any more. Start again when it is, or track on the server.");
    if (started.kind !== "started") throw new Error("The clip is gone.");
    const end = await follow(run, () => tracking.cancel(clipId), started.finished);
    if (!end.ok) throw new Error(end.message);
    await library.adoptTracking(snapshot.trackingPath(clipId), clipId, () => !run.status.stopping);
    assertGoing(run);
    if (hasPitchCamera((await snapshot.trackingDigest(clipId))?.cameras ?? [], moment)) return;
    const agent = run.status.steps.find((other) => other.kind === "direct" && other.moment === step.moment);
    if (agent !== undefined) agent.state = "skipped";
    step.warning = `No pitch camera was found in this moment, so it plays as footage${agent === undefined ? "" : " and its agent did not run"}. Set a pitch calibration inside it.`;
  };

  const direct = async (run: Run, step: RunStep, moment: TimeRange): Promise<void> => {
    const { clipId } = run.status;
    const { library: snapshot } = run.scope;
    run.directing = true;
    try {
      const started = await whenFree(
        run,
        step,
        () => director.start(clipId, moment, { library: snapshot, apiOrigin: `${deps.origin}/api/runs/${run.status.id}` }),
        (answer) => (answer.kind === "busy" ? answer.clipId : null),
        "being directed",
      );
      if (started.kind === "unavailable") throw new Error(started.message);
      if (started.kind !== "started") throw new Error("The clip is gone.");
      const end = await follow(run, () => director.stop(clipId), started.finished);
      if (end.state === "failed") throw new Error(end.message);
      step.note = [end.costUsd === null ? null : `$${end.costUsd.toFixed(2)}`, end.turns === null ? null : `${end.turns} turns`].filter((part) => part !== null).join(", ") || null;
    } finally {
      run.directing = false;
    }
    step.warning = await saveStory(run, moment);
  };

  /** Merges the agent's story into the live clip; answers why it could not, or null. */
  const saveStory = async (run: Run, moment: TimeRange): Promise<string | null> => {
    const { clipId } = run.status;
    const entry = sceneFor((await run.scope.library.readScene3d(clipId))?.scene, moment);
    const edit = (await library.readEdit(clipId))?.edit;
    assertGoing(run);
    if (entry === undefined || edit === undefined) return "The story could not be read back, so it is only in this video.";
    // The same moment now: the one that overlaps it most, however it was moved or resized since.
    const now = moments3dOf(edit)
      .map((effect) => ({ from: effect.from, to: effect.to, overlap: Math.min(effect.to, moment.to) - Math.max(effect.from, moment.from) }))
      .filter(({ overlap }) => overlap > 1e-6)
      .sort((a, b) => b.overlap - a.overlap)[0];
    if (now === undefined) return "This moment was deleted while the agent worked, so its story was not kept.";
    const saved = await library.updateScene3d(clipId, (live) => (run.status.stopping ? null : mergeStory({ base: run.base, live, agent: entry, moment, now })));
    assertGoing(run);
    if (saved.kind !== "invalid") return null;
    const problem = saved.problems[0];
    console.error(`${new Date().toISOString()} run ${run.status.id}: the story of ${clipId} ${moment.from}-${moment.to} could not be merged: ${JSON.stringify(saved.problems.slice(0, 5))}`);
    return `The agent's story could not be merged with your changes to this moment (${problem === undefined ? "it is not valid" : `${problem.path} ${problem.message}`.trim()}). The clip keeps yours; this video shows the agent's.`;
  };

  const render = async (run: Run, step: RunStep): Promise<void> => {
    const { clipId } = run.status;
    const wanted = run.status.render!;
    const { library: snapshot } = run.scope;
    const land = async (): Promise<void> => {
      assertGoing(run);
      await library.adoptEdited({ video: snapshot.editedPath(clipId, wanted.resolution), notes: snapshot.editedNotesPath(clipId, wanted.resolution) }, clipId, wanted.resolution);
    };
    const started = await renderer.start(clipId, wanted, { library: snapshot, libraryDir: run.dir, land });
    if (started.kind !== "started") throw new Error(started.kind === "busy" ? "This clip is already rendering." : "The clip is gone.");
    const end = await follow(run, () => renderer.cancel(clipId), started.finished);
    if (!end.ok) throw new Error(end.message);
    step.note = `${Math.round(end.renderSeconds)} s`;
  };

  const execute = async (run: Run): Promise<void> => {
    const { status } = run;
    let current: RunStep | null = null;
    let end: Pick<ClipRun, "state" | "message"> = { state: "done", message: null };
    try {
      for (const step of status.steps) {
        assertGoing(run);
        if (step.state === "skipped") continue;
        current = step;
        step.state = "running";
        step.startedAt = new Date().toISOString();
        await record(run);
        if (step.kind === "track") await track(run, step, step.moment!);
        else if (step.kind === "direct") await direct(run, step, step.moment!);
        else await render(run, step);
        step.state = "done";
        step.finishedAt = new Date().toISOString();
        current = null;
      }
    } catch (error) {
      const stopped = error instanceof Stopped || status.stopping;
      end = stopped ? { state: "stopped", message: "You stopped it." } : { state: "failed", message: error instanceof Error ? error.message : String(error) };
      if (current !== null) {
        current.state = stopped ? "stopped" : "failed";
        current.finishedAt = new Date().toISOString();
      }
    }
    // The snapshot goes first: a run that reads as ended has left nothing behind.
    await removeSnapshot(run.dir).catch((error: unknown) => console.error(`${new Date().toISOString()} the snapshot of run ${status.id} could not be removed:`, error));
    Object.assign(status, end, { finishedAt: new Date().toISOString(), stopping: false });
    for (const step of status.steps) Object.assign(step, { stage: null, progress: null });
    ended.set(status.clipId, status);
    active.delete(status.clipId);
    console.log(`${status.finishedAt} run ${status.id} of ${status.clipId} ${status.state}${status.message === null ? "" : `: ${status.message}`}`);
  };

  // ---------- start ----------

  /** The steps of a request in the order they run, or why it does not fit the snapshot. */
  const stepsOf = async (id: string, request: RunRequest, scope: Scope): Promise<{ steps: RunStep[]; base: Scene3d } | { invalid: string }> => {
    const edit = (await scope.library.readEdit(id))?.edit;
    if (edit === undefined) return { invalid: "The clip could not be read." };
    const base = (await scope.library.readScene3d(id))?.scene ?? emptyScene3d(id);
    const plan = planClip({ edit, scene: base, tracking: await scope.library.trackingDigest(id), options: null, videos: { full: null, draft: null } });
    const steps: RunStep[] = [];
    const add = (kind: RunStep["kind"], moment: TimeRange | null) =>
      steps.push({ kind, moment, state: "waiting", progress: null, stage: null, note: null, warning: null, startedAt: null, finishedAt: null });
    for (const wanted of [...request.moments].sort((a, b) => a.from - b.from)) {
      const found = momentPlanOf(plan, wanted);
      if (found === undefined) return { invalid: "The clip's 3D moments changed since this was opened. Close it and open it again." };
      const moment = { from: found.from, to: found.to };
      const words = stepWords({ kind: "track", moment }).replace("tracking ", "");
      if ((wanted.track || wanted.direct) && found.calibration.state !== "ready") return { invalid: `The moment ${words} cannot be tracked or directed: ${found.calibration.reason}` };
      if (wanted.direct && !wanted.track && !hasPitchCamera(plan.cameras, moment)) return { invalid: `The moment ${words} must be tracked before the agent can direct it.` };
      if (wanted.track) add("track", moment);
      if (wanted.direct) add("direct", moment);
    }
    if (request.render !== null) add("render", null);
    return steps.length === 0 ? { invalid: "Nothing is ticked, so there is nothing to do." } : { steps, base };
  };

  const start = async (id: string, request: RunRequest): Promise<RunStart> => {
    if (active.has(id)) return { kind: "busy", message: "This clip already has a run going." };
    if (tracking.active(id) !== null) return { kind: "busy", message: "This clip is being tracked. Wait for it or stop it first." };
    if (director.active(id) !== null) return { kind: "busy", message: "The agent is directing a moment of this clip. Wait for it first." };
    if (renderer.progress(id) !== null) return { kind: "busy", message: "This clip is rendering. Wait for it first." };
    // Taken before the first await: two quick presses must not start two runs.
    active.set(id, null);
    const runId = randomUUID();
    const dir = join(root, runId);
    let started = false;
    try {
      if ((await library.describe(id)) === null) return { kind: "no-clip" };
      if (request.where === "mac" && request.moments.some((moment) => moment.track) && !tracking.macWorker().connected) {
        return { kind: "unavailable", message: "The Mac is not connected: start its track worker, or track on the server." };
      }
      if (request.moments.some((moment) => moment.direct)) {
        const why = await director.available(true);
        if (why !== null) return { kind: "unavailable", message: why };
      }
      if (request.render?.resolution === "draft" && (await renderer.status(id)).options?.draft === null) {
        return { kind: "invalid", message: "This clip's video is 720p or smaller already, so it has no draft: render it at full resolution." };
      }
      await mkdir(dir, { recursive: true });
      const snapshot = createClipLibrary(dir, { ffmpeg: rendererConfig.ffmpeg });
      await linkVideo(library.videoPath(id), snapshot.videoPath(id));
      for (const suffix of DOCUMENTS) {
        await copyFile(join(rendererConfig.libraryDir, `${id}${suffix}`), join(dir, `${id}${suffix}`)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
      const scope: Scope = { library: snapshot, renderer: createRenderer({ ...rendererConfig, libraryDir: dir }, snapshot) };
      const planned = await stepsOf(id, request, scope);
      if ("invalid" in planned) return { kind: "invalid", message: planned.invalid };
      const run: Run = {
        status: {
          id: runId,
          clipId: id,
          state: "running",
          stopping: false,
          startedAt: new Date().toISOString(),
          finishedAt: null,
          where: request.where,
          render: request.render,
          steps: planned.steps,
          message: null,
        },
        dir,
        scope,
        base: planned.base,
        directing: false,
        kill: null,
        over: Promise.resolve(),
      };
      await record(run);
      ended.delete(id);
      active.set(id, run);
      started = true;
      console.log(`${run.status.startedAt} run ${runId} of ${id}: ${run.status.steps.map(stepWords).join(", ")}`);
      run.over = execute(run);
      return { kind: "started", run: statusOf(run) };
    } finally {
      if (!started) {
        active.delete(id);
        await removeSnapshot(dir).catch(() => undefined);
      }
    }
  };

  // ---------- what others ask ----------

  /** The run's one status, with the active job's own progress in its step. */
  const statusOf = (run: Run): ClipRun => {
    const { clipId } = run.status;
    const live = (step: RunStep): RunStep => {
      if (step.state !== "running") return step;
      if (step.kind === "track") {
        const job = tracking.active(clipId);
        return job === null ? step : { ...step, progress: job.progress, stage: job.stage };
      }
      if (step.kind === "direct") {
        const job = director.active(clipId);
        return job === null ? step : { ...step, stage: `${job.stage}${job.steps > 0 ? `, ${job.steps} steps` : ""}` };
      }
      return { ...step, progress: renderer.progress(clipId)?.progress ?? null };
    };
    return { ...run.status, steps: run.status.steps.map(live) };
  };

  /** The clip's run, or its last ended one; null when neither is known. */
  const status = (id: string): ClipRun | null => {
    const run = active.get(id);
    return run != null ? statusOf(run) : (ended.get(id) ?? null);
  };

  const isActive = (id: string): boolean => active.has(id);

  /** Asks the clip's run to stop; it reads as stopped once its active step is gone. False when none is going. */
  const stop = (id: string): boolean => {
    const run = active.get(id);
    if (run == null) return false;
    run.status.stopping = true;
    run.kill?.();
    return true;
  };

  /** Stops the clip's run and waits until nothing of it is left (the clip is being deleted). */
  const forget = async (id: string): Promise<void> => {
    // A Start still being checked becomes a run, or nothing, in a moment.
    while (active.get(id) === null) await sleep(50);
    const run = active.get(id);
    stop(id);
    await run?.over;
    ended.delete(id);
  };

  /** What the agent of a run may reach: that run's snapshot of its clip, and whether it takes saves now. Null when the run is over. */
  const scopeOf = (runId: string): (Scope & { clipId: string; takesSaves: boolean }) | null => {
    for (const run of active.values()) {
      if (run !== null && run.status.id === runId) return { ...run.scope, clipId: run.status.clipId, takesSaves: run.directing && !run.status.stopping };
    }
    return null;
  };

  /** At start-up: every snapshot still there belongs to a run the last server never finished. */
  const recover = async (): Promise<void> => {
    for (const name of await readdir(root).catch(() => [])) {
      const dir = join(root, name);
      const cut = await readFile(join(dir, RECORD), "utf8").then(
        (text) => JSON.parse(text) as ClipRun,
        () => null,
      );
      if (cut !== null && cut.state === "running") {
        const step = cut.steps.find((candidate) => candidate.state === "running");
        if (step !== undefined) step.state = "stopped";
        const known = ended.get(cut.clipId);
        if (known === undefined || known.startedAt < cut.startedAt) {
          ended.set(cut.clipId, {
            ...cut,
            state: "interrupted",
            stopping: false,
            finishedAt: new Date().toISOString(),
            message: `The server restarted during ${step === undefined ? "the run" : stepWords(step)}.`,
          });
        }
        console.log(`${new Date().toISOString()} run ${cut.id} of ${cut.clipId} was interrupted by a restart`);
      }
      await removeSnapshot(dir);
    }
  };

  return { start, status, isActive, stop, forget, scopeOf, recover };
};

export type Runs = ReturnType<typeof createRuns>;
