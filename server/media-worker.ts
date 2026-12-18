/**
 * The media worker routes, ported from cloudflare/media-worker/src/index.ts
 * (proven live end to end 2026-12-12; every layer below was measured, not
 * guessed) so the self-hosted Node adapter (server/selfhost.ts) can serve
 * the rung-3 player proxy from the SAME origin as the app - the deployment
 * shape whose whole point is the home server's residential egress, the only
 * egress the source's media CDN accepts (see the 2026-12-13 dated facts).
 *
 * Keep this file in sync with cloudflare/media-worker/src/index.ts when
 * either changes: the injected script and the playlist rewriter are the two
 * proven-live pieces where silent divergence would break playback.
 *
 * Differences vs the worker (all mechanical, none behavioral):
 * - exports a plain async router instead of a `fetch` handler object;
 * - the player-page upstream fetch carries an AbortSignal timeout (the
 *   worker platform bounded it; Node does not).
 *
 * One deliberate divergence (2026-12-19): the clip recorder. When the
 * self-hosted adapter passes its CaptureHooks (server/recorder.ts), a
 * `rec=<session>` on the player page arms proactive /mp routing in the
 * injected script and /mp tags and keeps the session's segments. Without
 * hooks (and in the Cloudflare twin, which is not developed further) every
 * route behaves exactly as before.
 *
 * Two routes, both on the server's own origin:
 *
 *   GET /{lang}/player.html?host=<player host>&mdata=<base64>&ilang=<lang>&spoof=<allowlisted mirror url>
 *     Serves the source's bare player page with the gate spoof injected
 *     before any of their code runs. Path-mirrored on purpose: the page's
 *     NUXT router only mounts the player component at /{lang}/player.html.
 *
 *   GET /mp?u=<upstream url>&h=<player host>
 *     The media rescue: the source's media relay gates by browser origin
 *     (only the player host's own origin gets CORS), which no page-level
 *     trick can satisfy - so the injected fetch/XHR wrappers learn the
 *     failed host on the first CORS failure and rewrite every later request
 *     here, and this route fetches upstream with the player host as
 *     Origin/Referer server-side. Range requests pass through for seeking.
 *
 * Hostnames are never hardcoded: the app passes the player host it picked
 * (its own discovery), and the spoof origin it claimed (a mirror from its
 * own params decode) - see src/api/player.ts in the app.
 */

import { isSessionId, segmentTagFrom, streamKeyOf, type CaptureHooks } from "./recorder.js";

const PAGE_TIMEOUT_MS = 10_000;

export const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";

const badRequest = (message: string): Response =>
  new Response(message, { status: 400, headers: { "content-type": "text/plain" } });

export const isHostname = (value: string): boolean => /^[A-Za-z0-9.-]+$/.test(value);

/**
 * The injected gate spoof - each section isolated, because the single-try
 * version died silently at an unrelated redefine and took the rest with it
 * (measured live; the sections below that throw are deliberately absent):
 *
 * 1. `window.URL` wrap - THE layer that passes their referer gate. The gate
 *    reads window.location.ancestorOrigins (unforgeable) but resolves the
 *    referrer through `new URL(referrer).host` - ordinary global JS. The
 *    wrap rewrites anything starting with the real parent origin (read live
 *    from the page's own ancestorOrigins) into the claimed mirror URL.
 * 2. document.referrer redefine - belt and braces for read paths that
 *    consume the referrer string directly.
 * 3. The media rescue wrappers: fetch/XHR wrapped, failed hosts learned on
 *    the first CORS failure, every later request to a learned host
 *    rewritten to this server's /mp route (relative - same origin); hls's
 *    own retry loop converges within one round-trip. Their XHRs run with
 *    withCredentials, so /mp echoes the request Origin and allows
 *    credentials (a wildcard ACAO fails credentialed requests by spec).
 *    The frame's own host is never learned - a failed self-request once
 *    poisoned the chain into a rescue loop.
 *
 * Deliberately absent vs the old /api/live-player endpoint: the storage
 * shims and the document.location shadow. On this server's origin the
 * frame keeps a real origin, so real storage works (the shims are
 * unnecessary), and the location shadow always threw ("Cannot redefine
 * property: location") while buying nothing - their getter reads
 * window.location.
 */
