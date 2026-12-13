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
 *     path-mirrored shapes /{lang}/player.html and /mp.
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
 * its siblings to server-dist/; run `node server-dist/selfhost.js`.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { stat, readFile } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { configEndpoint, probePlayerEndpoint, resolveRedirectEndpoint } from "./endpoints.js";
import { workerRouter } from "./media-worker.js";

type Env = Record<string, string | undefined>;

const PORT = Number.parseInt((process.env["PORT"] ?? "5188").trim(), 10) || 5188;

/** Repo root (the parent of server-dist/, where dist/ sits next to it). */
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const STATIC_DIR = resolve(process.env["SCORELINE_STATIC_DIR"] ?? join(REPO_ROOT, "dist"));
const SPA_INDEX = join(STATIC_DIR, "index.html");

const PAGE_ROUTE = /^\/[a-z][a-z]\/player\.html$/;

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

const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
  const startedAt = Date.now();
  const url = req.url ?? "/";
  const rawPath = url.split("?")[0] ?? "/";
  const pathname = rawPath === "/" ? "/" : rawPath.replace(/\/+$/, "") || "/";
  res.on("finish", () => {
    const length = res.getHeader("content-length");
    logRequest(req, res.statusCode, typeof length === "string" ? Number.parseInt(length, 10) || 0 : 0, Date.now() - startedAt);
  });

  try {
    // 1. The same-origin API endpoints (single implementation: server/endpoints.ts).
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
      await sendResponse(res, await workerRouter(requestFrom(req)));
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

const main = (): void => {
  const server = createServer((req, res) => {
    void handle(req, res);
  });
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`scoreline self-hosted server listening on 0.0.0.0:${PORT}`);
    console.log(`static dir: ${STATIC_DIR}`);
    console.log(`media worker url: ${(process.env["SCORELINE_MEDIA_WORKER_URL"] ?? "").trim() || "<self-derived per request>"}`);
  });
  server.on("error", (error) => {
    console.error(`server error on port ${PORT}:`, error);
    process.exit(1);
  });
};

main();
