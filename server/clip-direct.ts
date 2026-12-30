/**
 * The director agent (ticket scl-99s.3, docs/clip-3d-director.md):
 * Claude Code run headless (`claude -p`) writes the 3D scene entry of one
 * 3D moment of a clip - who is who, the events, rings, measurements,
 * camera path and pacing, with no words of its own - using the notes
 * inside that moment as its brief. It only writes the story, through
 * `PUT /api/clips/<id>/scene3d/moment`; the render still assembles the
 * video.
 *
 * A run (one per moment, one at a time across the library):
 *   1. makes sure the moment has the tracking it needs (tracks it first
 *      exactly when the planner says so, server/clip-plan.ts);
 *   2. prepares a workspace outside the Clip library
 *      (`SCORELINE_DIRECTOR_DIR`, default `<tmp>/scoreline-director/<clip
 *      id>/<from>-<to>-<time>/`): `brief.md` (the clip, the moment, the
 *      notes, the API to use) and `tracking-summary.json` (every person and
 *      the ball every 0.2 s, condensed from the tracking);
 *   3. runs `claude -p` there with the committed prompt, only Bash(curl),
 *      Read, Write and Edit, no MCP servers or user customisations (`--safe-mode`),
 *      a time limit and a spending cap; its stream-json transcript is kept
 *      in the workspace (`transcript.jsonl`) and feeds the progress line;
 *   4. succeeds only when the agent actually saved an entry for the moment,
 *      and then records in it the agent's closing words (`summary`) and what
 *      the run was given (`directed`).
 *
 * The command is `SCORELINE_CLAUDE` (default `claude`). When it cannot be
 * run or is not signed in (no login and no `CLAUDE_CODE_OAUTH_TOKEN`),
 * directing is reported unavailable (status `available: false`, POST 503)
 * with the reason, instead of starting anything.
 */

import { spawn } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describeShows, groundDrawings, groundPointsAt, mappingFor, type DrawingTimes, type GroundDrawing, type SkippedDrawing } from "../shared/clip-drawings3d.js";
import { clamp, freezesAt, type ClipEdit } from "../shared/clip-edit.js";
import type { Vec2 } from "../shared/clip-pitch.js";
import { footageFreezesIn, MAX_SUMMARY, momentBeats, momentFreezes, SAME_INSTANT, sceneFor, type DirectedFrom, type MomentScene, type Scene3d } from "../shared/clip-scene3d.js";
import { hasPitchCamera, MOMENT_LEAD, pitchCameraRanges, sliceTracking, type ClipTracking } from "../shared/clip-tracking.js";
import { buildTimeline } from "../shared/clip-timeline.js";
import { briefFingerprint, planTracking, type TrackingDigest } from "./clip-plan.js";
import type { ClipDescription } from "./recorder.js";

export type DirectRange = { from: number; to: number };

export type DirectStatus = {
  /** Whether the agent command can be run on this server (checked at most every 30 s). */
  available: boolean;
  /** Why not, when it cannot. */
  unavailable: string | null;
  job:
    | { state: "idle" }
    | {
        state: "running";
        range: DirectRange;
        startedAt: string;
        /** "tracking" while the moment is tracked first, then "directing". */
        phase: "tracking" | "directing";
        /** What the agent (or the tracking) is doing now, in plain words. */
        stage: string;
        /** Tracking progress 0..1 while tracking; null while directing. */
        progress: number | null;
        /** Tool calls the agent made so far. */
        steps: number;
      }
    | {
        state: "done";
        range: DirectRange;
        finishedAt: string;
        seconds: number;
        costUsd: number | null;
        turns: number | null;
        /** The agent's closing words: what it decided. */
        summary: string;
        workspace: string;
      }
    | { state: "failed"; range: DirectRange; finishedAt: string; message: string; workspace: string | null };
};

/** How an agent run ended, once its process is gone. */
export type DirectEnd = Extract<DirectStatus["job"], { state: "done" | "failed" }>;

export type DirectStart = { kind: "started"; status: DirectStatus; finished: Promise<DirectEnd> } | { kind: "busy"; clipId: string; status: DirectStatus } | { kind: "unavailable"; message: string } | { kind: "no-moment" } | { kind: "no-clip" };

export type DirectLibrary = {
  describe: (id: string) => Promise<ClipDescription | null>;
  readEdit: (id: string) => Promise<{ edit: ClipEdit; saved: boolean } | null>;
  readScene3d: (id: string) => Promise<{ scene: Scene3d; saved: boolean } | null>;
  updateScene3d: (id: string, change: (scene: Scene3d) => Scene3d | null) => Promise<{ kind: "saved" | "unchanged" | "no-clip" } | { kind: "invalid"; problems: { path: string; message: string }[] }>;
  trackingPath: (id: string) => string;
  trackingDigest: (id: string) => Promise<TrackingDigest | null>;
  scene3dPath: (id: string) => string;
};

/**
 * A run's snapshot (server/clip-run.ts): the agent reads and writes there,
 * through its own base address, and never reaches the live clip. Tracking is
 * the run's own step, so a scoped agent never starts one.
 */
export type DirectScope = { library: DirectLibrary; apiOrigin: string };

export type DirectorConfig = {
  /** The Claude Code executable (`SCORELINE_CLAUDE`). */
  claude: string;
  /** The model alias or name the agent runs on (`SCORELINE_DIRECTOR_MODEL`, default "opus"). */
  model: string;
  /** Where workspaces and transcripts live (`SCORELINE_DIRECTOR_DIR`). */
  workDir: string;
  /** The committed prompt (docs/clip-3d-director.md). */
  promptFile: string;
  /** The formats the agent reads, copied into each workspace (docs/clip-scene3d-format.md, docs/clip-tracking-format.md). */
  formatFiles: string[];
  /** Wall-clock limit of one agent run (`SCORELINE_DIRECTOR_MINUTES`, default 20). */
  timeoutMs: number;
  /** Spending cap of one agent run in US dollars (`SCORELINE_DIRECTOR_BUDGET_USD`, default 5). */
  budgetUsd: number;
  /** This server's own origin, the one the agent talks to. */
  apiOrigin: string;
};

/** Tracks a stretch (already widened by the margin) and resolves when it is done; reports progress. */
export type EnsureTracking = (id: string, range: DirectRange, onProgress: (progress: number, stage: string) => void, isCancelled: () => boolean) => Promise<void>;

