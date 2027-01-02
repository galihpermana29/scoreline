/**
 * The tim proxy (epic scl-lvy, ticket scl-lvy.3; research and live proofs in
 * docs/tim-record-proxy.md): on the self-hosted adapter a tim channel plays
 * through this server, so every media byte passes through it and the clip
 * recorder (server/recorder.ts) can keep a rolling buffer of the channel the
 * same way it does for source channels behind /mp.
 *
 * tim's own segment loader bypasses the page's fetch/XHR (measured
 * 2026-12-19: zero segment fetches seen by an in-frame tap while video
 * played), so nothing is captured in the frame. Instead:
 *
 *   GET /tim/play?u=<channel short url>&r=<recording session>
 *     Fetches their play page server-side (redirects followed - the final
 *     origin is the session's play host), points its root-relative asset
 *     URLs at the play host, and injects a tiny rescue script before any of
 *     their code: it routes playlist requests (the `/main/secure/` shape, or
 *     any .m3u8) to /tim-mp. Their anti-embed guard passes on this origin
 *     unsandboxed; NEVER add a sandbox (attribute or CSP header) for desktop
 *     Chromium - their PDF probe then errors and the guard kills the page.
 *
 *   GET /tim-mp?u=<upstream>&h=<play host>&r=<session>[&k&q&d]
 *     Fetches upstream with the play host as Origin/Referer - the playlist
 *     host refuses anything else (404), segments do not care. A playlist
 *     gets every segment line rewritten onto /tim-mp (the shared
 *     rewritePlaylist, with the recorder's session/stream/sequence/duration
 *     tags); a PNG-disguised segment is decoded to MPEG-TS here
 *     (server/tim-segment.ts) and the TS is what both their player receives
 *     (their in-page decoder passes non-PNG bytes through untouched) and the
 *     recorder keeps. A segment that fails to decode is passed through as
 *     the original PNG - their player still plays it - and the failure is
 *     counted, so the app falls back to the direct embed.
 *
 *   GET /tim/status?r=<session>
 *     What the server has seen for one proxied mount: whether the page
 *     loaded, playlists and decoded segments served, decode failures. The
 *     app's watch screen polls it to decide whether the proxied mount
 *     reached playback, and falls back to today's direct embed when not.
 *
 *   Any other GET whose Referer is a /tim/play page on this server
 *     Their loaded JS requests some files root-relative (the plum.wasm
 *     probe, a lazily added script): those resolve on this origin and are
 *     forwarded to the session's play host (forwardTimAsset).
 *
 * Self-hosted only, like the recorder. Every upstream fetch leaves through
 * the home line.
 */

import { BROWSER_UA, isHostname, rewritePlaylist } from "./media-worker.js";
import { isSessionId, segmentTagFrom, streamKeyOf, type CaptureHooks } from "./recorder.js";
import { decodeSegment, isPng } from "./tim-segment.js";

const PAGE_TIMEOUT_MS = 10_000;
const MEDIA_TIMEOUT_MS = 20_000;
/** Mount state is dropped this long after its last request. */
const STATE_IDLE_MS = 10 * 60_000;

export const TIM_PAGE_ROUTE = "/tim/play";
export const TIM_STATUS_ROUTE = "/tim/status";
export const TIM_MEDIA_ROUTE = "/tim-mp";

/** What one proxied mount has done so far, for the app's fallback decision. */
type MountState = {
  playOrigin: string | null;
  page: "pending" | "ok" | "failed";
  playlists: number;
  playlistFailures: number;
  segments: number;
  decodeFailures: number;
  lastError: string | null;
  lastActivity: number;
};

const mounts = new Map<string, MountState>();

const sweep = setInterval(() => {
  const now = Date.now();
  for (const [session, state] of mounts) if (now - state.lastActivity > STATE_IDLE_MS) mounts.delete(session);
}, 60_000);
sweep.unref();