const gateSpoofScript = (spoof: string, playerHost: string, session: string | null): string => `<script>(function(){
var SPOOF = ${JSON.stringify(spoof)};
var SESSION = ${JSON.stringify(session)};
var RealURL = window.URL;
try {
  var realAncestor = null;
  try { realAncestor = window.location.ancestorOrigins && window.location.ancestorOrigins[0] || null; } catch (e) {}
  function FakeURL(u, b) {
    if (typeof u === "string" && realAncestor && u.indexOf(realAncestor) === 0) return Reflect.construct(RealURL, [SPOOF, b]);
    return Reflect.construct(RealURL, [u, b]);
  }
  FakeURL.prototype = RealURL.prototype;
  FakeURL.createObjectURL = RealURL.createObjectURL;
  FakeURL.revokeObjectURL = RealURL.revokeObjectURL;
  window.URL = FakeURL;
} catch (e) {}
try { Object.defineProperty(document, "referrer", { get: function () { return SPOOF; }, configurable: true }); } catch (e) {}
try {
  var playerHost = ${JSON.stringify(playerHost)};
  var badHosts = new Set();
  var selfHost = window.location.hostname;
  var hostnameOf = function (u) { try { return new RealURL(u).hostname; } catch (e) { return null; } };
  var rescue = function (u) {
    try { return "/mp?u=" + encodeURIComponent(u) + "&h=" + encodeURIComponent(playerHost) + (SESSION ? "&r=" + encodeURIComponent(SESSION) : ""); } catch (e) { return u; }
  };
  var isBad = function (u) { var h = hostnameOf(u); return h !== null && h !== selfHost && badHosts.has(h); };
  // Recording (a session id on this mount): route media through /mp from
  // the first playlist seen, not only after a CORS failure, so the server
  // keeps every segment it relays. Hosts learned this way are given back to
  // the direct path if the proxied route keeps failing - playback never
  // depends on the recorder - and the app is told so it can hide Record.
  var proactive = new Set();
  var proxiedFailures = 0;
  var recordingOff = false;
  var learnPlaylistHost = function (u) {
    if (!SESSION || recordingOff) return;
    var h = hostnameOf(u);
    if (h !== null && h !== selfHost && !badHosts.has(h)) { badHosts.add(h); proactive.add(h); }
  };
  var proxiedOutcome = function (ok) {
    if (!SESSION || recordingOff) return;
    if (ok) { proxiedFailures = 0; return; }
    proxiedFailures += 1;
    if (proxiedFailures < 4 || proactive.size === 0) return;
    proactive.forEach(function (h) { badHosts.delete(h); });
    proactive.clear();
    recordingOff = true;
    try { window.parent.postMessage({ scoreline: "recording-unavailable" }, window.location.origin); } catch (e) {}
  };
  var isPlaylistText = function (t) { return typeof t === "string" && t.slice(0, 16).indexOf("#EXTM3U") !== -1; };
  // A playlist URL is routed from its very first request: switching a
  // running stream from direct to proxied mid-play stalled their player
  // (measured 2026-12-19 - it stopped at the end of the direct buffer right
  // after the first proxied playlist), while a stream that starts on /mp
  // plays through. The response sniff above stays as the backup for
  // playlists served under a disguised extension.
  var routeIfPlaylistUrl = function (u) {
    if (!SESSION || recordingOff) return;
    try { if (/\.m3u8$/i.test(new RealURL(u, window.location.href).pathname)) learnPlaylistHost(u); } catch (e) {}
  };
  var realFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : null);
    if (url !== null) routeIfPlaylistUrl(url);
    var proxied = url !== null && isBad(url);
    if (proxied) {
      input = typeof input === "string" ? rescue(url) : new Request(rescue(url));
    }
    return realFetch.call(window, input, init).then(function (response) {
      if (proxied) proxiedOutcome(response.ok);
      else if (url !== null && SESSION && !recordingOff && response.ok && response.body) {
        try {
          var reader = response.clone().body.getReader();
          reader.read().then(function (first) {
            reader.cancel().catch(function () {});
            if (first && first.value && isPlaylistText(new TextDecoder().decode(first.value.slice(0, 16)))) {
              learnPlaylistHost(url);
              learnPlaylistHost(response.url);
            }
          }).catch(function () {});
        } catch (e) {}
      }
      return response;
    }, function (err) {
      if (proxied) proxiedOutcome(false);
      throw err;
    }).catch(function (err) {
      if (url !== null && !isBad(url)) {
        var h = hostnameOf(url);
        if (h !== null && h !== selfHost) return realFetch.call(window, rescue(url), init);
      }
      throw err;
    });
  };
  var realOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    if (typeof url === "string") {
      this.__rescueUrl = url;
      routeIfPlaylistUrl(url);
      this.__proxied = isBad(url);
      if (this.__proxied) arguments[1] = rescue(url);
    }
    return realOpen.apply(this, arguments);
  };
  var realSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    var xhr = this;
    var reqUrl = typeof xhr.__rescueUrl === "string" ? xhr.__rescueUrl : null;
    xhr.addEventListener("load", function () {
      if (xhr.__proxied) { proxiedOutcome(xhr.status >= 200 && xhr.status < 400); return; }
      if (!reqUrl || !SESSION || recordingOff || xhr.status < 200 || xhr.status >= 300) return;
      try {
        if ((xhr.responseType === "" || xhr.responseType === "text") && isPlaylistText(xhr.responseText)) {
          learnPlaylistHost(reqUrl);
          learnPlaylistHost(xhr.responseURL);
        }
      } catch (e) {}
    });
    xhr.addEventListener("error", function () {
      if (xhr.__proxied) proxiedOutcome(false);
      if (reqUrl && !isBad(reqUrl)) {
        var h = hostnameOf(reqUrl);
        if (h !== null && h !== selfHost) badHosts.add(h);
      }
    });
    return realSend.apply(this, arguments);
  };
} catch (e) {}
})();</script>`;

