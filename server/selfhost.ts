/**
 * The self-hosted production server: one Node process, one port, one origin.
 *
 * Serves everything the app needs on the home server's LAN origin:
 *
 *   - the static client build (npm run build -> dist/), with the SPA
 *     fallback the app's path-shaped deep links need;
 *   - the three same-origin API endpoints by delegating to the single
 *     implementation in server/endpoints.ts (the same code the Vite dev
 *     middleware and the Vercel Edge functions run, so no surface drifts):
 *     /api/config, /api/probe-player, /api/resolve-redirect;
 *   - the media worker's two routes (the rung-3 player proxy and the /mp
 *     media rescue), ported in server/media-worker.ts, at their
 *     path-mirrored shapes /{lang}/player.html and /mp;
 *   - the clip recorder (server/recorder.ts): /mp keeps a rolling buffer
 *     per recording session, and POST /api/clips turns the trailing 40
 *     seconds into a Clip package in the Clip library
 *     (SCORELINE_CLIP_LIBRARY, default ./clips next to the build);
 *   - the tim proxy (server/tim-proxy.ts): /tim/play serves a tim channel's
 *     play page from this origin, /tim-mp rescues its playlist and decodes
 *     its PNG-disguised segments to MPEG-TS (feeding the recorder too), and
 *     /tim/status tells the app whether the proxied mount reached playback;
 *   - the Clip library's read side (server/clip-library.ts) for the Clips
 *     screen: GET /api/clips lists every package newest first with the
 *     library's total size, GET /api/clips/<id>/video streams the .mp4 with
 *     Range support (`?download=<name>` makes it an attachment), and
 *     DELETE /api/clips/<id> removes every file of a package, PATCH
 *     /api/clips/<id> {title} names it (ticket scl-7rb.23);
 *   - Import (ticket scl-7rb.23, server/clip-import.ts): /api/imports takes
 *     a video file in resumable chunks and converts it into a Clip package;
 *   - the clip edit (ticket scl-lvy.4, docs/clip-edit-format.md): GET and PUT
 *     /api/clips/<id>/edit read and write `<id>.edit.json` (PUT validates
 *     with the shared validator and answers 422 with `{problems: [{path,
 *     message}]}`), and GET /api/clips/<id>/frame?t=<seconds>&w=<px> answers
 *     a PNG of the clip's source frame at that time;
 *   - the render (ticket scl-lvy.8, server/clip-render.ts): POST
 *     /api/clips/<id>/render starts rendering the clip edit into the edited
 *     video `<id>.edited.mp4`, or with `{"resolution": "draft"}` into the
 *     720p Draft video `<id>.draft.mp4` (ticket scl-hyt.3), whose routes are
 *     the ones below with `draft` for `edited`; GET reports idle | running (progress) | done
 *     | failed; GET /api/clips/<id>/edited streams it (Range, `?download=`),
 *     DELETE /api/clips/<id>/edited removes it with its notes; GET
 *     /api/clips/<id>/edited/notes answers the notes JSON the render wrote
 *     beside it (ticket scl-7rb.16) and /edited/zip both as one `.zip`
 *     (`?download=<name>`); `frame?edit=1` (with
 *     `t=` source seconds or `out=` edited-video seconds) is a still with
 *     the camera and drawings applied by the render's own compositor;
 *   - the tracking (ticket scl-99s.1, server/clip-track.ts,
 *     docs/clip-tracking-format.md): POST /api/clips/<id>/track starts
 *     measuring the clip into `<id>.tracking.json` (one tracking at a time),
 *     GET reports idle | running (progress, stage) | done | failed, and
 *     GET /api/clips/<id>/tracking answers the document itself
 *     (`?from=&to=` a slice of it: one 3D moment's frames and samples);
 *     a POST body `{from, to}` tracks only that 3D moment plus a second
 *     each side and merges it in (ticket scl-99s.2); `where: "mac"` runs it
 *     on the Mac track worker, DELETE stops it, and GET adds `mac`
 *     `{connected, name}` (ticket scl-7rb.10, server/track-remote.ts: the
 *     worker connects out through `/api/track-worker/...`);
 *   - the 3D grass (ticket scl-7rb.2, server/clip-grass.ts): GET
 *     /api/clips/<id>/grass?from=&to= answers `{grass}`, the colours and
 *     mowing stripes the 3D moment's pitch takes from its footage (null
 *     when the frames show too little grass);
 *   - the 3D scene (ticket scl-99s.2, docs/clip-scene3d-format.md):
 *     GET/PUT /api/clips/<id>/scene3d read and write `<id>.scene3d.json`
 *     (PUT validates and answers 422 with `{problems: [{path, message}]}`);
 *     the edited-video render draws the clip edit's 3D moments from it
 *     through `/scene3d.html` in headless Chromium; PUT
 *     /api/clips/<id>/scene3d/moment saves one moment's entry alone;
 *   - the plan (ticket scl-hyt.4, server/clip-plan.ts): GET
 *     /api/clips/<id>/plan answers what each 3D moment (pitch calibration,
 *     Tracking, the agent) and each edited video needs, and why;
 *   - the director agent (ticket scl-99s.3, server/clip-direct.ts):
 *     POST /api/clips/<id>/direct {from, to} runs `claude -p` to write that
 *     3D moment's scene entry, GET reports availability and progress;
 *     `frame?tracks=1` draws the tracking's ids on a source frame;
 *   - the run (ticket scl-hyt.5, server/clip-run.ts): POST
 *     /api/clips/<id>/run does the ticked Tracks and agent runs and one
 *     render from a snapshot of the clip, GET reports every step, DELETE
 *     stops it. Its agent works on `/api/runs/<run id>/api/clips/<id>/...`.
 *
 * The whole point of this shape is EGRESS: the source's media CDN only
 * serves video segments to clean residential IPs (measured 2026-12-13 -
 * datacenter, mobile CGNAT and every rented pool are refused), and this
 * server runs ON the home connection. Every upstream fetch it makes -
 * player page, probe, playlist, segment - leaves through the home line,
 * and playlist+segments ride the same origin and IP, which the media
 * host's session binding requires. Never put a proxy, CDN or hosted
 * function in front of this server's upstream fetches.
 *
 * Because the adapter IS the media worker (same origin), /api/config
 * self-seeds SCORELINE_MEDIA_WORKER_URL with the request's own origin when
 * the env var is unset - so the app's player mode arms itself with zero
 * configuration. An explicitly set variable always wins (a staged rollout
 * switch, same as the Vercel deployment).
 *
 * Runtime: plain Node 20+, no dependencies - the handlers use only Web
 * APIs (Request/Response/fetch), which Node's runtime provides natively.
 * Build: `npm run build:server` (tsconfig.server.json) emits this file and
 * its siblings to server-dist/server/ (and the shared/ modules they import
 * to server-dist/shared/); run `node server-dist/server/selfhost.js`.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { stat, readFile } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { configEndpoint, probePlayerEndpoint, resolveRedirectEndpoint } from "./endpoints.js";
import { workerRouter } from "./media-worker.js";
import { createRecorder, recorderConfigFrom, type ClipOutcome, type ClipRequest } from "./recorder.js";
import { createClipLibrary, isPackageId, sceneVersion, safeDownloadBase, safeDownloadName } from "./clip-library.js";
import { createRenderer, type RendererConfig } from "./clip-render.js";
import { createRuns } from "./clip-run.js";
import type { RunRequest } from "../shared/clip-run.js";
import { FPS_3D_VALUES, RESOLUTIONS, type Fps3d, type Resolution } from "../shared/clip-render-options.js";
import { planClip } from "./clip-plan.js";
import { createTrackingJobs, modelsDirFrom } from "./clip-track.js";
import { createTrackWorkerHub } from "./track-remote.js";
import { createBallPassJobs } from "./clip-ballpass.js";
import { MOMENT_LEAD, MOMENT_MARGIN, sliceTracking, type ClipTracking } from "../shared/clip-tracking.js";
import { createDirectorJobs, directorConfigFrom, type EnsureTracking } from "./clip-direct.js";
import { drawTrackingOverlay } from "./tracking-overlay.js";
import { CLIP_FONT_FILE } from "../shared/clip-scene.js";
import { forwardTimAsset, isTimRoute, timAssetOrigin, timRouter } from "./tim-proxy.js";
import { createImports } from "./clip-import.js";

type Env = Record<string, string | undefined>;

const PORT = Number.parseInt((process.env["PORT"] ?? "5188").trim(), 10) || 5188;

/** Repo root (the parent of server-dist/, where dist/ sits next to it; this file is server-dist/server/selfhost.js). */
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const STATIC_DIR = resolve(process.env["SCORELINE_STATIC_DIR"] ?? join(REPO_ROOT, "dist"));
const SPA_INDEX = join(STATIC_DIR, "index.html");

