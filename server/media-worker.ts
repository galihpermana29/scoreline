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

const PAGE_TIMEOUT_MS = 10_000;

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";

const badRequest = (message: string): Response =>
  new Response(message, { status: 400, headers: { "content-type": "text/plain" } });

const isHostname = (value: string): boolean => /^[A-Za-z0-9.-]+$/.test(value);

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
const gateSpoofScript = (spoof: string, playerHost: string): string => `<script>(function(){
var SPOOF = ${JSON.stringify(spoof)};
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
    try { return "/mp?u=" + encodeURIComponent(u) + "&h=" + encodeURIComponent(playerHost); } catch (e) { return u; }
  };
  var isBad = function (u) { var h = hostnameOf(u); return h !== null && h !== selfHost && badHosts.has(h); };
  var realFetch = window.fetch;
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && typeof input.url === "string" ? input.url : null);
    if (url !== null && isBad(url)) {
      input = typeof input === "string" ? rescue(url) : new Request(rescue(url));
    }
    return realFetch.call(window, input, init).catch(function (err) {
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
      if (isBad(url)) arguments[1] = rescue(url);
    }
    return realOpen.apply(this, arguments);
  };
  var realSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    var xhr = this;
    var reqUrl = typeof xhr.__rescueUrl === "string" ? xhr.__rescueUrl : null;
    xhr.addEventListener("error", function () {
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
}

/** GET /{lang}/player.html - the proxied, spoof-injected player page. */
const playerPage = async (request: Request, params: PageParams, pathname: string): Promise<Response> => {
  const { host, mdata, ilang, spoof } = params;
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
  html = html.replace(/<head([^>]*)>/i, (match) => match + gateSpoofScript(spoofUrl.href, host));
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
const rewritePlaylist = (text: string, baseUrl: string, mediaHost: string, serverOrigin: string): string => {
  const toProxy = (raw: string): string => {
    try {
      const absolute = new URL(raw, baseUrl).href;
      return `${serverOrigin}/mp?u=${encodeURIComponent(absolute)}&h=${encodeURIComponent(mediaHost)}`;
    } catch {
      return raw;
    }
  };
  const rewriteUriAttributes = (line: string): string =>
    line.replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${toProxy(uri)}"`);
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (line.trim() === "") return line;
      if (line.startsWith("#")) return rewriteUriAttributes(line);
      return toProxy(line.trim());
    })
    .join("\n");
};

/** GET /mp - the origin-spoofed media proxy with credentialed CORS. */
const mediaProxy = async (request: Request): Promise<Response> => {
  const params = new URL(request.url).searchParams;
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
    const rewritten = rewritePlaylist(
      text,
      upstreamResponse.url,
      mediaHost,
      new URL(request.url).origin,
    );
    out.set("content-type", "application/vnd.apple.mpegurl");
    out.delete("content-length");
    return new Response(rewritten, { status: upstreamResponse.status, headers: out });
  }
  const rest = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(first.value);
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          controller.close();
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
export const workerRouter = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  if (request.method !== "GET") return badRequest("GET only.");
  if (url.pathname === "/mp") return mediaProxy(request);
  if (PAGE_ROUTE.test(url.pathname)) {
    const params = url.searchParams;
    const host = params.get("host") ?? "";
    const mdata = params.get("mdata") ?? "";
    const ilang = params.get("ilang") ?? "id";
    const spoof = params.get("spoof") ?? "";
    if (host === "" || mdata === "" || spoof === "") {
      return badRequest("Missing host, mdata or spoof.");
    }
    return playerPage(request, { host, mdata, ilang, spoof }, url.pathname);
  }
  return new Response("Not found.", { status: 404 });
};