export const directorConfigFrom = (env: Record<string, string | undefined>, repoRoot: string, apiOrigin: string): DirectorConfig => {
  const minutes = Number.parseFloat((env["SCORELINE_DIRECTOR_MINUTES"] ?? "").trim());
  const budget = Number.parseFloat((env["SCORELINE_DIRECTOR_BUDGET_USD"] ?? "").trim());
  return {
    claude: (env["SCORELINE_CLAUDE"] ?? "").trim() || "claude",
    model: (env["SCORELINE_DIRECTOR_MODEL"] ?? "").trim() || "opus",
    workDir: (env["SCORELINE_DIRECTOR_DIR"] ?? "").trim() || join(tmpdir(), "scoreline-director"),
    promptFile: join(repoRoot, "docs", "clip-3d-director.md"),
    formatFiles: [join(repoRoot, "docs", "clip-scene3d-format.md"), join(repoRoot, "docs", "clip-tracking-format.md")],
    timeoutMs: (Number.isFinite(minutes) && minutes > 0 ? minutes : 20) * 60_000,
    budgetUsd: Number.isFinite(budget) && budget > 0 ? budget : 5,
    apiOrigin,
  };
};

/** Seconds tracked beyond each side of a moment (the same margin the Track button uses). */
const MARGIN = 1;
/** The summary's sampling step in seconds. */
const SUMMARY_STEP = 0.2;
/** Notes this close outside a moment are given as context, not as the brief. */
const NOTE_CONTEXT_SECONDS = 3;
const AVAILABILITY_TTL_MS = 30_000;

const round = (value: number, digits = 2): number => Math.round(value * 10 ** digits) / 10 ** digits;

// ---------- availability ----------

type Answer = { code: number | null; output: string } | { failed: string };

/** Runs `<claude> <args>` with the agent's environment and a 15 s limit. */
const runClaude = (command: string, args: string[]): Promise<Answer> =>
  new Promise((resolve) => {
    let settled = false;
    const done = (value: Answer) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: agentEnv() });
    } catch (error) {
      done({ failed: `The agent command "${command}" cannot be run: ${error instanceof Error ? error.message : String(error)}.` });
      return;
    }
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ failed: `The agent command "${command}" did not answer ${args.join(" ")} within 15 s.` });
    }, 15_000);
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      done({
        failed:
          error.code === "ENOENT" ? `The agent command "${command}" was not found on this server (SCORELINE_CLAUDE).` : `The agent command "${command}" cannot be run: ${error.message}.`,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, output });
    });
  });

/**
 * Checks that `<claude>` runs (`--version`) and is signed in
 * (`auth status`, which exits non-zero and reports `loggedIn: false` when
 * there is no login and no `CLAUDE_CODE_OAUTH_TOKEN`/API key); null when
 * the agent can run, else why it cannot.
 */
export const checkClaude = async (command: string): Promise<string | null> => {
  const version = await runClaude(command, ["--version"]);
  if ("failed" in version) return version.failed;
  if (version.code !== 0 || !/\d+\.\d+/.test(version.output)) return `The agent command "${command}" exited ${version.code ?? "abnormally"} on --version.`;
  const auth = await runClaude(command, ["auth", "status", "--json"]);
  if ("failed" in auth) return auth.failed;
  let loggedIn: boolean | null = null;
  try {
    const parsed = JSON.parse(auth.output) as { loggedIn?: unknown };
    if (typeof parsed.loggedIn === "boolean") loggedIn = parsed.loggedIn;
  } catch {
    // Not JSON: the exit code decides.
  }
  if (loggedIn === false || (loggedIn === null && auth.code !== 0)) {
    return "Claude Code is installed on this server but not signed in: create a token with `claude setup-token` and set it as CLAUDE_CODE_OAUTH_TOKEN in the service environment.";
  }
  return null;
};

/**
 * The `CLAUDE_CODE_*` variables that carry sign-in or provider settings
 * rather than an enclosing session: `CLAUDE_CODE_OAUTH_TOKEN` (the
 * long-lived token from `claude setup-token`, how the home server signs in),
 * `CLAUDE_CODE_USE_BEDROCK`/`_VERTEX`/`_FOUNDRY` and the `SKIP_*_AUTH`
 * switches. They pass through to the agent; every other `CLAUDE_CODE_*` is
 * a session marker.
 */
const AUTH_VARIABLE = /^CLAUDE_CODE_(OAUTH_|USE_|SKIP_[A-Z_]*AUTH$|API_KEY)/;

/** The agent's environment: this server's, minus the markers of an enclosing Claude Code session (a nested run refuses to start under them); sign-in variables are kept. */
const agentEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key === "CLAUDECODE" || (key.startsWith("CLAUDE_CODE_") && !AUTH_VARIABLE.test(key))) delete env[key];
  return env;
};

// ---------- the workspace ----------

type Summary = {
  about: string;
  moment: DirectRange;
  analysisFps: number;
  step: number;
  teams: ClipTracking["teams"];
  calibrated: { from: number; to: number } | null;
  cuts: number[];
  people: {
    track: number;
    role: string;
    roleConfidence: number;
    colour: string;
    seen: [number, number];
    /** Every `step` seconds: [t, pitch x, pitch y, speed km/h, picture x, picture foot y]; pitch null when uncalibrated. */
    path: [number, number | null, number | null, number | null, number, number][];
  }[];
  ball: {
    /** Every `step` seconds while known: [t, pitch x, pitch y, picture x, picture y, "detected" | "interpolated"]. */
    path: [number, number | null, number | null, number, number, string][];
    /** Every `step` seconds while known: the nearest person to the ball in the picture and how far their feet are, in metres on the pitch. */
    nearest: [number, number, number | null][];
  };
};