const PAGE_ROUTE = /^\/[a-z][a-z]\/player\.html$/;

const recorderConfig = recorderConfigFrom(process.env, REPO_ROOT);
const recorder = createRecorder(recorderConfig);
const clipLibrary = createClipLibrary(recorderConfig.libraryDir, { ffmpeg: recorderConfig.ffmpeg });

/** The one text font of clip edits: the client build's copy, or public/ when running from a checkout without a build. */
const CLIP_FONT_PATH = [join(STATIC_DIR, CLIP_FONT_FILE), join(REPO_ROOT, "public", CLIP_FONT_FILE)].find((file) => existsSync(file)) ?? join(STATIC_DIR, CLIP_FONT_FILE);
const rendererConfig: RendererConfig = {
  ffmpeg: recorderConfig.ffmpeg,
  ffprobe: recorderConfig.ffprobe,
  fontFile: CLIP_FONT_PATH,
  libraryDir: recorderConfig.libraryDir,
  // 3D moments are drawn by this server's own /scene3d.html in headless Chromium.
  scenePageUrl: `http://127.0.0.1:${PORT}/scene3d.html`,
  chromium: (process.env["SCORELINE_CHROMIUM"] ?? "").trim() || null,
};
const clipRenderer = createRenderer(rendererConfig, clipLibrary);

/** Import (ticket scl-7rb.23, server/clip-import.ts): resumable uploads of video files, converted into Clip packages one at a time. */
const imports = createImports({ ffmpeg: recorderConfig.ffmpeg, ffprobe: recorderConfig.ffprobe, libraryDir: recorderConfig.libraryDir, minFreeBytes: recorderConfig.minFreeBytes });

/** Track on the Mac (ticket scl-7rb.10, server/track-remote.ts): a worker on the LAN connects out to this server and takes Track jobs. */
const macWorkers = createTrackWorkerHub();

/** The tracking job (ticket scl-99s.1, server/clip-track.ts): `<id>.tracking.json` next to the clip. */
const trackerConfig = { ffmpeg: recorderConfig.ffmpeg, ffprobe: recorderConfig.ffprobe, modelsDir: modelsDirFrom(process.env, REPO_ROOT), libraryDir: recorderConfig.libraryDir };
const tracking = createTrackingJobs(trackerConfig, clipLibrary, macWorkers);

/** The ball pass (ticket scl-7rb.21, server/clip-ballpass.ts): `<id>.ballpass.json`, what the crop frame's Follow ball follows. */
const ballPasses = createBallPassJobs(trackerConfig, clipLibrary, macWorkers);

/**
 * Tracks a stretch for the director (ticket scl-99s.3) through the same
 * one-at-a-time tracking jobs the Track button uses: waits for another
 * clip's tracking to finish first, then for this one.
 */
const ensureTracking: EnsureTracking = async (id, range, onProgress, isCancelled) => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  for (;;) {
    if (isCancelled()) return;
    const started = await tracking.start(id, range);
    if (started.kind === "no-clip") throw new Error("No such clip.");
    if (started.kind === "no-worker") throw new Error("No Mac track worker is connected.");
    if (started.kind === "started") break;
    onProgress(0, `waiting for clip ${started.clipId}'s tracking`);
    await sleep(2000);
  }
  for (;;) {
    await sleep(1000);
    const status = await tracking.status(id);
    if (status.state === "running") onProgress(status.progress, status.stage);
    else if (status.state === "failed") throw new Error(`Tracking failed: ${status.message}`);
    else return;
    if (isCancelled()) {
      tracking.cancel(id);
      return;
    }
  }
};

/** The director agent (ticket scl-99s.3, server/clip-direct.ts): `claude -p` writes a 3D moment's scene entry through this server's API. */
const OWN_ORIGIN = `http://127.0.0.1:${PORT}`;
const director = createDirectorJobs(directorConfigFrom(process.env, REPO_ROOT, OWN_ORIGIN), clipLibrary, ensureTracking);

/** The one-press run (ticket scl-hyt.5, server/clip-run.ts): Track, the agent and one render from a snapshot of the clip. */
const runs = createRuns({ library: clipLibrary, rendererConfig, tracking, director, renderer: clipRenderer, origin: OWN_ORIGIN });