interface PageParams {
  host: string;
  mdata: string;
  ilang: string;
  spoof: string;
  /** The app's recording session for this mount, when the server records. */
  session: string | null;
}

/** GET /{lang}/player.html - the proxied, spoof-injected player page. */
const playerPage = async (request: Request, params: PageParams, pathname: string): Promise<Response> => {
  const { host, mdata, ilang, spoof, session } = params;
  if (!isHostname(host) || !/^[A-Za-z0-9+/=]+$/.test(mdata)) {
    return badRequest("Malformed host or mdata.");
  }
  let spoofUrl: URL;
  let target: URL;
  try {
    spoofUrl = new URL(spoof);
    target = new URL(`https://${host}${pathname}`);
  } catch {
    return badRequest("Malformed spoof or target.");
  }
  if (spoofUrl.protocol !== "https:") return badRequest("The spoof must be https.");
  target.searchParams.set("mdata", mdata);
  target.searchParams.set("ilang", ilang);

  const upstream = await fetch(target.href, {
    headers: {
      "user-agent": BROWSER_UA,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "en",
      // The source's edge answers referer-less navigations per mood; carry one.
      referer: `${new URL(request.url).origin}/`,
      "sec-fetch-dest": "iframe",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "cross-site",
    },
    // The worker platform bounded this fetch; Node does not, so bound it here.
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  });
  if (!upstream.ok) {
    return new Response(`The player host answered ${upstream.status}.`, { status: 502 });
  }
  let html = await upstream.text();
  if (!/<head/i.test(html)) {
    return new Response("The player host did not answer a player page.", { status: 502 });
  }
  html = html.replace(/<head([^>]*)>/i, (match) => match + gateSpoofScript(spoofUrl.href, host, session));
  // Relative player-host assets (mtg.js) stay on the upstream host.
  html = html.replace(/(src|href)="\/js\//g, `$1="https://${host}/js/`);
  // No CSP sandbox: the opaque origin stalls their player (measured both
  // ways); this server's own origin is the isolation boundary instead.
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
};

/**
 * Rewrites an HLS playlist so EVERY media URI becomes an absolute /mp URL on
 * this server. The relay's playlists come in two flavors - absolute segment
 * URLs on the relay host (those fail browser CORS and the injected rescue
 * wrappers learn to send them through /mp) and RELATIVE segment names
 * (measured live 2026-12-12 night: `1797083393692.json?...` - hls resolves
 * those against the playlist's own URL, which is this server's /mp route,
 * so they land on this server's root and 404 forever - the "keeps spinning"
 * report). Rewriting the playlist makes both flavors uniform: every byte of
 * media flows through the origin-spoofed proxy, no browser-side learning
 * needed for segments. URI="..." attributes (keys, maps, renditions) are
 * rewritten the same way.
 */
export const rewritePlaylist = (
  text: string,
  baseUrl: string,
  mediaHost: string,
  serverOrigin: string,
  tagging: { session: string; stream: string } | null,
  // The proxy route the URIs point at: /mp here, /tim-mp for the tim proxy
  // (server/tim-proxy.ts), which shares this rewriter and its tagging.
  route = "/mp",
): { text: string; discontinuities: number[] } => {
  const toProxy = (raw: string, extra: string): string => {
    try {
      const absolute = new URL(raw, baseUrl).href;
      return `${serverOrigin}${route}?u=${encodeURIComponent(absolute)}&h=${encodeURIComponent(mediaHost)}${extra}`;
    } catch {
      return raw;
    }
  };
  // Recording: every URI carries the session; a media segment line also
  // carries its stream identity, media sequence and duration, so the
  // recorder can key and time it when its bytes stream back through /mp.
  const sessionParam = tagging === null ? "" : `&r=${encodeURIComponent(tagging.session)}`;
  const rewriteUriAttributes = (line: string): string =>
    line.replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${toProxy(uri, sessionParam)}"`);
  let sequence = 0;
  let duration: number | null = null;
  let discontinuity = false;
  const discontinuities: number[] = [];
  const lines = text.split(/\r?\n/).map((line) => {
    if (line.trim() === "") return line;
    if (line.startsWith("#")) {
      const mediaSequence = /^#EXT-X-MEDIA-SEQUENCE:\s*(\d+)/.exec(line);
      if (mediaSequence?.[1] !== undefined) sequence = Number.parseInt(mediaSequence[1], 10);
      const extinf = /^#EXTINF:\s*([\d.]+)/.exec(line);
      if (extinf?.[1] !== undefined) duration = Number.parseFloat(extinf[1]);
      if (line.startsWith("#EXT-X-DISCONTINUITY") && !line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE")) discontinuity = true;
      return rewriteUriAttributes(line);
    }
    if (duration === null || tagging === null) return toProxy(line.trim(), sessionParam);
    const tag = `${sessionParam}&k=${encodeURIComponent(tagging.stream)}&q=${sequence}&d=${duration}`;
    if (discontinuity) discontinuities.push(sequence);
    sequence += 1;
    duration = null;
    discontinuity = false;
    return toProxy(line.trim(), tag);
  });
  return { text: lines.join("\n"), discontinuities };
};

/** GET /mp - the origin-spoofed media proxy with credentialed CORS. */
const mediaProxy = async (request: Request, hooks: CaptureHooks | null): Promise<Response> => {
  const params = new URL(request.url).searchParams;
  const session = hooks !== null && isSessionId(params.get("r")) ? params.get("r") : null;
  const upstream = params.get("u");
  const mediaHost = params.get("h");
  if (upstream === null || mediaHost === null || !isHostname(mediaHost)) {
    return badRequest("Missing or malformed u/h.");
  }
  let target: URL;
  try {
    target = new URL(upstream);
  } catch {
    return badRequest("Malformed upstream.");
  }
  if (target.protocol !== "https:") return badRequest("Only https upstreams are proxied.");

  const headers: Record<string, string> = {
    "user-agent": BROWSER_UA,
    accept: "*/*",
    referer: `https://${mediaHost}/`,
    // The one header the browser cannot write and the relay demands.
    origin: `https://${mediaHost}`,
  };
  const range = request.headers.get("range");
  if (range !== null) headers.range = range;

  const upstreamResponse = await fetch(target.href, { headers, redirect: "follow" });
  const out = new Headers({
    // Credentialed CORS: their hls XHRs use withCredentials, and a wildcard
    // ACAO fails those by spec - echo the request's Origin instead.
    "access-control-allow-origin": request.headers.get("origin") ?? "null",
    "access-control-allow-credentials": "true",
    "cache-control": "no-store",
  });
  for (const passthrough of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified"]) {
    const value = upstreamResponse.headers.get(passthrough);
    if (value !== null) out.set(passthrough, value);
  }

  // Playlist sniffing: read the first chunk of every response - a playlist
  // starts with #EXTM3U and gets rewritten (its own content-type disguise
  // varies: m3u8, json, even text/html, so the bytes are the only truth);
  // anything else (segments are multi-megabyte) is streamed through
  // untouched with the first chunk prepended.
  if (upstreamResponse.body === null) {
    return new Response(null, { status: upstreamResponse.status, headers: out });
  }
  const reader = upstreamResponse.body.getReader();
  const first = await reader.read();
  if (first.done) {
    return new Response(null, { status: upstreamResponse.status, headers: out });
  }
  const head = new TextDecoder().decode(first.value.slice(0, 16));
  if (head.includes("#EXTM3U")) {
    const chunks: Uint8Array[] = [first.value];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder().decode(merged);
    const stream = streamKeyOf(upstreamResponse.url || target.href);
    const rewritten = rewritePlaylist(
      text,
      upstreamResponse.url,
      mediaHost,
      new URL(request.url).origin,
      session === null ? null : { session, stream },
    );
    if (session !== null && hooks !== null && upstreamResponse.ok && /#EXTINF/.test(text)) {
      hooks.notePlaylist(session, stream, rewritten.discontinuities);
    }
    out.set("content-type", "application/vnd.apple.mpegurl");
    out.delete("content-length");
    return new Response(rewritten.text, { status: upstreamResponse.status, headers: out });
  }
  // Recording: a whole (un-ranged) tagged segment is kept once its bytes
  // have streamed through to the player - the player is never slowed by it.
  const tag = hooks !== null && range === null && upstreamResponse.status === 200 ? segmentTagFrom(params) : null;
  const kept: Uint8Array[] | null = tag === null ? null : [first.value];
  const rest = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(first.value);
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            kept?.push(value);
            controller.enqueue(value);
          }
          controller.close();
          if (tag !== null && kept !== null && hooks !== null) {
            const total = kept.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            const bytes = new Uint8Array(total);
            let offset = 0;
            for (const chunk of kept) {
              bytes.set(chunk, offset);
              offset += chunk.byteLength;
            }
            void hooks.noteSegment(tag, bytes).catch(() => undefined);
          }
        } catch (error) {
          controller.error(error);
        }
      })();
    },
    cancel() {
      void reader.cancel();
    },
  });
  return new Response(rest, { status: upstreamResponse.status, headers: out });
};

