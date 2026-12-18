/**
 * The single implementation of the three same-origin endpoints the client
 * depends on: /api/config, /api/probe-player and /api/resolve-redirect.
 *
 * In dev they are served by the Vite middlewares in vite.config.ts; in
 * production by thin Vercel Edge functions in api/. Both delegate here, so
 * the two surfaces cannot drift. Everything below uses only Web APIs
 * (Request/Response/fetch) so it runs in both runtimes.
 *
 * The source-network hosts live only in environment variables (gitignored
 * `.env` locally, hosting-provider settings in production). They are served
 * to the client through /api/config and are never compiled into anything
 * the browser ships.
 */

const MAX_HOPS = 5;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The operator's hosts sit behind Cloudflare and answer best to browser-like
 * clients (the API/CDN hosts 403 non-browser ones outright), so the resolver
 * identifies as a normal desktop browser.
 */
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";

type Env = Record<string, string | undefined>;

/** Reads `process.env` without importing Node types (Edge runtime has it too). */
const processEnv = (): Env =>
  (globalThis as { process?: { env: Env } }).process?.env ?? {};

const envList = (name: string, env?: Env): string[] =>
  ((env ?? processEnv())[name] ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter((host) => host !== "");

/** Reads one env value, trimmed (single-URL settings like the media worker). */
const envValue = (name: string, env?: Env): string =>
  ((env ?? processEnv())[name] ?? "").trim();

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      // Mirrors rotate and 301s can be long-lived at the edge; never cache the answer.
      "cache-control": "no-store",
    },
  });

const badRequest = (message: string): Response => jsonResponse({ message }, 400);

/** Basic SSRF guard: only public http(s) hosts may be probed. */
const isProbeable = (url: URL): boolean => {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^(127\.|0\.|10\.|192\.168\.|169\.254\.)/.test(host)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
  return !/^(f[cd])/i.test(host.replace(/[^0-9a-f]/gi, ""));
};

/**
 * GET /api/config - the env-seeded host lists. Without it (or with the vars
 * unset) the client runs discovery-only on top of its localStorage caches.
 */
export const configEndpoint = (env?: Env): Response =>
  jsonResponse({
    entryHosts: envList("SCORELINE_ENTRY_HOSTS", env),
    redirectingEntryHosts: envList("SCORELINE_REDIRECTING_ENTRY_HOSTS", env),
    apiHosts: envList("SCORELINE_API_HOSTS", env),
    playerHosts: envList("SCORELINE_PLAYER_HOSTS", env),
    timApiHosts: envList("SCORELINE_TIM_API_HOSTS", env),
    // The media worker's origin (cloudflare/media-worker). Unset = player
    // mode stays unavailable; the app degrades to the honest page mode.
    mediaWorkerUrl: envValue("SCORELINE_MEDIA_WORKER_URL", env),
    // The clip recorder exists only on the self-hosted adapter, which sets
    // this itself; everywhere else the app hides Record.
    recorder: envValue("SCORELINE_RECORDER", env) === "1",
  });

/**
 * True when the response's framing policy forbids this app's origin from
 * embedding the URL. The framing-lock era arrived 2026-12-12: the source's
 * match pages and every mirror front answer 200 but carry
 * `X-Frame-Options: SAMEORIGIN` plus `CSP frame-ancestors 'self'`, so the
 * browser refuses to render the frame while its load event still fires - a
 * blank frame no client can tell from a healthy one. The probe fetch
 * receives the same framing headers the iframe navigation will, so the
 * verdict is decided before anything mounts. No framing headers = frameable.
 * `ALLOW-FROM` is legacy and Chromium ignores it; so does this.
 */