/** `/api/clips/<id>/video` and `/api/clips/<id>`: one package of the Clip library. */
const CLIP_VIDEO_ROUTE = /^\/api\/clips\/([^/]+)\/video$/;
const CLIP_ROUTE = /^\/api\/clips\/([^/]+)$/;
const CLIP_EDIT_ROUTE = /^\/api\/clips\/([^/]+)\/edit$/;
const CLIP_FRAME_ROUTE = /^\/api\/clips\/([^/]+)\/frame$/;
const CLIP_RENDER_ROUTE = /^\/api\/clips\/([^/]+)\/render$/;
/** The full-resolution edited video (`edited`) and the 720p Draft video (`draft`, ticket scl-hyt.3). */
const CLIP_EDITED_ROUTE = /^\/api\/clips\/([^/]+)\/(edited|draft)$/;
/** An edited video's notes alone (`notes`) or zipped with the video (`zip`), ticket scl-7rb.16. */
const CLIP_EDITED_NOTES_ROUTE = /^\/api\/clips\/([^/]+)\/(edited|draft)\/(notes|zip)$/;
const resolutionOf = (part: string | undefined): Resolution => (part === "draft" ? "draft" : "full");
const CLIP_TRACK_ROUTE = /^\/api\/clips\/([^/]+)\/track$/;
const CLIP_TRACKING_ROUTE = /^\/api\/clips\/([^/]+)\/tracking$/;
/** The ball pass job (`ballpass`) and its document (`ballpass.json`), ticket scl-7rb.21. */
const CLIP_BALLPASS_ROUTE = /^\/api\/clips\/([^/]+)\/ballpass$/;
const CLIP_BALLPASS_DOC_ROUTE = /^\/api\/clips\/([^/]+)\/ballpass\.json$/;
const CLIP_GRASS_ROUTE = /^\/api\/clips\/([^/]+)\/grass$/;
const CLIP_SCENE3D_ROUTE = /^\/api\/clips\/([^/]+)\/scene3d$/;
const CLIP_SCENE3D_MOMENT_ROUTE = /^\/api\/clips\/([^/]+)\/scene3d\/moment$/;
/** `/api/clips/<id>/plan`: what each 3D moment and each edited video needs, and why (server/clip-plan.ts). */
const CLIP_PLAN_ROUTE = /^\/api\/clips\/([^/]+)\/plan$/;
const CLIP_DIRECT_ROUTE = /^\/api\/clips\/([^/]+)\/direct$/;
const CLIP_RUN_ROUTE = /^\/api\/clips\/([^/]+)\/run$/;
/**
 * `/api/runs/<run id>/api/clips/<id>/...`: what a run's agent is given instead of the live clip's address. The same
 * handlers answer it over the run's snapshot, for the routes its brief names and no others.
 */
const RUN_SCOPE_ROUTE = /^\/api\/runs\/([0-9a-f-]{36})(\/api\/clips\/([^/]+)\/(frame|tracking|scene3d|scene3d\/moment|edit|grass))$/;
const RUN_BUSY = "This clip has a run going (Make 3D / Update video). Wait for it, or stop it first.";

/** Extension -> content-type for the static build's outputs and public/. */
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
  ".glb": "model/gltf-binary",
};

const mimeFor = (filePath: string): string => MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";

/**
 * Builds a Web Request from the Node request, keeping the real host so the
 * handlers' origin-derived behavior (the probe's Referer, the playlist
 * rewriter's absolute /mp URLs, the config's self-seeded worker URL) is
 * exactly what the client sees. A trusted x-forwarded-proto wins (Dokploy
 * may put a proxy in front one day); the published-port direct access this
 * deployment actually uses carries none and stays http.
 */
const requestFrom = (req: IncomingMessage): Request => {
  const proto = ((req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0] ?? "http").trim() || "http";
  const host = (req.headers["host"] as string | undefined) ?? `localhost:${PORT}`;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers[key] = value;
    else if (Array.isArray(value)) headers[key] = value.join(", ");
  }
  return new Request(`${proto}://${host}${req.url ?? "/"}`, { method: "GET", headers });
};

/**
 * The env /api/config serves. process.env plus the self-seeded media
 * worker URL: this server is the media worker, so when the variable is
 * unset the request's own origin is the honest answer and the app's player
 * mode arms without any configuration step.
 */
const configEnvFor = (origin: string): Env => {
  const env: Env = { ...process.env };
  if ((env["SCORELINE_MEDIA_WORKER_URL"] ?? "").trim() === "") env["SCORELINE_MEDIA_WORKER_URL"] = origin;
  // This adapter is the only deployment with the clip recorder.
  env["SCORELINE_RECORDER"] = "1";
  return env;
};

/** Streams a Web Response (the handlers' only output shape) onto the Node response. */
const sendResponse = async (res: ServerResponse, response: Response): Promise<void> => {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  if (response.body === null) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  // A gone client (the player aborted the request, a seek cancelled the
  // segment) must free the upstream socket too - the session binding makes
  // every upstream fetch count.
  res.on("close", () => {
    if (!res.writableEnded) void reader.cancel().catch(() => undefined);
  });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await once(res, "drain");
    }
    res.end();
  } catch (error) {
    res.destroy(error instanceof Error ? error : undefined);
  }
};

const json = (res: ServerResponse, status: number, body: unknown): void => {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(text);
};

/** Resolves a static file path, or null when it escapes the static dir / has no file. */
const staticFileFor = async (pathname: string): Promise<{ file: string; cached: boolean } | null> => {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const file = join(STATIC_DIR, decoded);
  if (relative(STATIC_DIR, file).startsWith(`..${sep}`) || relative(STATIC_DIR, file).startsWith("/")) return null;
  try {
    const info = await stat(file);
    if (!info.isFile()) return null;
    // Vite emits content-hashed files under assets/; they are immutable.
    return { file, cached: decoded.startsWith("/assets/") };
  } catch {
    return null;
  }
};

const serveStatic = async (req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> => {
  const found = await staticFileFor(pathname);
  // SPA fallback: the app routes by window.location.pathname (deep links
  // like /id/football/...-123/slug.html), so any non-file GET serves the
  // shell - the same rewrite vercel.json applies in production.
  const target = found?.file ?? SPA_INDEX;
  const body = await readFile(target).catch(() => null);
  if (body === null) {
    res.statusCode = 503;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("The client build is missing: run `npm run build` before starting the server.");
    return;
  }
  res.statusCode = 200;
  res.setHeader("content-type", mimeFor(target));
  res.setHeader("cache-control", found === null || !found.cached ? "no-store" : "public, max-age=31536000, immutable");
  if (req.method === "HEAD") res.end();
  else res.end(body);
};

/** One access-log line, terse on purpose: it doubles as the video-spin debug surface. */
const logRequest = (req: IncomingMessage, status: number, bytes: number, ms: number): void => {
  const url = req.url ?? "";
  let brief = url.length > 160 ? `${url.slice(0, 160)}…` : url;
  // /mp queries carry long encoded upstream URLs; the upstream is what matters.
  if (url.startsWith("/mp?")) {
    try {
      brief = `/mp -> ${new URL(url, "http://x").searchParams.get("u") ?? ""}`;
    } catch {
      /* keep the raw line */
    }
  }
  console.log(`${new Date().toISOString()} ${req.method} ${brief} ${status} ${bytes} ${ms}ms`);
};

const MAX_BODY_BYTES = 64 * 1024;
/** A clip edit carries every freehand point; a busy one is still well under this. */
const MAX_EDIT_BYTES = 4 * 1024 * 1024;

type JsonBody = { ok: true; value: unknown } | { ok: false; reason: "too-large" | "not-json" };

/** Reads a JSON request body up to `max` bytes. */
const readJsonBody = async (req: IncomingMessage, max: number): Promise<JsonBody> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.byteLength;
    if (size > max) return { ok: false, reason: "too-large" };
    chunks.push(buffer);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
  } catch {
    return { ok: false, reason: "not-json" };
  }
};