const mountFor = (session: string | null): MountState | null => {
  if (session === null) return null;
  let state = mounts.get(session);
  if (state === undefined) {
    state = {
      playOrigin: null,
      page: "pending",
      playlists: 0,
      playlistFailures: 0,
      segments: 0,
      decodeFailures: 0,
      lastError: null,
      lastActivity: Date.now(),
    };
    mounts.set(session, state);
  }
  state.lastActivity = Date.now();
  return state;
};

const plain = (status: number, message: string): Response =>
  new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });

const httpsUrl = (value: string | null): URL | null => {
  if (value === null) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && isHostname(url.hostname) ? url : null;
  } catch {
    return null;
  }
};

/**
 * The rescue script, injected before any of their code. Deliberately tiny:
 *
 * 1. `window.frameElement` reads null, exactly as it always did for their
 *    page when it was framed cross-origin. Served from this origin the frame
 *    is same-origin with the app, so their guard could otherwise read the
 *    iframe's sandbox attribute and kill the player ("Remove sandbox
 *    attributes on the iframe tag", measured 2026-12-19) - which would end
 *    the sandboxed mount phones and TVs use to block their ad tabs.
 * 2. Playlist requests are rerouted to /tim-mp - the rewritten playlist
 *    then carries every segment through this server whatever loader their
 *    player uses.
 */
const rescueScript = (playOrigin: string, session: string | null): string => `<script>(function(){
try { Object.defineProperty(window, "frameElement", { get: function () { return null; }, configurable: true }); } catch (e) {}
try {
  var PLAY = ${JSON.stringify(playOrigin)};
  var HOST = ${JSON.stringify(new URL(playOrigin).hostname)};
  var SESSION = ${JSON.stringify(session)};
  var RealURL = window.URL;
  var absolute = function (u) {
    try {
      var s = String(u);
      if (/^\\/(?!\\/)/.test(s)) return PLAY + s;
      return new RealURL(s, window.location.href).href;
    } catch (e) { return null; }
  };
  var route = function (u) {
    var a = absolute(u);
    if (a === null) return null;
    try {
      var parsed = new RealURL(a);
      if (parsed.origin === window.location.origin) return null;
      if (parsed.pathname.indexOf("/main/secure/") === -1 && !/\\.m3u8$/i.test(parsed.pathname)) return null;
    } catch (e) { return null; }
    return window.location.origin + "${TIM_MEDIA_ROUTE}?u=" + encodeURIComponent(a) + "&h=" + encodeURIComponent(HOST) + (SESSION ? "&r=" + encodeURIComponent(SESSION) : "");
  };
  var realFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      var url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : null);
      var routed = url === null ? null : route(url);
      if (routed !== null) input = typeof input === "string" ? routed : new Request(routed, input);
    } catch (e) {}
    return realFetch.call(window, input, init);
  };
  var realOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      var routed = typeof url === "string" || url instanceof RealURL ? route(String(url)) : null;
      if (routed !== null) arguments[1] = routed;
    } catch (e) {}
    return realOpen.apply(this, arguments);
  };
} catch (e) {}
})();</script>`;