/** The tracking of a moment condensed for an agent reader (the raw slice is megabytes). */
export const summariseTracking = (tracking: ClipTracking, range: DirectRange): Summary => {
  const slice = sliceTracking(tracking, range.from, range.to, MARGIN, MARGIN);
  const fps = slice.analysis.fps;
  const every = Math.max(1, Math.round(SUMMARY_STEP * fps));
  const keep = (f: number) => f % every === 0;
  const people: Summary["people"] = [];
  for (const track of slice.tracks) {
    const byFrame = new Map(track.samples.map((sample) => [sample.f, sample]));
    const path: Summary["people"][number]["path"] = [];
    for (const sample of track.samples) {
      if (!keep(sample.f)) continue;
      const back = byFrame.get(sample.f - Math.round(0.6 * fps)) ?? byFrame.get(sample.f - Math.round(0.4 * fps));
      let speed: number | null = null;
      if (sample.pitch !== null && back !== undefined && back.pitch !== null) {
        const dt = (sample.f - back.f) / fps;
        speed = round((Math.hypot(sample.pitch[0] - back.pitch[0], sample.pitch[1] - back.pitch[1]) / dt) * 3.6, 1);
      }
      path.push([round(sample.f / fps), sample.pitch === null ? null : round(sample.pitch[0], 1), sample.pitch === null ? null : round(sample.pitch[1], 1), speed, round(sample.foot[0], 3), round(sample.foot[1], 3)]);
    }
    if (path.length === 0) continue;
    people.push({
      track: track.id,
      role: track.role,
      roleConfidence: round(track.roleConfidence),
      colour: track.colour,
      seen: [round(track.samples[0]!.f / fps), round(track.samples[track.samples.length - 1]!.f / fps)],
      path,
    });
  }
  const ballPath: Summary["ball"]["path"] = [];
  const nearest: Summary["ball"]["nearest"] = [];
  for (const sample of slice.ball.samples) {
    if (!keep(sample.f)) continue;
    const t = round(sample.f / fps);
    ballPath.push([t, sample.pitch === null ? null : round(sample.pitch[0], 1), sample.pitch === null ? null : round(sample.pitch[1], 1), round(sample.image[0], 3), round(sample.image[1], 3), sample.source]);
    let best: { track: number; picture: number; pitch: number | null } | null = null;
    for (const track of slice.tracks) {
      const at = track.samples.find((candidate) => candidate.f === sample.f);
      if (at === undefined) continue;
      const picture = Math.hypot(at.foot[0] - sample.image[0], (at.foot[1] - sample.image[1]) * (9 / 16));
      if (best === null || picture < best.picture) {
        best = { track: track.id, picture, pitch: at.pitch !== null && sample.pitch !== null ? Math.hypot(at.pitch[0] - sample.pitch[0], at.pitch[1] - sample.pitch[1]) : null };
      }
    }
    if (best !== null) nearest.push([t, best.track, best.pitch === null ? null : round(best.pitch, 1)]);
  }
  const calibratedFrames = slice.frames.filter((frame) => frame.toPitch !== null);
  return {
    about:
      "The tracking of one 3D moment, condensed (docs/clip-tracking-format.md has the full format). Times are source seconds; pitch metres on 105 x 68 (x from the left goal line, y from the far touchline); picture coordinates 0..1. team-a/team-b are colour clusters, not names: look at the frames to see which club each is.",
    moment: range,
    analysisFps: fps,
    step: every / fps,
    teams: slice.teams,
    calibrated: calibratedFrames.length === 0 ? null : { from: round(calibratedFrames[0]!.t), to: round(calibratedFrames[calibratedFrames.length - 1]!.t) },
    cuts: slice.cuts.filter((cut) => cut >= range.from - MARGIN && cut <= range.to + MARGIN),
    people,
    ball: { path: ballPath, nearest },
  };
};

// ---------- the person's drawings ----------

type NearTrack = { track: number; role: string; metres: number };

type DrawingsBrief = {
  about: string;
  drawings: (Omit<GroundDrawing, "keys"> & {
    keys: { t: number; points: Vec2[] }[];
    /** When it shows in the 3D play, in words (shared/clip-drawings3d.ts `describeShows`). */
    shows: string;
    /** The tracked people nearest its first point when it appears and its last point when it goes (arrow: tail and tip). */
    start: { at: Vec2; t: number; nearest: NearTrack[] } | null;
    end: { at: Vec2; t: number; nearest: NearTrack[]; nearestWhenItAppears: NearTrack[] } | null;
    /** area and circle: who stands inside it when it appears. */
    inside: number[];
  })[];
  skipped: SkippedDrawing[];
};

const pointRound = ([x, y]: Vec2): Vec2 => [round(x, 1), round(y, 1)];

/** Every tracked person's pitch position at the analysis frame nearest t. */
const peopleAt = (tracking: ClipTracking, t: number): { track: number; role: string; at: Vec2 }[] => {
  const f = Math.round(t * tracking.analysis.fps);
  const out: { track: number; role: string; at: Vec2 }[] = [];
  for (const track of tracking.tracks) {
    if (track.firstFrame > f || track.lastFrame < f) continue;
    const sample = track.samples.find((candidate) => candidate.f === f) ?? track.samples.find((candidate) => Math.abs(candidate.f - f) <= 2);
    if (sample?.pitch) out.push({ track: track.id, role: track.role, at: sample.pitch });
  }
  return out;
};

const nearestTo = (tracking: ClipTracking, point: Vec2, t: number): NearTrack[] =>
  peopleAt(tracking, t)
    .map((person) => ({ track: person.track, role: person.role, metres: round(Math.hypot(person.at[0] - point[0], person.at[1] - point[1]), 1) }))
    .sort((a, b) => a.metres - b.metres)
    .slice(0, 2);