const frameBlockedBy = (
  xFrameOptions: string | null,
  contentSecurityPolicy: string | null,
  embedderOrigin: string,
): boolean => {
  const xfo = (xFrameOptions ?? "").toLowerCase();
  if (xfo.includes("deny") || xfo.includes("sameorigin")) return true;
  const directives = (contentSecurityPolicy ?? "").match(/frame-ancestors[^;]*/gi);
  if (directives === null) return false;
  let embedderHost = "";
  try {
    embedderHost = new URL(embedderOrigin).hostname;
  } catch {
    return false;
  }
  // Every frame-ancestors directive must allow us; one that lists neither `*`
  // nor this app's origin/host is a lock.
  for (const directive of directives) {
    const sources = directive.replace(/frame-ancestors/gi, "").trim().split(/\s+/);
    if (sources.includes("*")) continue;
    const allowsUs = sources.some((source) => {
      const bare = source.replace(/^'/, "").replace(/\/$/, "");
      return source === embedderOrigin || bare === embedderOrigin || bare === embedderHost;
    });
    if (!allowsUs) return true;
  }
  return false;
};

/**
 * GET /api/probe-player?url=<https url>[&referrerless=1] - requests a player
 * embed URL exactly as the browser's iframe navigation will (real Sec-Fetch
 * metadata, and the app's own Referer - OMITTED when `referrerless=1`, which
 * is what the watch screen's player-mode iframe actually sends: its
 * referrerPolicy is "same-origin", so the cross-site navigation carries no
 * Referer, and the source's edge answers referer-less and referer-carrying
 * navigations differently per generation - measured 2026-12-12, the current
 * player hosts 401/403 the referer-less one while the previous generation
 * serves it) and reports the HTTP status the host answered with, plus
 * whether the response's framing policy refuses this app's origin, so the
 * watch screen can tell a healthy embed from a 401 text page or a
 * framing-locked blank before mounting it. 200 with
 * {url, status, ok, frameBlocked}; 502 when the transport failed.
 */
export const probePlayerEndpoint = async (request: Request): Promise<Response> => {
  const params = new URL(request.url).searchParams;
  const input = params.get("url");
  if (input === null || input === "") return badRequest("Missing url parameter.");

  let target: URL;
  try {
    target = new URL(input);
  } catch {
    return badRequest("url parameter is not a valid absolute URL.");
  }
  if (!isProbeable(target)) return badRequest("Only public http(s) URLs can be probed.");

  // The Referer the real iframe navigation will carry: this app's own origin,
  // as the request reached the endpoint. Player-mode probes ask for the
  // referer-less variant to mirror their frame exactly.
  const refererOrigin = new URL(request.url).origin;
  const refererless = params.get("referrerless") === "1";
  const referer = refererless ? null : `${refererOrigin}/`;

  try {
    const response = await fetch(target.href, {
      redirect: "follow",
      headers: {
        "user-agent": BROWSER_UA,
        accept: "text/html,application/xhtml+xml",
        "accept-language": "en",
        ...(referer === null ? {} : { referer }),
        "sec-fetch-dest": "iframe",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "cross-site",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // Free the socket; only the status line matters.
    await response.body?.cancel().catch(() => undefined);
    return jsonResponse({
      url: response.url,
      status: response.status,
      ok: response.ok,
      frameBlocked: frameBlockedBy(
        response.headers.get("x-frame-options"),
        response.headers.get("content-security-policy"),
        refererOrigin,
      ),
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error && error.name === "TimeoutError"
        ? `Timed out after ${REQUEST_TIMEOUT_MS} ms while probing ${target.href}.`
        : error instanceof Error
          ? error.message
          : "Player probe failed.";
    return jsonResponse({ message }, 502);
  }
};

/**
 * GET /api/resolve-redirect?url=<http(s) url> - walks a URL's server-side
 * redirect chain one hop at a time (fetch redirect: "manual") and returns the
 * full hop list. The browser cannot do this itself: cross-origin redirect
 * destinations are hidden from page JS by design. 200 with
 * {input, hops, finalUrl, redirected}; 508 when the chain loops.
 */
export const resolveRedirectEndpoint = async (request: Request): Promise<Response> => {
  const input = new URL(request.url).searchParams.get("url");
  if (input === null || input === "") return badRequest("Missing url parameter.");

  let start: URL;
  try {
    start = new URL(input);
  } catch {
    return badRequest("url parameter is not a valid absolute URL.");
  }
  if (!isProbeable(start)) return badRequest("Only public http(s) URLs can be resolved.");

  const hops: { url: string; status: number; location: string | null }[] = [];
  let current = start.href;

  try {
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      const response = await fetch(current, {
        redirect: "manual",
        headers: { "user-agent": BROWSER_UA, "accept-language": "en" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const location = response.headers.get("location");
      hops.push({ url: current, status: response.status, location });
      // Free the socket; the body is never needed.
      await response.body?.cancel().catch(() => undefined);

      const isRedirect = response.status >= 300 && response.status < 400;
      if (!isRedirect || location === null) {
        return jsonResponse({ input: start.href, hops, finalUrl: current, redirected: hops.length > 1 });
      }
      current = new URL(location, current).href; // handle relative Locations
    }
    return jsonResponse({ message: `More than ${MAX_HOPS} redirects; the chain looks looped.` }, 508);
  } catch (error: unknown) {
    const message =
      error instanceof Error && error.name === "TimeoutError"
        ? `Timed out after ${REQUEST_TIMEOUT_MS} ms while probing ${current}.`
        : error instanceof Error
          ? error.message
          : "Redirect resolution failed.";
    return jsonResponse({ message }, 502);
  }
};

/**
 * The gate spoof injected into the proxied player page (rung 3, built
 * 2026-12-12 night - every layer below is behaviorally proven from a
 * non-allowlisted origin, `.scratch/rung3-player/`):
 *
 * 1. `window.URL` wrap - THE layer that passes the verdict. Their gate's
 *    referrer getter reads window.location.ancestorOrigins (unforgeable in
 *    Chromium; referrer-policy tricks and document.referrer redefinition
 *    change nothing), but the verdict path resolves that string through
 *    `new URL(referrer).host` - ordinary global JS. The wrap rewrites any
 *    string starting with the real parent origin (read live from this very
 *    page's ancestorOrigins) into the spoofed allowlisted mirror URL.
 * 2. Storage and cookie shims - the response carries `CSP sandbox` without
 *    allow-same-origin, so the frame is an opaque origin and real
 *    sessionStorage/localStorage/document.cookie access THROWS; their
 *    rb-session caching would die there. The shims give their code plain
 *    in-memory stores instead, so the isolation costs nothing.
 * 3. document.location shadow (ancestorOrigins faked) and document.referrer
 *    redefine - belt and braces for any other read path their code grows.
 */
const gateSpoofScript = (spoof: string): string => `<script>(function(){
try {
  var SPOOF = ${JSON.stringify(spoof)};
  var realAncestor = null;
  try { realAncestor = window.location.ancestorOrigins && window.location.ancestorOrigins[0] || null; } catch (e) {}
  var RealURL = window.URL;
  function FakeURL(u, b) {
    if (typeof u === "string" && realAncestor && u.indexOf(realAncestor) === 0) return Reflect.construct(RealURL, [SPOOF, b]);
    return Reflect.construct(RealURL, [u, b]);
  }
  FakeURL.prototype = RealURL.prototype;
  FakeURL.createObjectURL = RealURL.createObjectURL;
  FakeURL.revokeObjectURL = RealURL.revokeObjectURL;
  window.URL = FakeURL;
  // A real Storage object also answers bracket/property reads and writes
  // (s["k"], s.k, s.k = v) - a bare method object loses their rb-session
  // chain the moment their code reads a cached key that way (measured live
  // 2026-12-12: the player booted, stream/detail answered 200, and the
  // video never left their "signal processing" state until the store
  // learned property access). The Proxy forwards every property get/set
  // to the map, like the real thing.
  var makeStore = function () {
    var m = new Map();
    var api = {
      getItem: function (k) { return m.has(String(k)) ? m.get(String(k)) : null; },
      setItem: function (k, v) { m.set(String(k), String(v)); },
      removeItem: function (k) { m.delete(String(k)); },
      clear: function () { m.clear(); },
      key: function (i) { return Array.from(m.keys())[i] || null; }
    };
    return new Proxy(api, {
      get: function (t, k) {
        if (k in t) return t[k];
        if (k === "length") return m.size;
        if (typeof k === "string") return m.has(k) ? m.get(k) : null;
        return undefined;
      },
      set: function (t, k, v) { if (typeof k === "string") m.set(k, String(v)); return true; },
      has: function (t, k) { return k in t || m.has(k); },
      deleteProperty: function (t, k) { m.delete(k); return true; },
      getOwnPropertyDescriptor: function (t, k) {
        if (k in t) return Object.getOwnPropertyDescriptor(t, k);
        if (typeof k === "string" && m.has(k)) return { value: m.get(k), writable: true, enumerable: true, configurable: true };
        return undefined;
      },
      ownKeys: function () { return Array.from(m.keys()); }
    });
  };
  var ssStore = makeStore();
  var lsStore = makeStore();
  try { Object.defineProperty(window, "sessionStorage", { get: function () { return ssStore; }, configurable: true }); } catch (e) {}
  try { Object.defineProperty(window, "localStorage", { get: function () { return lsStore; }, configurable: true }); } catch (e) {}
  try {
    var jar = "";
    Object.defineProperty(document, "cookie", { get: function () { return jar; }, set: function (v) { jar = v; }, configurable: true });
  } catch (e) {}
  var real = document.location;
  var list = { length: 1, 0: SPOOF, item: function (i) { return i === 0 ? SPOOF : null; }, contains: function (s) { return s === SPOOF; } };
  var fakeLocation = new Proxy(real, {
    get: function (t, k) {
      if (k === "ancestorOrigins") return list;
      var v = t[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
    set: function (t, k, v) { t[k] = v; return true; }
  });
  Object.defineProperty(document, "location", { get: function () { return fakeLocation; }, configurable: true });
  Object.defineProperty(document, "referrer", { get: function () { return SPOOF; }, configurable: true });
} catch (e) {}
})();</script>`;

/**
 * GET /api/live-player?host=<player host>&mdata=<base64>&ilang=<lang>&spoof=<allowlisted mirror url>
 * - the rung-3 in-site player embed. Serves the source's bare player page
 * same-origin to the app, path-mirrored (/id/player.html) so the page's NUXT
 * router still matches its route (a path-mangled copy boots the layout but
 * never mounts the player), with the gate spoof injected before any of their
 * code runs and the relative /js/ assets rewritten onto the upstream host.
 * The response carries `CSP sandbox allow-scripts allow-popups`: their
 * ad/player code then runs in an opaque origin and can never touch the app's
 * storage, while the storage shims inside the spoof keep their player
 * working - the isolation costs nothing (verified live, both modes back to
 * back from a non-allowlisted origin).
 */
export const livePlayerEndpoint = async (request: Request): Promise<Response> => {
  const params = new URL(request.url).searchParams;
  const host = params.get("host") ?? "";
  const mdata = params.get("mdata") ?? "";
  const ilang = params.get("ilang") ?? "id";
  const spoof = params.get("spoof") ?? "";

  if (host === "" || mdata === "" || spoof === "") {
    return new Response("Missing host, mdata or spoof parameter.", { status: 400 });
  }
  if (!/^[A-Za-z0-9.-]+$/.test(host) || !/^[A-Za-z0-9+/=]+$/.test(mdata)) {
    return new Response("Malformed parameter.", { status: 400 });
  }
  let spoofUrl: URL;
  let target: URL;
  try {
    spoofUrl = new URL(spoof);
    target = new URL(`https://${host}/id/player.html`);
  } catch {
    return new Response("Malformed parameter.", { status: 400 });
  }
  if (spoofUrl.protocol !== "https:" || !isProbeable(spoofUrl) || !isProbeable(target)) {
    return new Response("Only public https spoofs and public hosts are allowed.", { status: 400 });
  }
  target.searchParams.set("mdata", mdata);
  target.searchParams.set("ilang", ilang);

  try {
    const response = await fetch(target.href, {
      headers: {
        "user-agent": BROWSER_UA,
        accept: "text/html,application/xhtml+xml",
        "accept-language": "en",
        // The edge answers referer-less navigations per mood; carry ours.
        referer: `${new URL(request.url).origin}/`,
        "sec-fetch-dest": "iframe",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "cross-site",
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      return new Response(`The player host answered ${response.status}.`, { status: 502 });
    }
    let html = await response.text();
    if (!/<head/i.test(html)) {
      return new Response("The player host did not answer a player page.", { status: 502 });
    }
    html = html.replace(/<head([^>]*)>/i, (match) => match + gateSpoofScript(spoofUrl.href));
    // Relative player-host assets (mtg.js) must stay on the upstream host.
    html = html.replace(/(src|href)="\/js\//g, `$1="https://${host}/js/`);
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // Opaque-origin isolation: their code runs sandboxed, off the app's origin.
        "content-security-policy": "sandbox allow-scripts allow-popups",
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Live player proxy failed.";
    return new Response(message, { status: 502 });
  }
};