/** Reads a small JSON request body; null when it is too large or not JSON. */
const readJson = async (req: IncomingMessage): Promise<unknown> => {
  const body = await readJsonBody(req, MAX_BODY_BYTES);
  return body.ok ? body.value : null;
};

/** Which video a render request asks for (no body: the full-resolution one); null when it names something else. */
const renderRequestFrom = (body: unknown): { resolution: Resolution; fps3d: Fps3d | null } | null => {
  const input = (typeof body === "object" && body !== null ? body : {}) as { resolution?: unknown; fps3d?: unknown };
  const resolution = input.resolution === undefined ? "full" : RESOLUTIONS.find((value) => value === input.resolution);
  const fps3d = input.fps3d === undefined ? null : FPS_3D_VALUES.find((value) => value === input.fps3d);
  return resolution === undefined || fps3d === undefined ? null : { resolution, fps3d };
};

/** What Start asks a run for (shared/clip-run.ts); null when it does not read. */
const runRequestFrom = (body: unknown): RunRequest | null => {
  if (typeof body !== "object" || body === null) return null;
  const { moments, render, where } = body as { moments?: unknown; render?: unknown; where?: unknown };
  const video = render === null ? null : renderRequestFrom(render);
  if (!Array.isArray(moments) || moments.length > 100 || render === undefined || (render !== null && (video === null || video.fps3d === null)) || (where !== "server" && where !== "mac")) return null;
  const wanted = moments.map((value: unknown) => {
    const { from, to, track, direct } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    return typeof from === "number" && typeof to === "number" && typeof track === "boolean" && typeof direct === "boolean" ? { from, to, track, direct } : null;
  });
  if (wanted.some((moment) => moment === null)) return null;
  return { moments: wanted.flatMap((moment) => moment ?? []), render: video === null ? null : { resolution: video.resolution, fps3d: video.fps3d! }, where };
};

const text = (value: unknown, max = 200): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : null;
const count = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Validates the create-clip body into the recorder's request; null when unusable. */
const clipRequestFrom = (body: unknown): ClipRequest | null => {
  if (typeof body !== "object" || body === null) return null;
  const input = body as Record<string, unknown>;
  const session = text(input["session"], 64);
  const match = input["match"];
  if (session === null || typeof match !== "object" || match === null) return null;
  const m = match as Record<string, unknown>;
  const competition = (typeof m["competition"] === "object" && m["competition"] !== null ? m["competition"] : {}) as Record<string, unknown>;
  const score = (typeof m["score"] === "object" && m["score"] !== null ? m["score"] : null) as Record<string, unknown> | null;
  const scoreHome = count(score?.["home"]);
  const scoreAway = count(score?.["away"]);
  const channels = Array.isArray(input["channels"]) ? input["channels"] : [];
  const lag = count(input["playheadLag"]);
  return {
    session,
    playheadLag: lag !== null && lag >= 0 && lag < 600 ? lag : null,
    match: {
      id: text(m["id"], 40) ?? "unknown",
      sport: text(m["sport"], 60) ?? "",
      sportId: count(m["sportId"]),
      home: text(m["home"]) ?? "",
      away: text(m["away"]) ?? "",
      titleOnly: m["titleOnly"] === true,
      competition: { id: text(competition["id"], 40) ?? "", name: text(competition["name"]) ?? "" },
      status: text(m["status"], 40),
      minute: text(m["minute"], 40),
      score: scoreHome !== null && scoreAway !== null ? { home: scoreHome, away: scoreAway } : null,
    },
    channels: channels
      .slice(0, 64)
      .flatMap((entry: unknown) => {
        if (typeof entry !== "object" || entry === null) return [];
        const e = entry as Record<string, unknown>;
        const streamId = count(e["streamId"]);
        const name = text(e["name"], 80);
        return streamId !== null && name !== null ? [{ streamId, name }] : [];
      }),
    activeStreamId: count(input["activeStreamId"]),
    source: input["source"] === "tim" ? "tim" : "source",
    channelLabel: text(input["channelLabel"], 80),
  };
};

/** HTTP status per outcome: a refusal is a normal answer the app shows, not a server fault. */
const clipStatus = (outcome: ClipOutcome): number => {
  switch (outcome.kind) {
    case "saved":
      return 201;
    case "not-enough-buffered":
    case "no-session":
      return 409;
    case "storage-full":
      return 507;
    case "failed":
      return 500;
  }
};