/** Ray-casting point-in-polygon on the pitch. */
const insidePolygon = (point: Vec2, polygon: readonly Vec2[]): boolean => {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    if (yi > point[1] !== yj > point[1] && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

/** The drawings inside a moment as the 3D carries them, with who they point at, for the agent. */
export const describeDrawings = (edit: ClipEdit, scene: Scene3d, range: DirectRange, tracking: ClipTracking, aspect: number): DrawingsBrief => {
  const { drawings, skipped } = groundDrawings(edit, range, mappingFor(edit, tracking), aspect);
  const times: DrawingTimes = {
    from: range.from,
    to: range.to,
    freezes: momentFreezes(range, sceneFor(scene, range), footageFreezesIn(edit.time, range)).map((freeze) => freeze.at),
    heldStart: freezesAt(edit, range.from, SAME_INSTANT).length > 0,
  };
  return {
    about:
      "The person's drawings inside this 3D moment, carried onto the pitch exactly as the 3D draws them (pitch metres on 105 x 68, x from the left goal line, y from the far touchline; times in source seconds). shape: arrow (points tail, [bend,] tip; when `sampled` is true, all points are the sampled curve on the pitch; when `air` is a number, tail and tip only: a path through the air whose top is `air` metres high, a lofted ball), line, area (outline), circle (centre + radius m), label (where it points). Drawings with no pitch place are listed under skipped with the reason. note: the person's own note on that shape, an instruction to you about it (who, what, what to prove); noteOnScreen: true when it also shows on screen beside the shape.",
    drawings: drawings.map((drawing) => {
      const single = drawing.to - drawing.from <= 0.0015;
      const appear = clamp(drawing.from, range.from, range.to);
      const vanish = single ? appear : clamp(drawing.to, range.from, range.to);
      const first = groundPointsAt(drawing, appear);
      const last = groundPointsAt(drawing, vanish);
      const startPoint = drawing.shape === "area" || drawing.shape === "circle" ? null : first[0];
      const endPoint = drawing.shape === "area" || drawing.shape === "circle" ? null : last[last.length - 1];
      const inside =
        drawing.shape === "area"
          ? peopleAt(tracking, appear).filter((person) => insidePolygon(person.at, first)).map((person) => person.track)
          : drawing.shape === "circle" && first[0] !== undefined
            ? peopleAt(tracking, appear).filter((person) => Math.hypot(person.at[0] - first[0]![0], person.at[1] - first[0]![1]) <= (drawing.radius ?? 0)).map((person) => person.track)
            : [];
      return {
        ...drawing,
        radius: drawing.radius === null ? null : round(drawing.radius, 1),
        keys: drawing.keys.map((key) => ({ t: key.t, points: key.points.map(pointRound) })),
        shows: describeShows(drawing, times),
        start: startPoint === undefined || startPoint === null ? null : { at: pointRound(startPoint), t: round(appear), nearest: nearestTo(tracking, startPoint, appear) },
        end:
          endPoint === undefined || endPoint === null
            ? null
            : { at: pointRound(endPoint), t: round(vanish), nearest: nearestTo(tracking, endPoint, vanish), nearestWhenItAppears: nearestTo(tracking, endPoint, appear) },
        inside,
      };
    }),
    skipped,
  };
};

const nearWords = (near: NearTrack[]): string =>
  near.length === 0 ? "nobody tracked near" : near.map((person) => `track ${person.track} (${person.role}) ${person.metres} m away`).join(", ");

/** A drawing's note in the brief: the person's instruction about that shape, quoted. */
const noteWords = (note: string | null, onScreen: boolean): string =>
  note === null ? "" : ` The person's note on this shape${onScreen ? " (shown on screen beside it)" : " (for you only, not shown)"}: "${note.replace(/\s*\n\s*/g, " ")}"`;

const drawingLines = (brief: DrawingsBrief): string[] => {
  if (brief.drawings.length === 0 && brief.skipped.length === 0) return [];
  const lines = [
    "## The person's drawings inside this moment",
    "",
    "They show what the person meant to point at; the 3D always draws each one on the grass at these places (see `drawings.json` for every point).",
    "Use them with the notes: tie an arrow to the run or pass it marks with the camera, events and pacing, and add a mark only where it helps (a mark's `drawing` only tags it; it never replaces or hides the person's drawing). Leave a drawing out with `hideDrawings` only when the footage truly disagrees, and say why in your summary. The person's overlays for the ball trail, run lines and your marks/rings/measurements are off by default. Write no words of your own into the 3D (see \"No words in the 3D\" below).",
    ...(brief.drawings.some((drawing) => drawing.note !== null) || brief.skipped.some((drawing) => drawing.note !== null)
      ? [
          "A drawing's **note** is the person's instruction about that shape (who, what, what to prove): do what it asks in the entry, and answer each one in your summary (done, or why not).",
          "A note shown on screen already appears beside its shape, on the footage and in the 3D: those are the only words the 3D shows besides the person's own tag and text shapes.",
        ]
      : []),
    "",
  ];
  for (const drawing of brief.drawings) {
    const key = drawing.keys[0]!;
    const words = drawing.text !== null ? ` "${drawing.text}"` : "";
    const where =
      drawing.shape === "area"
        ? `an area around (${pointRound([key.points.reduce((sum, p) => sum + p[0], 0) / key.points.length, key.points.reduce((sum, p) => sum + p[1], 0) / key.points.length]).join(", ")}) m${drawing.inside.length > 0 ? `, with tracks ${drawing.inside.join(", ")} inside it` : ", nobody tracked inside"}`
        : drawing.shape === "circle"
          ? `a circle of ${drawing.radius} m at (${key.points[0]!.join(", ")}) m${drawing.inside.length > 0 ? `, around track${drawing.inside.length > 1 ? "s" : ""} ${drawing.inside.join(", ")}` : ""}`
          : drawing.shape === "label"
            ? `a label at (${key.points[0]!.join(", ")}) m, nearest ${nearWords(drawing.start?.nearest ?? [])}`
            : `from (${drawing.start?.at.join(", ")}) m at ${drawing.start?.t} s, nearest ${nearWords(drawing.start?.nearest ?? [])}, to (${drawing.end?.at.join(", ")}) m, nearest ${nearWords(drawing.end?.nearestWhenItAppears ?? [])} at ${drawing.start?.t} s and ${nearWords(drawing.end?.nearest ?? [])} at ${drawing.end?.t} s`;
    lines.push(
      `- \`${drawing.id}\`: ${drawing.kind}${drawing.kind !== drawing.shape ? ` (drawn as ${drawing.shape === "area" ? "an area" : `a ${drawing.shape}`})` : ""}${words}, ${drawing.colour}${drawing.dashed ? " dashed" : ""}, ${drawing.air !== null ? `in the air (a lofted ball, ${round(drawing.air, 1)} m high at the top)` : drawing.plane === "pitch" ? "drawn on the pitch" : "drawn on the screen"}, shows ${drawing.shows}${drawing.keys.length > 1 ? `, moving over ${drawing.keys.length} keyframes` : ""}: ${where}.${noteWords(drawing.note, drawing.noteOnScreen)}`,
    );
  }
  if (brief.skipped.length > 0) {
    lines.push("", "Drawings inside this moment that the 3D cannot carry:", "");
    for (const skipped of brief.skipped) lines.push(`- \`${skipped.id}\`: ${skipped.kind} from ${skipped.from} to ${skipped.to} s - ${skipped.reason}.${noteWords(skipped.note, skipped.noteOnScreen)}`);
  }
  lines.push("");
  return lines;
};

const describeNote = (note: ClipEdit["notes"][number]): string => `- at ${note.t} s: "${note.text}"${note.tags.length > 0 ? ` (tags: ${note.tags.join(", ")})` : ""}`;

/**
 * An entry as the brief shows it: without the previous run's summary and record, which the server keeps and the agent
 * never writes, and without the retired per-moment draw rate, which nothing reads.
 */
const withoutServerFields = (entry: MomentScene): MomentScene => {
  const { summary: _summary, directed: _directed, renderFps: _renderFps, ...rest } = entry;
  return rest;
};

/**
 * The existing entry as the brief shows it: without the words an older run
 * wrote into the 3D (ticket scl-7rb.18), which the renderer no longer draws
 * and the save refuses (`agentTextProblems`), so the agent cannot copy them
 * back. Identity and event labels stay: they are data.
 */
const withoutWords = (entry: MomentScene): MomentScene => {
  const { title: _title, header: _header, callouts: _callouts, ...rest } = entry;
  const drop = <T extends { label?: string }>(item: T): T => {
    const { label: _label, ...kept } = item;
    return kept as T;
  };
  return {
    ...rest,
    ...(entry.marks === undefined
      ? {}
      : {
          marks: entry.marks
            .filter((mark) => mark.kind !== "label")
            .map((mark) => {
              const { text: _text, ...kept } = mark;
              return kept;
            }),
        }),
    ...(entry.measurements === undefined ? {} : { measurements: entry.measurements.map(drop) }),
    ...(entry.metrics === undefined ? {} : { metrics: entry.metrics.map(drop) }),
    ...(entry.pacing === undefined ? {} : { pacing: entry.pacing.map(drop) }),
  };
};

/** The brief the agent starts from: the clip, the moment, the person's notes, the API. */
/** The brief's reminder of what the person set in the editor (look, players, their shot list, their ball), which the new entry must carry unchanged. */
const keptStyle = (entry: MomentScene): string => {
  const picked = [
    ...(entry.look !== undefined ? [`\`"look": "${entry.look}"\``] : []),
    ...(entry.players !== undefined ? [`\`"players": "${entry.players}"\``] : []),
    ...(entry.grass !== undefined ? [`\`"grass"\` exactly as below`] : []),
  ];
  const style = picked.length === 0 ? "" : ` The person picked ${picked.join(" and ")}: your entry must carry ${picked.length === 1 ? "it" : "them"} unchanged.`;
  const shots =
    entry.shotsBy === "person" && (entry.shots?.length ?? 0) > 0
      ? ` The person directed the camera themselves as camera POVs on the editor's timeline (\`"shotsBy": "person"\`): carry \`"shots"\` exactly as below and \`"shotsBy": "person"\` unchanged, and say in your summary that you kept their shots. Only when a note inside the moment asks you to redo the camera (for example "redo the camera", "change the shots", "new angles") write your own \`"shots"\` instead, leave out \`"shotsBy"\`, and say so.`
      : "";
  const customs = (entry.shots ?? []).filter((shot) => shot.shot === "custom");
  const custom =
    customs.length === 0
      ? ""
      : ` Their \`"custom"\` shot${customs.length === 1 ? "" : "s"} at ${customs.map((shot) => `${shot.t} s`).join(", ")} ${customs.length === 1 ? "is an angle" : "are angles"} they set by hand (in the 3D preview, or by dragging the POV's view cone on the pitch): keep ${customs.length === 1 ? "it" : "each"} with its \`"view"\` exactly as below even if you redo the other shots, unless a note asks you to change that angle.`;
  const ball = entry.corrections;
  const ballParts = [
    ...((ball?.ball?.length ?? 0) > 0 ? [`\`"corrections.ball"\` (${ball!.ball!.length} key${ball!.ball!.length === 1 ? "" : "s"})`] : []),
    ...((ball?.ballWith?.length ?? 0) > 0 ? [`\`"corrections.ballWith"\` (the ball at a player's feet)`] : []),
    ...((ball?.ballAir?.length ?? 0) > 0 ? [`\`"corrections.ballAir"\` (the ball in the air)`] : []),
  ];
  const person =
    entry.ballBy === "person" && ballParts.length > 0
      ? ` The person corrected the ball themselves in the editor's Ball mode (\`"ballBy": "person"\`): carry ${ballParts.join(", ")} exactly as below (keys with their \`"image"\`) and \`"ballBy": "person"\` unchanged, add your other corrections (\`merge\`, \`hide\`) beside them, time passes and shots against that ball, and say in your summary that you kept their ball. Only when a note inside the moment asks you to redo the ball (for example "redo the ball", "fix the ball", "the ball is wrong") write your own ball keys instead, leave out \`"ballBy"\`, and say so.`
      : "";
  return style + shots + custom + person;
};

export const writeBrief = (args: {
  clip: ClipDescription;
  edit: ClipEdit;
  scene: Scene3d;
  range: DirectRange;
  apiOrigin: string;
  /** The clip's tracking, which decides what the edited video plays in 3D. */
  tracking: ClipTracking;
  summary: Summary;
  drawings: DrawingsBrief;
}): string => {
  const { clip, edit, scene, range, apiOrigin, summary } = args;
  const id = clip.id;
  const inside = edit.notes.filter((note) => note.t >= range.from - 1e-6 && note.t <= range.to + 1e-6);
  const near = edit.notes.filter(
    (note) => !inside.includes(note) && note.t >= range.from - NOTE_CONTEXT_SECONDS && note.t <= range.to + NOTE_CONTEXT_SECONDS,
  );
  const existing = sceneFor(scene, range);
  const timeline = buildTimeline(edit, scene, pitchCameraRanges(args.tracking));
  const piece = timeline.pieces.find((candidate) => candidate.kind === "3d" && Math.abs(candidate.from - range.from) < 1e-6);
  const beats = momentBeats(range, existing, footageFreezesIn(edit.time, range));
  const api = (path: string) => `${apiOrigin}/api/clips/${id}${path}`;
  const lines = [
    `# Brief: 3D moment ${range.from}-${range.to} s of clip ${id}`,
    "",
    "## The clip",
    "",
    ...(clip.title !== undefined ? [`- The person's title for this clip: "${clip.title}".`] : []),
    `- Match: ${clip.match.home ?? "?"} v ${clip.match.away ?? "?"}${clip.match.competition?.name ? `, ${clip.match.competition.name}` : ""}${clip.match.minute && clip.match.minute !== "LIVE" ? `, minute ${clip.match.minute}` : ""}.`,
    clip.channel.source === "import"
      ? `- Imported from the file "${clip.channel.label ?? "?"}" (not recorded live)${clip.match.date ? `, match date ${clip.match.date}` : ""}, ${clip.quality.width ?? "?"}x${clip.quality.height ?? "?"} at ${clip.quality.fps ?? "?"} fps, ${clip.clip.durationSeconds} s long.`
      : `- Recorded ${clip.clip.endAt} from the channel "${clip.channel.label ?? "?"}", ${clip.quality.width ?? "?"}x${clip.quality.height ?? "?"} at ${clip.quality.fps ?? "?"} fps, ${clip.clip.durationSeconds} s long.`,
    "- The home team is listed first. Which shirt colour belongs to which club is not given anywhere: read it from the frames (the broadcast's score bug helps).",
    "",
    "## The moment",
    "",
    `- Source seconds ${range.from} to ${range.to} (${round(range.to - range.from)} s). Every time you write lies inside this range.`,
    piece !== undefined
      ? `- In the edited video it starts at ${round(piece.outFrom)} s and currently lasts ${round(piece.outTo - piece.outFrom)} s (fade ${beats.fade} s + move in ${round(beats.fly)} s, the play, move out ${round(beats.flyOut)} s + fade ${beats.fade} s).`
      : "- It is not inside the clip edit's trim: it does not show in the edited video.",
    ...(() => {
      const atStart = freezesAt(edit, range.from, SAME_INSTANT);
      const inside = footageFreezesIn(edit.time, range);
      return [
        ...(atStart.length > 0
          ? [`- The person froze the footage at its start (${range.from} s, hold ${round(atStart.reduce((sum, entry) => sum + entry.freeze.hold, 0))} s): the footage holds there with their drawings first, then the 3D fades in on that frozen instant.`]
          : []),
        ...(inside.length > 0
          ? [`- The person's own freezes inside it hold the 3D play (theirs win over a \`pacing\` freeze at the same instant, so do not add one there): ${inside.map((freeze) => `${freeze.at} s for ${round(freeze.hold)} s`).join(", ")}.`]
          : []),
      ];
    })(),
    `- The tracking covers it${summary.calibrated !== null ? `, calibrated on the pitch from ${summary.calibrated.from} to ${summary.calibrated.to} s` : " but no frame is calibrated: pitch positions are missing"}${summary.cuts.length > 0 ? `; the picture cuts at ${summary.cuts.join(", ")} s` : ""}.`,
    "",
    "## The brief: the notes inside this moment",
    "",
    ...(inside.length > 0 ? inside.map(describeNote) : ["- (none: tell the moment's story as you read it from the footage, and say so in your closing summary)"]),
    "",
    ...(near.length > 0 ? ["Notes just outside the moment (context only):", "", ...near.map(describeNote), ""] : []),
    ...(edit.notes.filter((note) => !inside.includes(note) && !near.includes(note)).length > 0
      ? ["Other notes of the clip (background):", "", ...edit.notes.filter((note) => !inside.includes(note) && !near.includes(note)).map(describeNote), ""]
      : []),
    ...drawingLines(args.drawings),
    "## No words in the 3D",
    "",
    "- The 3D shows no words but the person's own (their notes shown on screen, their tag and text shapes). Write no `title`, `header` or `callouts`, no `label` marks, no `text` on a mark, and no `label` on a measurement, a metric or a pace: the save refuses them (422). Identity labels and event labels are fine: they are data, never drawn.",
    "- Numbers are allowed only where a note of the person's asks for that measurement (\"show his speed\", \"how far\"): then a `speed` or `distance` measurement shows the measured number alone. Without such a note, add no measurement boxes.",
    "- Everything else stays: the camera, the ball, rings, run lines, wordless marks (arrows, lines, zones, circles), events (they drive kicks and, with the ball-trail overlay, the ball's trail), corrections. Marks, rings, measurements and run lines are optional overlays, hidden unless the person switches them on.",
    "",
    "## The info card",
    "",
    "- The info card (clock and timeline, and a headline number) is off unless the entry sets `\"panel\": true`. Set it only when a note inside this moment asks for a timeline, stats or the number; otherwise leave `panel` out, even when the existing entry has it. Write `events` either way; write `metrics` (value and unit, no label) only when the card is on.",
    "",
    "## What exists already",
    "",
    existing === undefined
      ? "- No scene entry for this moment yet: it plays with defaults (every tracked person, the ball, a default camera)."
      : `- A scene entry already exists for this moment (below, with the words an earlier run wrote taken out: the 3D no longer draws them). Replace it with a better one; keep what is right in it.${keptStyle(existing)}\n\n\`\`\`json\n${JSON.stringify(withoutWords(withoutServerFields(existing)), null, 1)}\n\`\`\``,
    "",
    "## Files here",
    "",
    "- `tracking-summary.json`: every tracked person and the ball every 0.2 s (its `about` explains the fields).",
    "- `drawings.json`: the person's drawings inside this moment on the pitch (every point in metres, every keyframe), the same shapes the 3D draws.",
    "- Save the frames you fetch in this folder (`frames/` and `check/` already exist), then Read them to look at them.",
    "",
    "## The API (this server, use curl)",
    "",
    "- Run every curl as its own plain command from this folder, exactly in the shape below: one `curl` per Bash call, no `cd`, `mkdir`, `for` loops, `;`, `&&` or pipes. Anything else is refused by the permission mode; read files with Read.",
    `- A frame with the tracking drawn on it (box, track id, team letter, ball): \`curl -s -o frames/t19.4.png '${api("/frame?t=19.4&w=1280&tracks=1")}'\``,
    `- The same frame clean, bigger, to read shirt numbers: \`curl -s -o frames/c19.4.png '${api("/frame?t=19.4&w=1920")}'\``,
    `- The full tracking slice if the summary is not enough (large): \`curl -s -o tracking.json '${api(`/tracking?from=${range.from}&to=${range.to}`)}'\``,
    "- The format of what you write is `clip-scene3d-format.md` here (read it before writing); the tracking's is `clip-tracking-format.md`.",
    `- Save your entry (replaces any entry overlapping it, keeps the others): \`curl -s -X PUT -H 'content-type: application/json' --data-binary @entry.json '${api("/scene3d/moment")}'\` - 200 answers the whole saved document, 422 answers \`{problems: [{path, message}]}\`.`,
    `- A still of the edited video as it will render (3D included), at a SOURCE time inside the moment: \`curl -s -o check/t20.png '${api("/frame?edit=1&t=20&w=1280")}'\` - takes about 10 s each.`,
    `- The same still at an OUTPUT time of the edited video (to see a freeze or a replay): \`curl -s -o check/o30.png '${api("/frame?edit=1&out=30&w=1280")}'\`.`,
  ];
  return `${lines.join("\n")}\n`;
};

// ---------- the agent run ----------

type Progress = { stage: string; steps: number };

/** A plain-words line for one tool call of the agent's stream. */
const describeTool = (name: string, input: Record<string, unknown>): string => {
  if (name === "Bash") {
    const command = typeof input["command"] === "string" ? input["command"] : "";
    if (command.includes("/scene3d/moment")) return "Saving the scene";
    if (command.includes("edit=1")) return "Checking a rendered still";
    if (command.includes("tracks=1")) return "Looking at the tracked players";
    if (command.includes("/frame")) return "Looking at the footage";
    if (command.includes("/tracking")) return "Reading the tracking";
    return "Working";
  }
  if (name === "Read") {
    const file = typeof input["file_path"] === "string" ? input["file_path"] : "";
    if (/\.png$|\.jpe?g$/i.test(file)) return file.includes("check") ? "Checking a rendered still" : "Looking at a frame";
    if (file.includes("tracking")) return "Reading the tracking";
    return "Reading the brief";
  }
  if (name === "Write") return "Writing the scene";
  return "Working";
};

/** The agent's closing words as the editor shows them: plain text, Markdown emphasis and headings dropped. */
const plainText = (text: string): string =>
  text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .trim();

type AgentOutcome = { ok: true; costUsd: number | null; turns: number | null; summary: string } | { ok: false; message: string };

/**
 * Runs `$0 "$@"` for as long as this server lives: the server holds the other
 * end of its stdin, and when it goes down the whole process group is killed, so no
 * agent keeps spending for a server that is not there to take its work.
 */
const WITH_SERVER = `exec 3<&0
"$0" "$@" 3<&- </dev/null & agent=$!
(read -r _ <&3; kill -9 -$$) >/dev/null 2>&1 & guard=$!
wait $agent; code=$?
kill -9 $guard 2>/dev/null
exit $code`;

/** Runs `claude -p` in the workspace; the transcript goes to `transcript.jsonl` there. */
const runAgent = async (
  config: DirectorConfig,
  workspace: string,
  task: string,
  systemPrompt: string,
  onProgress: (progress: Progress) => void,
  isCancelled: () => boolean,
): Promise<AgentOutcome> => {
  const { createWriteStream } = await import("node:fs");
  const transcript = createWriteStream(join(workspace, "transcript.jsonl"));
  const stderrLog = createWriteStream(join(workspace, "stderr.log"));
  const args = [
    "-p",
    task,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    config.model,
    "--append-system-prompt",
    systemPrompt,
    // Only what the job needs: curl against this server, reading the frames it saved, writing and editing its entry.
    "--tools",
    "Bash,Read,Write,Edit",
    "--allowedTools",
    "Bash(curl:*)",
    "Read",
    "Write",
    "Edit",
    "--permission-mode",
    "dontAsk",
    "--strict-mcp-config",
    "--safe-mode",
    "--no-session-persistence",
    "--max-budget-usd",
    String(config.budgetUsd),
  ];
  return new Promise<AgentOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: AgentOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(cancelPoll);
      transcript.end();
      stderrLog.end();
      resolve(outcome);
    };
    const child = spawn("/bin/sh", ["-c", WITH_SERVER, config.claude, ...args], { cwd: workspace, stdio: ["pipe", "pipe", "pipe"], env: agentEnv(), detached: true });
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      kill();
      finish({ ok: false, message: `The agent ran past its time limit of ${Math.round(config.timeoutMs / 60_000)} minutes and was stopped.` });
    }, config.timeoutMs);
    const cancelPoll = setInterval(() => {
      // It ends when the process is really gone (`close` below).
      if (isCancelled()) kill();
    }, 250);
    let steps = 0;
    let buffer = "";
    let result: { is_error?: boolean; result?: string; total_cost_usd?: number; num_turns?: number; subtype?: string } | null = null;
    let lastText = "";
    child.stdout.on("data", (chunk: Buffer) => {
      transcript.write(chunk);
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line === "") continue;
        let event: { type?: string; message?: { content?: unknown }; [key: string]: unknown };
        try {
          event = JSON.parse(line) as typeof event;
        } catch {
          continue;
        }
        if (event.type === "assistant" && Array.isArray(event.message?.content)) {
          for (const block of event.message.content as { type?: string; name?: string; input?: Record<string, unknown>; text?: string }[]) {
            if (block.type === "tool_use") {
              steps += 1;
              onProgress({ stage: describeTool(block.name ?? "", block.input ?? {}), steps });
            } else if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") lastText = block.text.trim();
          }
        } else if (event.type === "result") result = event as typeof result;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => stderrLog.write(chunk));
    child.on("error", (error) => finish({ ok: false, message: error.message }));
    child.on("close", (code) => {
      if (isCancelled()) finish({ ok: false, message: "The agent was stopped." });
      else if (result !== null && result.is_error !== true && result.subtype === "success") {
        finish({ ok: true, costUsd: result.total_cost_usd ?? null, turns: result.num_turns ?? null, summary: plainText(result.result ?? lastText) });
      } else if (result !== null) {
        const why = result.subtype === "error_max_budget_usd" ? `it reached its spending cap of $${config.budgetUsd}` : (result.result ?? result.subtype ?? "an error");
        finish({ ok: false, message: `The agent stopped: ${why}.` });
      } else if (code === 127) finish({ ok: false, message: `The agent command "${config.claude}" was not found on this server (SCORELINE_CLAUDE).` });
      else finish({ ok: false, message: `The agent exited ${code ?? "abnormally"} without a result (see stderr.log in its workspace).` });
    });
  });
};