/** GET /tim/play - their play page, served from this origin. */
const playPage = async (request: Request): Promise<Response> => {
  const params = new URL(request.url).searchParams;
  const target = httpsUrl(params.get("u"));
  const rec = params.get("r");
  const session = isSessionId(rec) ? rec : null;
  if (target === null) return plain(400, "Missing or malformed u.");
  const state = mountFor(session);
  const fail = (status: number, message: string): Response => {
    if (state !== null) {
      state.page = "failed";
      state.lastError = message;
    }
    return plain(status, message);
  };
  let upstream: Response;
  try {
    upstream = await fetch(target.href, {
      headers: {
        "user-agent": BROWSER_UA,
        accept: "text/html,application/xhtml+xml",
        "accept-language": "en",
        referer: `${new URL(request.url).origin}/`,
        "sec-fetch-dest": "iframe",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "cross-site",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    });
  } catch (error) {
    return fail(502, `The tim play page did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!upstream.ok) return fail(502, `The tim play page answered ${upstream.status}.`);
  const playOrigin = new URL(upstream.url || target.href).origin;
  let html = await upstream.text();
  if (!/<head/i.test(html)) return fail(502, "The tim play host did not answer a play page.");
  // Root-relative asset URLs (attributes, and the inline script that appends
  // their bundle) stay on the play host; protocol-relative ones are left be.
  html = html.replace(/\b(src|href)="\/(?!\/)/g, `$1="${playOrigin}/`);
  html = html.replace(/<head([^>]*)>/i, (match) => match + rescueScript(playOrigin, session));
  if (state !== null) {
    state.playOrigin = playOrigin;
    state.page = "ok";
  }
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
};

/** Every byte array here is backed by a plain ArrayBuffer (fetch, zlib, slice). */
const asBody = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => bytes as Uint8Array<ArrayBuffer>;

/** A base64-wrapped playlist (the November generation shipped one). */
const BASE64_PLAYLIST = /^I0VYVE0zV/;

/** GET /tim-mp - the playlist rescue and the segment decoder. */
const timMedia = async (request: Request, hooks: CaptureHooks | null): Promise<Response> => {
  const url = new URL(request.url);
  const params = url.searchParams;
  const target = httpsUrl(params.get("u"));
  const playHost = params.get("h");
  const rec = params.get("r");
  const session = isSessionId(rec) ? rec : null;
  if (target === null || playHost === null || !isHostname(playHost)) return plain(400, "Missing or malformed u/h.");
  const state = mountFor(session);

  const headers: Record<string, string> = {
    "user-agent": BROWSER_UA,
    accept: "*/*",
    // The playlist host's gate: it answers only the play host's origin.
    // Deliberately no Referer: their page carries `referrer no-referrer`,
    // so a real browser sends none, and current segment hosts (gumlet.io)
    // answer 403 to any request that carries one while accepting Origin.
    origin: `https://${playHost}`,
  };
  const range = request.headers.get("range");
  if (range !== null) headers.range = range;
  const out = new Headers({
    "access-control-allow-origin": request.headers.get("origin") ?? "*",
    "access-control-allow-credentials": "true",
    "cache-control": "no-store",
  });

  let upstream: Response;
  let body: Uint8Array;
  try {
    upstream = await fetch(target.href, { headers, redirect: "follow", signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS) });
    body = new Uint8Array(await upstream.arrayBuffer());
  } catch (error) {
    if (state !== null) state.lastError = `upstream: ${error instanceof Error ? error.message : String(error)}`;
    return plain(502, "The tim media host did not answer.");
  }
  const contentType = upstream.headers.get("content-type");
  const passthrough = (): Response => {
    if (contentType !== null) out.set("content-type", contentType);
    for (const name of ["content-range", "accept-ranges"]) {
      const value = upstream.headers.get(name);
      if (value !== null) out.set(name, value);
    }
    return new Response(asBody(body), { status: upstream.status, headers: out });
  };
  if (!upstream.ok || range !== null) {
    if (!upstream.ok && state !== null) {
      state.lastError = `upstream answered ${upstream.status}`;
      if (state.segments === 0) state.playlistFailures += 1;
    }
    return passthrough();
  }

  const head = new TextDecoder().decode(body.subarray(0, 16));
  const wrapped = BASE64_PLAYLIST.test(head);
  if (head.includes("#EXTM3U") || wrapped) {
    const text = wrapped ? Buffer.from(new TextDecoder().decode(body).trim(), "base64").toString("utf8") : new TextDecoder().decode(body);
    if (!text.startsWith("#EXTM3U")) return passthrough();
    const stream = streamKeyOf(upstream.url || target.href);
    const rewritten = rewritePlaylist(
      text,
      upstream.url || target.href,
      playHost,
      url.origin,
      session === null ? null : { session, stream },
      TIM_MEDIA_ROUTE,
    );
    if (state !== null) state.playlists += 1;
    if (session !== null && hooks !== null && /#EXTINF/.test(text)) hooks.notePlaylist(session, stream, rewritten.discontinuities);
    out.set("content-type", wrapped ? (contentType ?? "text/plain") : "application/vnd.apple.mpegurl");
    return new Response(wrapped ? Buffer.from(rewritten.text, "utf8").toString("base64") : rewritten.text, {
      status: upstream.status,
      headers: out,
    });
  }

  let ts: Uint8Array | null = null;
  if (isPng(body)) {
    try {
      ts = decodeSegment(body);
    } catch (error) {
      // Their player can still decode the original image: watching carries
      // on, and the app sees the failure and falls back to the direct embed.
      const message = error instanceof Error ? error.message : String(error);
      if (state !== null) {
        state.decodeFailures += 1;
        state.lastError = `decode: ${message}`;
      }
      console.error(`${new Date().toISOString()} tim segment decode failed: ${message}`);
      return passthrough();
    }
  } else if (body.byteLength >= 188 && body[0] === 0x47) {
    ts = body;
  }
  if (ts === null) return passthrough();
  if (state !== null) state.segments += 1;
  const tag = hooks !== null ? segmentTagFrom(params) : null;
  if (tag !== null && hooks !== null) void hooks.noteSegment(tag, ts).catch(() => undefined);
  out.set("content-type", "video/mp2t");
  return new Response(asBody(ts), { status: 200, headers: out });
};

const statusOf = (request: Request): Response => {
  const rec = new URL(request.url).searchParams.get("r");
  const state = isSessionId(rec) ? mounts.get(rec) : undefined;
  const body =
    state === undefined
      ? { known: false }
      : {
          known: true,
          page: state.page,
          playlists: state.playlists,
          playlistFailures: state.playlistFailures,
          segments: state.segments,
          decodeFailures: state.decodeFailures,
          lastError: state.lastError,
        };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
};

/** The router for /tim/play, /tim/status and /tim-mp; the adapter calls it for those paths. */
export const timRouter = async (request: Request, hooks: CaptureHooks | null): Promise<Response> => {
  if (request.method !== "GET") return plain(405, "GET only.");
  const { pathname } = new URL(request.url);
  if (pathname === TIM_PAGE_ROUTE) return playPage(request);
  if (pathname === TIM_STATUS_ROUTE) return statusOf(request);
  if (pathname === TIM_MEDIA_ROUTE) return timMedia(request, hooks);
  return plain(404, "Not found.");
};

export const isTimRoute = (pathname: string): boolean =>
  pathname === TIM_PAGE_ROUTE || pathname === TIM_STATUS_ROUTE || pathname === TIM_MEDIA_ROUTE;

/**
 * The play origin a root-relative request from a proxied tim page belongs
 * to, read from its Referer (their page's referrer policy keeps the full
 * URL for same-origin requests); null for every other request.
 */
export const timAssetOrigin = (request: Request): string | null => {
  const referer = request.headers.get("referer");
  if (referer === null) return null;
  let page: URL;
  try {
    page = new URL(referer);
  } catch {
    return null;
  }
  if (page.origin !== new URL(request.url).origin || page.pathname !== TIM_PAGE_ROUTE) return null;
  const rec = page.searchParams.get("r");
  const known = isSessionId(rec) ? mounts.get(rec)?.playOrigin : undefined;
  if (known !== undefined && known !== null) return known;
  return httpsUrl(page.searchParams.get("u"))?.origin ?? null;
};

/** Forwards one root-relative request of a proxied tim page to its play host. */
export const forwardTimAsset = async (request: Request, playOrigin: string): Promise<Response> => {
  const { pathname, search } = new URL(request.url);
  const headers: Record<string, string> = {
    "user-agent": BROWSER_UA,
    accept: request.headers.get("accept") ?? "*/*",
    origin: playOrigin,
    referer: `${playOrigin}/`,
  };
  let upstream: Response;
  try {
    upstream = await fetch(`${playOrigin}${pathname}${search}`, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS),
    });
  } catch {
    return plain(502, "The tim play host did not answer.");
  }
  const out = new Headers({ "cache-control": "no-store" });
  // No content-length: fetch hands over the decoded body, not the wire bytes.
  for (const name of ["content-type", "last-modified", "etag"]) {
    const value = upstream.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: out });
};