const PAGE_ROUTE = /^\/[a-z][a-z]\/player\.html$/;

/**
 * The router for the two media-worker routes. The adapter calls this for
 * /mp and /{lang}/player.html; everything else here 404s (the adapter owns
 * the API and static routes).
 */
export const workerRouter = async (request: Request, hooks: CaptureHooks | null = null): Promise<Response> => {
  const url = new URL(request.url);
  if (request.method !== "GET") return badRequest("GET only.");
  if (url.pathname === "/mp") return mediaProxy(request, hooks);
  if (PAGE_ROUTE.test(url.pathname)) {
    const params = url.searchParams;
    const host = params.get("host") ?? "";
    const mdata = params.get("mdata") ?? "";
    const ilang = params.get("ilang") ?? "id";
    const spoof = params.get("spoof") ?? "";
    if (host === "" || mdata === "" || spoof === "") {
      return badRequest("Missing host, mdata or spoof.");
    }
    // The recording session rides only where a recorder listens (the
    // self-hosted adapter); elsewhere the page behaves exactly as before.
    const rec = params.get("rec");
    const session = hooks !== null && isSessionId(rec) ? rec : null;
    return playerPage(request, { host, mdata, ilang, spoof, session }, url.pathname);
  }
  return new Response("Not found.", { status: 404 });
};