// ---------- the jobs ----------

type Job = { status: DirectStatus["job"]; cancelled: boolean; finished: Promise<DirectEnd> | null };

export const createDirectorJobs = (config: DirectorConfig, library: DirectLibrary, ensureTracking: EnsureTracking) => {
  const jobs = new Map<string, Job>();
  let availability: { at: number; why: string | null } | null = null;

  const available = async (fresh = false): Promise<string | null> => {
    if (fresh || availability === null || Date.now() - availability.at > AVAILABILITY_TTL_MS) {
      availability = { at: Date.now(), why: await checkClaude(config.claude) };
    }
    return availability.why;
  };

  const running = (): [string, Job] | null => {
    for (const entry of jobs) if (entry[1].status.state === "running") return entry;
    return null;
  };

  const status = async (id: string): Promise<DirectStatus> => {
    const why = await available();
    return { available: why === null, unavailable: why, job: jobs.get(id)?.status ?? { state: "idle" } };
  };

  const readTracking = (library: DirectLibrary, id: string): Promise<ClipTracking | null> =>
    readFile(library.trackingPath(id), "utf8").then(
      (text) => JSON.parse(text) as ClipTracking,
      () => null,
    );

  const run = async (id: string, range: DirectRange, job: Job, scope: DirectScope | null): Promise<DirectEnd> => {
    const source = scope?.library ?? library;
    const startedAt = new Date();
    const set = (patch: Partial<Extract<DirectStatus["job"], { state: "running" }>>) => {
      if (job.status.state === "running") job.status = { ...job.status, ...patch };
    };
    let workspace: string | null = null;
    try {
      const found = await source.readEdit(id);
      const clip = await source.describe(id);
      if (found === null || clip === null) throw new Error("No such clip.");
      // 1. The tracking the moment needs, measured first when the planner says so.
      const uncalibrated = (reason: string) => new Error(`${reason} Without it the players cannot be placed on the pitch (Clip edit · Pitch calibration).`);
      const digest = await source.trackingDigest(id);
      const plan = planTracking(found.edit, digest, range);
      if (scope !== null) {
        if (digest === null || !hasPitchCamera(digest.cameras, range)) throw new Error("The moment has no tracking the agent can use.");
      } else if (plan.calibration.state === "needed") throw uncalibrated(plan.calibration.reason);
      else if (plan.tracking.state === "needed") {
        set({ phase: "tracking", stage: "Tracking the moment first", progress: 0 });
        await ensureTracking(id, { from: Math.max(0, range.from - MOMENT_LEAD), to: range.to + MARGIN }, (progress, stage) => set({ progress, stage: `Tracking: ${stage}` }), () => job.cancelled);
        if (job.cancelled) throw new Error("Cancelled.");
        const measured = await source.trackingDigest(id);
        if (measured === null || !hasPitchCamera(measured.cameras, range)) throw uncalibrated("The moment was tracked, but no pitch calibration belongs to its shot. Set one inside the moment.");
      }
      const tracking = await readTracking(source, id);
      if (tracking === null) throw new Error("The moment has no tracking.");
      set({ phase: "directing", stage: "Preparing the brief", progress: null });
      // 2. The workspace.
      const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
      workspace = join(config.workDir, id, `${range.from}-${range.to}-${stamp}`);
      await mkdir(join(workspace, "frames"), { recursive: true });
      await mkdir(join(workspace, "check"), { recursive: true });
      const scene = (await source.readScene3d(id))?.scene ?? { version: 1 as const, clipId: id, moments: [] };
      const summary = summariseTracking(tracking, range);
      await writeFile(join(workspace, "tracking-summary.json"), `${JSON.stringify(summary)}\n`);
      const drawings = describeDrawings(found.edit, scene, range, tracking, tracking.source.width / tracking.source.height);
      await writeFile(join(workspace, "drawings.json"), `${JSON.stringify(drawings, null, 1)}\n`);
      await writeFile(join(workspace, "brief.md"), writeBrief({ clip, edit: found.edit, scene, range, apiOrigin: scope?.apiOrigin ?? config.apiOrigin, tracking, summary, drawings }));
      for (const file of config.formatFiles) await writeFile(join(workspace, basename(file)), await readFile(file, "utf8"));
      const prompt = await readFile(config.promptFile, "utf8");
      // 3. The agent.
      set({ stage: "Starting the agent" });
      if (job.cancelled) throw new Error("The agent was stopped.");
      const before = await stat(source.scene3dPath(id)).catch(() => null);
      const outcome = await runAgent(
        config,
        workspace,
        `Direct the 3D moment ${range.from}-${range.to} s of clip ${id}. Your brief is brief.md in the current folder; start there.`,
        prompt,
        (progress) => set({ stage: progress.stage, steps: progress.steps }),
        () => job.cancelled,
      );
      if (!outcome.ok) throw new Error(outcome.message);
      // 4. It must actually have saved this moment's entry.
      const after = await stat(source.scene3dPath(id)).catch(() => null);
      const saved = (await source.readScene3d(id))?.scene;
      const entry: MomentScene | undefined = saved === undefined ? undefined : sceneFor(saved, range);
      if (after === null || (before !== null && after.mtimeMs <= before.mtimeMs) || entry === undefined) {
        throw new Error("The agent finished without saving a scene entry for this moment.");
      }
      // 5. Its closing words stay with the entry it wrote (the edited video's notes carry them), and so does what it was
      // given: notes and drawings saved while it worked were not, so they read as a change.
      await keepRecord(source, id, range, outcome.summary, { ...range, brief: briefFingerprint(found.edit, range) });
      const result: Extract<DirectStatus["job"], { state: "done" }> = {
        state: "done",
        range,
        finishedAt: new Date().toISOString(),
        seconds: Math.round((Date.now() - startedAt.getTime()) / 100) / 10,
        costUsd: outcome.costUsd,
        turns: outcome.turns,
        summary: outcome.summary,
        workspace,
      };
      await writeFile(join(workspace, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
      job.status = result;
      console.log(`${result.finishedAt} directed ${id} ${range.from}-${range.to}: ${result.seconds}s, $${result.costUsd ?? "?"}, ${result.turns ?? "?"} turns (${workspace})`);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failed: DirectEnd = { state: "failed", range, finishedAt: new Date().toISOString(), message, workspace };
      job.status = failed;
      if (workspace !== null) await writeFile(join(workspace, "result.json"), `${JSON.stringify(failed, null, 2)}\n`).catch(() => undefined);
      console.error(`${new Date().toISOString()} directing failed for ${id} ${range.from}-${range.to}: ${message}`);
      return failed;
    }
  };

  /**
   * Stores the agent's summary in the entry it saved (`summary`, ticket
   * scl-7rb.16) and what the run was given (`directed`, ticket scl-hyt.4). A summary that no longer validates (too long) is cut to the
   * limit; a write that still fails is logged and the run stays done - the
   * scene the agent wrote is what matters.
   */
  const keepRecord = async (library: DirectLibrary, id: string, range: DirectRange, summary: string, directed: DirectedFrom): Promise<void> => {
    const words = summary.trim();
    const kept = words.length > MAX_SUMMARY ? `${words.slice(0, MAX_SUMMARY - 1)}…` : words;
    const outcome = await library.updateScene3d(id, (scene) => {
      const entry = sceneFor(scene, range);
      if (entry === undefined) return null;
      const next = { ...entry, directed };
      if (kept === "") delete next.summary;
      else next.summary = kept;
      return { ...scene, moments: scene.moments.map((candidate) => (candidate === entry ? next : candidate)) };
    });
    if (outcome.kind !== "saved") console.error(`${new Date().toISOString()} could not keep the director's record for ${id}: ${JSON.stringify(outcome)}`);
  };

  /** Starts directing one 3D moment of the clip edit (`range` must be one). */
  const start = async (id: string, range: DirectRange, scope: DirectScope | null = null): Promise<DirectStart> => {
    const found = await (scope?.library ?? library).readEdit(id);
    if (found === null) return { kind: "no-clip" };
    const moment = found.edit.time.find((effect) => effect.kind === "3d" && Math.abs(effect.from - range.from) < 1e-3 && Math.abs(effect.to - range.to) < 1e-3);
    if (moment === undefined) return { kind: "no-moment" };
    const busy = running();
    if (busy !== null) return { kind: "busy", clipId: busy[0], status: await status(busy[0]) };
    const why = await available(true);
    if (why !== null) return { kind: "unavailable", message: why };
    const raced = running();
    if (raced !== null) return { kind: "busy", clipId: raced[0], status: await status(raced[0]) };
    const job: Job = {
      status: { state: "running", range, startedAt: new Date().toISOString(), phase: "directing", stage: "Starting", progress: null, steps: 0 },
      cancelled: false,
      finished: null,
    };
    jobs.set(id, job);
    const begun = job.status;
    job.finished = run(id, range, job, scope);
    return { kind: "started", status: { available: true, unavailable: null, job: begun }, finished: job.finished };
  };

  /** The clip's agent run while it is going, else null. */
  const active = (id: string): Extract<DirectStatus["job"], { state: "running" }> | null => {
    const now = jobs.get(id)?.status;
    return now?.state === "running" ? now : null;
  };

  /** Stops the clip's agent; its `finished` settles once the process is gone. What it did stays in its workspace. */
  const stop = (id: string): void => {
    const job = jobs.get(id);
    if (job !== undefined) job.cancelled = true;
  };

  /** Stops the clip's run (it is being deleted) and removes its workspaces. */
  const cancel = async (id: string): Promise<void> => {
    const job = jobs.get(id);
    stop(id);
    await job?.finished;
    jobs.delete(id);
    await rm(join(config.workDir, id), { recursive: true, force: true }).catch(() => undefined);
  };

  return { start, status, active, available, stop, cancel };
};

export type DirectorJobs = ReturnType<typeof createDirectorJobs>;