const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
  const startedAt = Date.now();
  const url = req.url ?? "/";
  const rawPath = url.split("?")[0] ?? "/";
  const asked = rawPath === "/" ? "/" : rawPath.replace(/\/+$/, "") || "/";
  // A run's agent works on that run's snapshot, everyone else on the Clip library.
  const scoped = RUN_SCOPE_ROUTE.exec(asked);
  const scope = scoped === null ? null : runs.scopeOf(scoped[1]!);
  const pathname = scoped?.[2] ?? asked;
  const { library, renderer } = scope ?? { library: clipLibrary, renderer: clipRenderer };
  res.on("finish", () => {
    const length = res.getHeader("content-length");
    logRequest(req, res.statusCode, typeof length === "string" ? Number.parseInt(length, 10) || 0 : 0, Date.now() - startedAt);
  });

  try {
    if (asked.startsWith("/api/runs/")) {
      if (scoped === null) {
        json(res, 404, { message: "Not found." });
        return;
      }
      if (scope === null || scope.clipId !== scoped[3]) {
        json(res, 410, { message: "This run is over: nothing more is read or saved for it." });
        return;
      }
      if (req.method !== "GET" && !(req.method === "PUT" && scoped[4] === "scene3d/moment" && scope.takesSaves)) {
        json(res, 405, { message: "A run's agent reads its clip and saves only its moment's entry, while it is directing." });
        return;
      }
    }
    // 0. The tim proxy (server/tim-proxy.ts): its own routes, and the
    //    root-relative requests a proxied tim page makes on this origin
    //    (recognised by their Referer), forwarded to its play host.
    if (isTimRoute(pathname)) {
      if (req.method !== "GET") {
        res.statusCode = 405;
        res.setHeader("allow", "GET");
        res.end();
        return;
      }
      await sendResponse(res, await timRouter(requestFrom(req), recorder));
      return;
    }
    if ((req.method === "GET" || req.method === "HEAD") && pathname !== "/mp") {
      const request = requestFrom(req);
      const playOrigin = timAssetOrigin(request);
      if (playOrigin !== null) {
        await sendResponse(res, await forwardTimAsset(request, playOrigin));
        return;
      }
    }

    // 1. The same-origin API endpoints (single implementation: server/endpoints.ts).
    if (pathname === "/api/clips") {
      if (req.method === "GET") {
        const listing = await library.list().catch((error: unknown) => {
          console.error(`${new Date().toISOString()} clip library unreadable:`, error);
          return null;
        });
        if (listing === null) json(res, 500, { message: "The clip library is not reachable." });
        // A clip being rendered right now says which of its videos and how far it is (ticket scl-7rb.24).
        else json(res, 200, { ...listing, clips: listing.clips.map((clip) => ({ ...clip, rendering: renderer.progress(clip.id) })) });
        return;
      }
      if (req.method !== "POST") {
        res.setHeader("allow", "GET, POST");
        json(res, 405, { message: "GET or POST only." });
        return;
      }
      const clip = clipRequestFrom(await readJson(req));
      if (clip === null) {
        json(res, 400, { kind: "failed", message: "Malformed clip request." });
        return;
      }
      const outcome = await recorder.makeClip(clip);
      if (outcome.kind === "failed") console.error(`${new Date().toISOString()} clip failed: ${outcome.message}`);
      json(res, clipStatus(outcome), outcome);
      return;
    }
    const videoRoute = CLIP_VIDEO_ROUTE.exec(pathname);
    if (videoRoute !== null) {
      const id = videoRoute[1] ?? "";
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("allow", "GET, HEAD");
        json(res, 405, { message: "GET only." });
        return;
      }
      if (!isPackageId(id)) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      const download = new URL(url, "http://x").searchParams;
      const filename = download.has("download") ? (safeDownloadName(download.get("download")) ?? `${id}.mp4`) : null;
      await library.serveVideo(req, res, id, filename);
      return;
    }
    const notesRoute = CLIP_EDITED_NOTES_ROUTE.exec(pathname);
    if (notesRoute !== null) {
      const id = notesRoute[1] ?? "";
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("allow", "GET, HEAD");
        json(res, 405, { message: "GET only." });
        return;
      }
      if (!isPackageId(id)) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      // While a render runs, the files on disk are the previous render's pair, still consistent.
      const params = new URL(url, "http://x").searchParams;
      const base = safeDownloadBase(params.get("download")) ?? `${id} ${notesRoute[2]}`;
      const resolution = resolutionOf(notesRoute[2]);
      if (notesRoute[3] === "zip") await library.serveNotesZip(req, res, id, resolution, base);
      else await library.serveNotes(req, res, id, resolution, params.has("download") ? `${base}.json` : null);
      return;
    }
    const editedRoute = CLIP_EDITED_ROUTE.exec(pathname);
    if (editedRoute !== null) {
      const id = editedRoute[1] ?? "";
      const resolution = resolutionOf(editedRoute[2]);
      if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "DELETE") {
        res.setHeader("allow", "GET, HEAD, DELETE");
        json(res, 405, { message: "GET or DELETE only." });
        return;
      }
      if (!isPackageId(id)) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      if (req.method === "DELETE") {
        const words = resolution === "draft" ? "draft video" : "edited video";
        if (renderer.progress(id)?.resolution === resolution) {
          json(res, 409, { message: `The ${words} is being rendered; delete it when the render is done.` });
          return;
        }
        if (!(await library.removeEdited(id, resolution))) json(res, 404, { message: `This clip has no ${words}.` });
        else json(res, 200, { deleted: `${id}.${editedRoute[2]}` });
        return;
      }
      const params = new URL(url, "http://x").searchParams;
      const filename = params.has("download") ? (safeDownloadName(params.get("download")) ?? `${id} ${editedRoute[2]}.mp4`) : null;
      await library.serveVideo(req, res, id, filename, resolution);
      return;
    }
    const renderRoute = CLIP_RENDER_ROUTE.exec(pathname);
    if (renderRoute !== null) {
      const id = renderRoute[1] ?? "";
      if (req.method !== "GET" && req.method !== "POST") {
        res.setHeader("allow", "GET, POST");
        json(res, 405, { message: "GET or POST only." });
        return;
      }
      if (!isPackageId(id) || (await library.describe(id)) === null) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      if (req.method === "GET") {
        json(res, 200, await renderer.status(id));
        return;
      }
      const wanted = renderRequestFrom(await readJson(req));
      if (runs.isActive(id)) {
        json(res, 409, { message: RUN_BUSY });
        return;
      }
      if (wanted === null) {
        json(res, 400, { message: `A render is {"resolution": "full" | "draft", "fps3d": 30 | 50}; both may be left out.` });
        return;
      }
      const started = await renderer.start(id, wanted);
      if (started.kind === "no-clip") json(res, 404, { message: "No such clip." });
      else if (started.kind === "no-draft") json(res, 422, { message: "This clip's video is 720p or smaller already, so it has no draft: render it at full resolution." });
      else if (started.kind === "busy") json(res, 409, { message: "This clip is already rendering.", ...started.status });
      else json(res, 202, started.status);
      return;
    }
    const runRoute = CLIP_RUN_ROUTE.exec(pathname);
    if (runRoute !== null) {
      const id = runRoute[1] ?? "";
      if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") {
        res.setHeader("allow", "GET, POST, DELETE");
        json(res, 405, { message: "GET, POST or DELETE only." });
        return;
      }
      if (!isPackageId(id) || (await library.describe(id)) === null) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      if (req.method === "GET") {
        json(res, 200, { run: runs.status(id) });
        return;
      }
      if (req.method === "DELETE") {
        // Stops the run: it reads as `stopping` until its active step is gone, then as `stopped`.
        runs.stop(id);
        json(res, 200, { run: runs.status(id) });
        return;
      }
      const request = runRequestFrom(await readJson(req));
      if (request === null) {
        json(res, 400, { message: `A run is {"moments": [{"from", "to", "track", "direct"}], "render": {"resolution", "fps3d"} | null, "where": "server" | "mac"}.` });
        return;
      }
      const started = await runs.start(id, request);
      if (started.kind === "started") json(res, 202, { run: started.run });
      else if (started.kind === "no-clip") json(res, 404, { message: "No such clip." });
      else json(res, started.kind === "busy" ? 409 : started.kind === "invalid" ? 422 : 503, { message: started.message });
      return;
    }
    const planRoute = CLIP_PLAN_ROUTE.exec(pathname);
    if (planRoute !== null) {
      const id = planRoute[1] ?? "";
      if (req.method !== "GET") {
        res.setHeader("allow", "GET");
        json(res, 405, { message: "GET only." });
        return;
      }
      const edit = isPackageId(id) ? await library.readEdit(id) : null;
      const scene = edit === null ? null : await library.readScene3d(id);
      if (edit === null || scene === null) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      const { options, videos } = await renderer.status(id);
      json(res, 200, planClip({ edit: edit.edit, scene: scene.scene, tracking: await library.trackingDigest(id), options, videos }));
      return;
    }
    if (await macWorkers.route(req, res, pathname)) return;
    if (await imports.route(req, res, pathname, () => readJson(req))) return;
    const trackRoute = CLIP_TRACK_ROUTE.exec(pathname);
    if (trackRoute !== null) {
      const id = trackRoute[1] ?? "";
      if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") {
        res.setHeader("allow", "GET, POST, DELETE");
        json(res, 405, { message: "GET, POST or DELETE only." });
        return;
      }
      if (!isPackageId(id) || (await library.describe(id)) === null) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      if (req.method === "GET") {
        // `mac`: whether a Mac track worker is connected (the editor's "Run on" choice).
        json(res, 200, { ...(await tracking.status(id)), mac: tracking.macWorker() });
        return;
      }
      if (runs.isActive(id)) {
        json(res, 409, { message: RUN_BUSY });
        return;
      }
      if (req.method === "DELETE") {
        // Stops this clip's running Track, on the server or on the Mac (whose worker hears it at its next heartbeat).
        tracking.cancel(id);
        json(res, 200, { cancelled: id });
        return;
      }
      // An optional body {from, to, where}: track that 3D moment only (plus a second each side), merged into the
      // clip's tracking; `where` "mac" runs it on the connected Mac worker, "server" (the default) here.
      const body = await readJsonBody(req, 4096);
      let range: { from: number; to: number } | undefined;
      let where: "server" | "mac" = "server";
      if (body.ok && typeof body.value === "object" && body.value !== null) {
        const { from, to, where: asked } = body.value as { from?: unknown; to?: unknown; where?: unknown };
        if (asked !== undefined) {
          if (asked !== "server" && asked !== "mac") {
            json(res, 422, { message: 'where must be "server" or "mac".', problems: [{ path: "where", message: 'must be "server" or "mac"' }] });
            return;
          }
          where = asked;
        }
        if (from !== undefined || to !== undefined) {
          if (typeof from !== "number" || typeof to !== "number" || !Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to - from < 0.1) {
            json(res, 422, { message: "from and to must be source seconds with to after from.", problems: [{ path: "from", message: "must be a number of seconds before to" }] });
            return;
          }
          range = { from: Math.max(0, from - MOMENT_LEAD), to: to + MOMENT_MARGIN };
        }
      }
      const started = await tracking.start(id, range, where);
      if (started.kind === "no-clip") json(res, 404, { message: "No such clip." });
      else if (started.kind === "no-worker") json(res, 409, { message: "No Mac track worker is connected: start it on the Mac (npm run track:worker), or run Track on the server." });
      else if (started.kind === "busy") {
        const message = started.clipId === id ? "This clip is already being tracked." : `Clip ${started.clipId} is being tracked; one tracking runs at a time.`;
        json(res, 409, { message, clipId: started.clipId, ...started.status });
      } else json(res, 202, started.status);
      return;
    }
    const ballPassRoute = CLIP_BALLPASS_ROUTE.exec(pathname);
    if (ballPassRoute !== null) {
      const id = ballPassRoute[1] ?? "";
      if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") {
        res.setHeader("allow", "GET, POST, DELETE");
        json(res, 405, { message: "GET, POST or DELETE only." });
        return;
      }
      if (!isPackageId(id) || (await library.describe(id)) === null) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      if (req.method === "GET") {
        json(res, 200, { ...(await ballPasses.status(id)), mac: ballPasses.macWorker() });
        return;
      }
      if (req.method === "DELETE") {
        ballPasses.cancel(id);
        json(res, 200, { cancelled: id });
        return;
      }
      // An optional body {where}: "mac" runs the pass on the connected Mac worker, "server" (the default) here.
      const body = await readJsonBody(req, 1024);
      let where: "server" | "mac" = "server";
      if (body.ok && typeof body.value === "object" && body.value !== null) {
        const asked = (body.value as { where?: unknown }).where;
        if (asked !== undefined && asked !== "server" && asked !== "mac") {
          json(res, 422, { message: 'where must be "server" or "mac".', problems: [{ path: "where", message: 'must be "server" or "mac"' }] });
          return;
        }
        if (asked === "mac") where = "mac";
      }
      const started = await ballPasses.start(id, where);
      if (started.kind === "no-clip") json(res, 404, { message: "No such clip." });
      else if (started.kind === "no-worker") json(res, 409, { message: "No Mac track worker is connected: start it on the Mac (npm run track:worker), or run the ball pass on the server." });
      else if (started.kind === "busy") {
        const message = started.clipId === id ? "This clip's ball pass is already running." : `Clip ${started.clipId} has a ball pass running; one runs at a time.`;
        json(res, 409, { message, clipId: started.clipId, ...started.status });
      } else json(res, 202, started.status);
      return;
    }
    const ballPassDocRoute = CLIP_BALLPASS_DOC_ROUTE.exec(pathname);
    if (ballPassDocRoute !== null) {
      const id = ballPassDocRoute[1] ?? "";
      if (req.method !== "GET") {
        res.setHeader("allow", "GET");
        json(res, 405, { message: "GET only." });
        return;
      }
      const body = isPackageId(id) ? await readFile(library.ballPassPath(id)).catch(() => null) : null;
      if (body === null) {
        json(res, 404, { message: "This clip has no ball pass yet: POST /api/clips/<id>/ballpass." });
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": body.length });
      res.end(body);
      return;
    }
    const grassRoute = CLIP_GRASS_ROUTE.exec(pathname);
    if (grassRoute !== null) {
      const id = grassRoute[1] ?? "";
      if (req.method !== "GET") {
        res.setHeader("allow", "GET");
        json(res, 405, { message: "GET only." });
        return;
      }
      const params = new URL(url, "http://x").searchParams;
      const from = Number.parseFloat(params.get("from") ?? "");
      const to = Number.parseFloat(params.get("to") ?? "");
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
        json(res, 400, { message: "from and to must be source seconds, to after from." });
        return;
      }
      try {
        const grass = isPackageId(id) ? await renderer.grass(id, { from, to }) : undefined;
        if (grass === undefined) json(res, 404, { message: "No such clip." });
        else json(res, 200, { grass });
      } catch (error) {
        json(res, 500, { message: error instanceof Error ? error.message : "The grass could not be measured." });
      }
      return;
    }
    const trackingRoute = CLIP_TRACKING_ROUTE.exec(pathname);
    if (trackingRoute !== null) {
      const id = trackingRoute[1] ?? "";
      if (req.method !== "GET") {
        res.setHeader("allow", "GET");
        json(res, 405, { message: "GET only." });
        return;
      }
      let body = isPackageId(id) ? await readFile(library.trackingPath(id)).catch(() => null) : null;
      if (body === null) {
        json(res, 404, { message: "This clip has no tracking yet: POST /api/clips/<id>/track." });
        return;
      }
      const params = new URL(url, "http://x").searchParams;
      if (params.has("from") || params.has("to")) {
        const from = Number.parseFloat(params.get("from") ?? "");
        const to = Number.parseFloat(params.get("to") ?? "");
        if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) {
          json(res, 400, { message: "from and to must be source seconds, to not before from." });
          return;
        }
        body = Buffer.from(JSON.stringify(sliceTracking(JSON.parse(body.toString("utf8")) as ClipTracking, from, to)));
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("content-length", String(body.byteLength));
      res.setHeader("cache-control", "no-store");
      res.end(body);
      return;
    }
    const momentRoute = CLIP_SCENE3D_MOMENT_ROUTE.exec(pathname);
    if (momentRoute !== null) {
      const id = momentRoute[1] ?? "";
      if (req.method !== "PUT") {
        res.setHeader("allow", "PUT");
        json(res, 405, { message: "PUT only." });
        return;
      }
      if (!isPackageId(id)) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      // This route replaces the whole entry, and a run's agent knows its plain address from the format doc:
      // during a run it may save only to the run's snapshot, never over what the person edits meanwhile.
      if (scope === null && runs.isActive(id)) {
        json(res, 409, { message: RUN_BUSY });
        return;
      }
      const body = await readJsonBody(req, MAX_EDIT_BYTES);
      if (!body.ok) {
        if (body.reason === "too-large") json(res, 413, { message: `A 3D scene may be at most ${MAX_EDIT_BYTES / 1024 / 1024} MB.` });
        else json(res, 400, { message: "The body is not JSON.", problems: [{ path: "", message: "must be one moment entry (a JSON object)" }] });
        return;
      }
      const outcome = await library.writeScene3dMoment(id, body.value);
      if (outcome.kind === "no-clip") json(res, 404, { message: "No such clip." });
      else if (outcome.kind === "invalid") json(res, 422, { message: "The moment entry is not valid.", problems: outcome.problems });
      else json(res, 200, outcome.scene);
      return;
    }
    const directRoute = CLIP_DIRECT_ROUTE.exec(pathname);
    if (directRoute !== null) {
      const id = directRoute[1] ?? "";
      if (req.method !== "GET" && req.method !== "POST") {
        res.setHeader("allow", "GET, POST");
        json(res, 405, { message: "GET or POST only." });
        return;
      }
      if (!isPackageId(id) || (await library.describe(id)) === null) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      if (req.method === "GET") {
        json(res, 200, await director.status(id));
        return;
      }
      if (runs.isActive(id)) {
        json(res, 409, { message: RUN_BUSY });
        return;
      }
      // The body names the 3D moment of the clip edit: {from, to}.
      const body = await readJsonBody(req, 4096);
      const value = body.ok && typeof body.value === "object" && body.value !== null ? (body.value as { from?: unknown; to?: unknown }) : {};
      if (typeof value.from !== "number" || typeof value.to !== "number" || !Number.isFinite(value.from) || !Number.isFinite(value.to) || value.to <= value.from) {
        json(res, 422, { message: "Name the 3D moment: {from, to} in source seconds.", problems: [{ path: "from", message: "must be the 3D moment's from, in source seconds" }] });
        return;
      }
      const started = await director.start(id, { from: value.from, to: value.to });
      if (started.kind === "no-clip") json(res, 404, { message: "No such clip." });
      else if (started.kind === "no-moment") json(res, 422, { message: "The clip edit has no 3D moment with that from and to; save the edit first.", problems: [{ path: "from", message: "must match a 3D moment of the saved clip edit" }] });
      else if (started.kind === "unavailable") json(res, 503, { message: started.message, available: false, unavailable: started.message });
      else if (started.kind === "busy") {
        const message = started.clipId === id ? "The agent is already directing a moment of this clip." : `The agent is directing clip ${started.clipId}; one run at a time.`;
        json(res, 409, { message, clipId: started.clipId, ...started.status });
      } else json(res, 202, started.status);
      return;
    }
    const scene3dRoute = CLIP_SCENE3D_ROUTE.exec(pathname);
    if (scene3dRoute !== null) {
      const id = scene3dRoute[1] ?? "";
      if (req.method !== "GET" && req.method !== "PUT") {
        res.setHeader("allow", "GET, PUT");
        json(res, 405, { message: "GET or PUT only." });
        return;
      }
      if (!isPackageId(id)) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      if (req.method === "GET") {
        const found = await library.readScene3d(id);
        if (found === null) json(res, 404, { message: "No such clip." });
        else {
          res.setHeader("x-scene3d", found.saved ? "saved" : "empty");
          res.setHeader("etag", sceneVersion(found.scene));
          json(res, 200, found.scene);
        }
        return;
      }
      const body = await readJsonBody(req, MAX_EDIT_BYTES);
      if (!body.ok) {
        if (body.reason === "too-large") json(res, 413, { message: `A 3D scene may be at most ${MAX_EDIT_BYTES / 1024 / 1024} MB.` });
        else json(res, 400, { message: "The body is not JSON.", problems: [{ path: "", message: "must be a JSON object" }] });
        return;
      }
      // `if-match` with the version it was made from: a story or an edit saved in between is never overwritten unseen.
      const outcome = await library.writeScene3d(id, body.value, req.headers["if-match"] ?? null);
      if (outcome.kind === "no-clip") json(res, 404, { message: "No such clip." });
      else if (outcome.kind === "changed") json(res, 412, { message: "The 3D scene changed since it was read; read it again." });
      else if (outcome.kind === "invalid") json(res, 422, { message: "The 3D scene is not valid.", problems: outcome.problems });
      else json(res, 200, outcome.scene);
      return;
    }
    const editRoute = CLIP_EDIT_ROUTE.exec(pathname);
    if (editRoute !== null) {
      const id = editRoute[1] ?? "";
      if (req.method !== "GET" && req.method !== "PUT") {
        res.setHeader("allow", "GET, PUT");
        json(res, 405, { message: "GET or PUT only." });
        return;
      }
      if (!isPackageId(id)) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      if (req.method === "GET") {
        const found = await library.readEdit(id);
        if (found === null) json(res, 404, { message: "No such clip." });
        else {
          res.setHeader("x-clip-edit", found.saved ? "saved" : "starter");
          json(res, 200, found.edit);
        }
        return;
      }
      const body = await readJsonBody(req, MAX_EDIT_BYTES);
      if (!body.ok) {
        if (body.reason === "too-large") json(res, 413, { message: `A clip edit may be at most ${MAX_EDIT_BYTES / 1024 / 1024} MB.` });
        else json(res, 400, { message: "The body is not JSON.", problems: [{ path: "", message: "must be a JSON object" }] });
        return;
      }
      const outcome = await library.writeEdit(id, body.value);
      if (outcome.kind === "no-clip") json(res, 404, { message: "No such clip." });
      else if (outcome.kind === "invalid") json(res, 422, { message: "The clip edit is not valid.", problems: outcome.problems });
      else json(res, 200, outcome.edit);
      return;
    }
    const frameRoute = CLIP_FRAME_ROUTE.exec(pathname);
    if (frameRoute !== null) {
      const id = frameRoute[1] ?? "";
      if (req.method !== "GET") {
        res.setHeader("allow", "GET");
        json(res, 405, { message: "GET only." });
        return;
      }
      const params = new URL(url, "http://x").searchParams;
      const t = Number.parseFloat(params.get("t") ?? "0");
      const out = params.has("out") ? Number.parseFloat(params.get("out") ?? "") : null;
      const w = params.has("w") ? Number.parseInt(params.get("w") ?? "", 10) : null;
      const withEdit = params.get("edit") === "1";
      const withTracks = params.get("tracks") === "1";
      if (!Number.isFinite(t) || t < 0 || (w !== null && !Number.isFinite(w)) || (out !== null && !(Number.isFinite(out) && out >= 0))) {
        json(res, 400, { message: "t and out must be seconds >= 0 and w a width in pixels." });
        return;
      }
      if (out !== null && !withEdit) {
        json(res, 400, { message: "out (edited-video seconds) needs edit=1." });
        return;
      }
      if (!isPackageId(id)) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      try {
        let png = withEdit ? await renderer.frame(id, out !== null ? { output: out } : { source: t }, w) : await library.frame(id, t, w);
        if (png === null) {
          json(res, 404, { message: "No such clip." });
          return;
        }
        // tracks=1: the clip's tracking drawn on the source frame (who is which track id).
        if (withTracks && !withEdit) {
          const tracked = await readFile(library.trackingPath(id), "utf8").catch(() => null);
          if (tracked === null) {
            json(res, 404, { message: "This clip has no tracking yet: POST /api/clips/<id>/track." });
            return;
          }
          png = drawTrackingOverlay(png, JSON.parse(tracked) as ClipTracking, t, CLIP_FONT_PATH);
        }
        res.statusCode = 200;
        res.setHeader("content-type", "image/png");
        res.setHeader("content-length", String(png.byteLength));
        res.setHeader("cache-control", "no-store");
        res.end(png);
      } catch (error) {
        console.error(`${new Date().toISOString()} frame failed:`, error);
        json(res, 500, { message: error instanceof Error ? error.message : "The frame could not be read." });
      }
      return;
    }
    const clipRoute = CLIP_ROUTE.exec(pathname);
    if (clipRoute !== null) {
      const id = clipRoute[1] ?? "";
      if (req.method === "PATCH") {
        // Name the clip (ticket scl-7rb.23): `{title}`, an empty one clears it.
        const body = await readJson(req);
        const title = typeof body === "object" && body !== null ? (body as { title?: unknown }).title : undefined;
        if (typeof title !== "string") {
          json(res, 400, { message: "A rename is {\"title\": \"...\"} (an empty title clears it)." });
          return;
        }
        const renamed = isPackageId(id) ? await library.retitle(id, title) : null;
        if (renamed === null) json(res, 404, { message: "No such clip." });
        else json(res, 200, renamed);
        return;
      }
      if (req.method !== "DELETE") {
        res.setHeader("allow", "PATCH, DELETE");
        json(res, 405, { message: "PATCH or DELETE only." });
        return;
      }
      // A render of a clip being deleted stops first, so its file never reappears.
      if (isPackageId(id)) {
        await runs.forget(id);
        renderer.cancel(id);
        tracking.cancel(id);
        ballPasses.cancel(id);
        await director.cancel(id);
      }
      if (!isPackageId(id) || !(await library.remove(id))) {
        json(res, 404, { message: "No such clip." });
        return;
      }
      json(res, 200, { deleted: id });
      return;
    }
    if (pathname.startsWith("/api/")) {
      if (req.method !== "GET") {
        json(res, 405, { message: "GET only." });
        return;
      }
      const request = requestFrom(req);
      let response: Response;
      if (pathname === "/api/config") {
        response = configEndpoint(configEnvFor(new URL(request.url).origin));
      } else if (pathname === "/api/probe-player") {
        response = await probePlayerEndpoint(request);
      } else if (pathname === "/api/resolve-redirect") {
        response = await resolveRedirectEndpoint(request);
      } else {
        response = new Response(JSON.stringify({ message: "Not found." }), {
          status: 404,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      await sendResponse(res, response);
      return;
    }

    // 2. The media worker routes (server/media-worker.ts): /mp and the
    //    path-mirrored player page their NUXT router requires.
    if (pathname === "/mp" || PAGE_ROUTE.test(pathname)) {
      if (req.method !== "GET") {
        res.statusCode = 405;
        res.setHeader("allow", "GET");
        res.end();
        return;
      }
      await sendResponse(res, await workerRouter(requestFrom(req), recorder));
      return;
    }

    // 3. The static client build, SPA fallback included.
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("allow", "GET, HEAD");
      res.end();
      return;
    }
    await serveStatic(req, res, pathname);
  } catch (error) {
    console.error(`${new Date().toISOString()} handler error on ${pathname}:`, error);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("Internal server error.");
    } else {
      res.destroy();
    }
  }
};

const main = async (): Promise<void> => {
  await recorder.start().catch((error: unknown) => {
    // Watching never depends on the recorder: a missing library folder only
    // makes every Record press answer "failed".
    console.error("clip recorder could not start:", error);
  });
  await imports.start().catch((error: unknown) => {
    console.error("clip imports could not start:", error);
  });
  await runs.recover().catch((error: unknown) => {
    console.error("interrupted runs could not be cleaned up:", error);
  });
  const server = createServer((req, res) => {
    void handle(req, res);
  });
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`scoreline self-hosted server listening on 0.0.0.0:${PORT}`);
    console.log(`static dir: ${STATIC_DIR}`);
    console.log(`media worker url: ${(process.env["SCORELINE_MEDIA_WORKER_URL"] ?? "").trim() || "<self-derived per request>"}`);
    console.log(`clip library: ${recorderConfig.libraryDir} (recorder buffers in ${recorderConfig.workDir})`);
  });
  server.on("error", (error) => {
    console.error(`server error on port ${PORT}:`, error);
    process.exit(1);
  });
};

void main();
