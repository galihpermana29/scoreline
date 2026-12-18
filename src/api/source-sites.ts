import { resolveRedirect } from "./redirect";

/**
 * Runtime discovery of the source network's rotating hosts (2026-10-16).
 *
 * The operator rotates domains as they get blocked: the main entry domain
 * moves roughly one generation per burn (a path-preserving Cloudflare 301
 * to the next domain), and the protobuf feed host can move with it. Every hardcoded origin is therefore a time bomb, so nothing in
 * this app hardcodes one for actual use - everything resolves through here.
 *
 * Two rotation facts drive the design (both verified live 2026-10-16):
 *
 * - The family serves the same site from several hosts at once: several
 *   domains answer 200 directly with the same routing and the same content.
 *   A plain browser fetch can verify any of them - their pages send
 *   Access-Control-Allow-Origin: * - and for a same-site CORS response,
 *   response.url reports the final URL even after redirects.
 * - Old-generation hosts answer with 301s that do NOT carry ACAO, so the
 *   browser blocks the whole cross-origin chain on them. Only the
 *   server-side resolver (see the plugin in vite.config.ts) can walk those.
 *   It is a dev middleware today; in production the direct-serving hosts
 *   above are what keep the app alive, and the resolver becomes optional.
 *
 * Resolutions are cached in localStorage with a TTL so the happy path costs
 * nothing, and a stale entry is still preferred over the compiled-in default
 * because it is the last thing that provably worked.
 */

/**
 * Feed path on any data host. Stable across generations so far: the
 * `sfver%3Ctoken%3E` segment is ignored by the backend (the placeholder from
 * the originally discovered URL still answers today), so only the host moves.
 */
export const FEED_PATH = "/sfver%3Ctoken%3E/api/match/live";

/**
 * The last-resort fallback host lists, served by the dev middleware
 * (`/api/config`) out of the gitignored `.env`. The client bundle contains
 * no hostname at all: discovery from the entry page and the params API is
 * the real path, these lists only seed the very first resolution, and a
 * deployment without the middleware simply runs on discovery + caches.
 */
type ServerDefaults = {
  entryHosts: readonly string[];
  redirectingEntryHosts: readonly string[];
  apiHosts: readonly string[];
  playerHosts: readonly string[];
  /**
   * The tim-streams second source's API origins (docs/tim-extra-streams.md).
   * There is no discovery chain for these: no entry page reveals them, so
   * this env list is the only source. Without it (and without a cached
   * event list) the tim feature resolves to "no extra channels", never to
   * an error.
   */
  timApiHosts: readonly string[];
  /** The media worker's origin - empty when not deployed/configured. */
  mediaWorkerUrl: string;
  /** True only on the self-hosted adapter, the one deployment with the clip recorder. */
  recorder: boolean;
};

const EMPTY_DEFAULTS: ServerDefaults = {
  entryHosts: [],
  redirectingEntryHosts: [],
  apiHosts: [],
  playerHosts: [],
  timApiHosts: [],
  mediaWorkerUrl: "",
  recorder: false,
};

let serverDefaults: Promise<ServerDefaults> | null = null;

const loadServerDefaults = (): Promise<ServerDefaults> => {
  serverDefaults ??= fetch("/api/config", { cache: "no-store" })
    .then((response) => {
      if (!response.ok) throw new Error(`Config endpoint answered ${response.status}.`);
      return response.json() as Promise<Partial<ServerDefaults>>;
    })
    .then((config): ServerDefaults => ({ ...EMPTY_DEFAULTS, ...config }))
    .catch(() => {
      // No middleware deployed (static build): discovery-only from here on.
      serverDefaults = null;
      return EMPTY_DEFAULTS;
    });
  return serverDefaults;
};

/**
 * The tim-streams second source's API origins (docs/tim-extra-streams.md).
 * Env-seeded only: unlike the source's hosts there is no discovery chain
 * for this family, so this list (plus the localStorage event cache) is
 * the whole truth. Empty when the config middleware is absent or the env
 * var is unset, and the tim feature then resolves to "no extra channels".
 */
export const timApiOrigins = async (): Promise<readonly string[]> => (await loadServerDefaults()).timApiHosts;

/**
 * The media worker's origin (cloudflare/media-worker - the rung-3 player
 * proxy with the media rescue, proven live end to end 2026-12-12). Env-seeded
 * only: the worker is deployed from its own wrangler project and its URL is
 * a deployment decision, not something to discover. Empty when the env var
 * is unset or the middleware is absent - player mode then stays
 * unavailable and the watch screen degrades to the honest page mode.
 */
export const mediaWorkerOrigin = async (): Promise<string> => (await loadServerDefaults()).mediaWorkerUrl;

/** Whether this deployment records clips (the self-hosted adapter only). */
export const recorderAvailable = async (): Promise<boolean> => (await loadServerDefaults()).recorder === true;

/**
 * The env-seeded player hosts - the previous generation(s) the operator has
 * rotated past but that may still serve (verified 2026-12-12: the previous
 * generation answers referer-less iframe navigations while the current one
 * 401/403s them, so the old host is exactly the one the player-mode embed
 * can still use). usePlayerHosts appends these after the discovered list;
 * the probe pipeline decides which candidate actually serves.
 */
export const playerHostDefaults = async (): Promise<readonly string[]> =>
  (await loadServerDefaults()).playerHosts;

/** Path probed on entry hosts; any language root proves the site is served. */
const ENTRY_PROBE_PATH = "/id";

const ENTRY_CACHE_KEY = "scoreline:entry-origin";
const API_HOSTS_CACHE_KEY = "scoreline:api-hosts";
/** Cached resolutions stay fresh for 10 minutes; probes cost real requests. */
const CACHE_TTL_MS = 10 * 60_000;

type Cached<T> = { at: number; value: T };

const readCache = <T>(key: string, maxAge: (age: number) => boolean): T | null => {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const entry = JSON.parse(raw) as Partial<Cached<T>>;
    if (entry.value === undefined || typeof entry.at !== "number") return null;
    if (!maxAge(Date.now() - entry.at)) return null;
    return entry.value;
  } catch {
    return null;
  }
};

const writeCache = <T>(key: string, value: T): void => {
  try {
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), value } satisfies Cached<T>));
  } catch {
    // Storage unavailable (private mode): resolution just runs uncached.
  }
};

const clearCache = (key: string): void => {
  try {
    localStorage.removeItem(key);
  } catch {
    // Same as above - nothing to do.
  }
};

/** The cached entry origin if still fresh, null otherwise. */
export const cachedEntryOrigin = (): string | null => readCache<string>(ENTRY_CACHE_KEY, (age) => age < CACHE_TTL_MS);

/** The cached player-host list if still fresh, null otherwise. */
export const cachedPlayerHosts = (): readonly string[] | null =>
  readCache<string[]>(PLAYER_HOSTS_CACHE_KEY, (age) => age < CACHE_TTL_MS);

/**
 * The cached play-site allowlist if still fresh, null when unknown. Written
 * by the same params decode that resolves the player hosts, so anywhere the
 * player list is being kept warm this list is too.
 */
export const cachedPlaySiteDomains = (): readonly string[] | null =>
  readCache<string[]>(PLAY_SITE_CACHE_KEY, (age) => age < CACHE_TTL_MS);

/**
 * The cached quiet-mirror origins if still fresh, null when this browser
 * has not decoded params yet. A fresh empty list means no brand is currently
 * ad-free, which is different from "not resolved".
 */
export const cachedNoAdMirrorOrigins = (): readonly string[] | null =>
  readCache<string[]>(NO_AD_MIRRORS_CACHE_KEY, (age) => age < CACHE_TTL_MS);

const staleEntryOrigin = (): string | null => readCache<string>(ENTRY_CACHE_KEY, () => true);

/**
 * Proves an entry host serves the site with a plain browser fetch. The fetch
 * follows redirects transparently; for a CORS-passed chain response.url is
 * the final URL, so a host that silently rotated (or a serving subdomain)
 * resolves to where it actually lands. The body is cancelled so the probe
 * costs one response header round-trip, not a page download.
 */
const probeEntryHost = async (origin: string): Promise<string | null> => {
  try {
    const response = await fetch(`${origin}${ENTRY_PROBE_PATH}`, { redirect: "follow", cache: "no-store" });
    const { url, ok } = response;
    await response.body?.cancel().catch(() => undefined);
    return ok ? new URL(url).origin : null;
  } catch {
    return null; // Network refusal or a CORS-blocked redirect chain: dead to us.
  }
};

/** In-flight resolution dedupe so parallel consumers trigger one probe set. */
let entryResolution: Promise<string> | null = null;

/**
 * The origin of the source site's entry pages, whichever generation is
 * currently alive. Never throws: every path degrades to the last known
 * origin and finally to the env-seeded default, so callers always have a
 * usable string even while the network is down.
 */
export const resolveEntryOrigin = async (fresh = false): Promise<string> => {
  if (!fresh) {
    const cached = cachedEntryOrigin();
    if (cached !== null) return cached;
    if (entryResolution !== null) return entryResolution;
  }
  entryResolution = (async () => {
    const defaults = await loadServerDefaults();
    // Stale cache first - it is the most likely host to still be alive -
    // then the direct-serving family hosts in generation order.
    const browserCandidates = [staleEntryOrigin(), ...defaults.entryHosts].flatMap((host) =>
      host === null || host === undefined || host === "" ? [] : [host],
    );
    for (const candidate of new Set(browserCandidates)) {
      const origin = await probeEntryHost(candidate);
      if (origin !== null) {
        writeCache(ENTRY_CACHE_KEY, origin);
        return origin;
      }
    }

    // Every directly served host is unreachable from here. Old-generation
    // hosts 301 to the current generation without ACAO, invisible to this
    // fetch, so walk them server-side where that redirect chain is visible.
    // The resolver is a dev middleware; when it is absent this simply skips.
    const serverCandidates = [staleEntryOrigin(), ...defaults.redirectingEntryHosts].flatMap((host) =>
      host === null || host === undefined || host === "" ? [] : [host],
    );
    for (const candidate of new Set(serverCandidates)) {
      try {
        const resolution = await resolveRedirect(`${candidate}${ENTRY_PROBE_PATH}`);
        const last = resolution.hops.at(-1);
        if (last !== undefined && last.status >= 200 && last.status < 300) {
          const origin = new URL(resolution.finalUrl).origin;
          writeCache(ENTRY_CACHE_KEY, origin);
          return origin;
        }
      } catch {
        // Host dead, timed out, or no resolver endpoint: try the next.
      }
    }

    // Nothing answered. Keep whatever last worked, else the env default
    // (empty when no config endpoint exists - the screen shows unavailable).
    return staleEntryOrigin() ?? defaults.entryHosts[0] ?? "";
  })();
  try {
    return await entryResolution;
  } finally {
    entryResolution = null;
  }
};

/**
 * The `apis-data*` hosts the entry page itself ships as its feed failover
 * list (an inline config block, observed 2026-10-16 as escaped URLs next to
 * LAN probe hosts). The entry page is CORS-open so the browser reads it
 * directly; slashes arrive escaped as \u002F and are normalised first.
 * Falls back to the last known host list and finally the env-seeded defaults.
 */
export const resolveApiHosts = async (fresh = false): Promise<readonly string[]> => {
  if (!fresh) {
    const cached = readCache<string[]>(API_HOSTS_CACHE_KEY, (age) => age < CACHE_TTL_MS);
    if (cached !== null && cached.length > 0) return cached;
  }
  try {
    const origin = await resolveEntryOrigin();
    const response = await fetch(`${origin}${ENTRY_PROBE_PATH}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`Entry page returned ${response.status}.`);
    const pageText = await response.text();
    // The config block escapes slashes as \u002F; normalise first, then
    // collect the apis-data* feed hosts (the apis-live* pair in the same
    // block answers tiny text markers, not the protobuf feed).
    const urls =
      pageText.replace(/\\u002[fF]/g, "/").match(/https:\/\/apis-data[a-z0-9-]*(?:\.[a-z0-9-]+)+/g) ?? [];
    const hosts = [...new Set(urls.map((url) => new URL(url).host))];
    if (hosts.length === 0) throw new Error("The entry page no longer lists any apis-data host.");
    writeCache(API_HOSTS_CACHE_KEY, hosts);
    return hosts;
  } catch {
    // Entry page unreachable or its shape changed: keep what last worked,
    // else the verified default pair. Per-request failover (in aelive.ts)
    // rotates across whatever list this returns.
    const stale = readCache<string[]>(API_HOSTS_CACHE_KEY, () => true);
    if (stale !== null && stale.length > 0) return stale;
    return (await loadServerDefaults()).apiHosts;
  }
};

/** Drops the api-host cache so the next resolution re-reads the entry page. */
export const resetApiHosts = (): void => clearCache(API_HOSTS_CACHE_KEY);

/**
 * Common-params path on any data host (verified 2026-10-16): answers the
 * operator's runtime config as JSON, scrambled with a printable-ASCII
 * rotation and sent with Access-Control-Allow-Origin: *, so a plain browser
 * fetch reads it. Its `common:web:client` key carries the live list of bare
 * player hosts (under `iframePlayerDomains`), which is what lets this app
 * embed the player page directly instead of the ad-wrapped match page.
 * A bare fetch with no Referer or Sec-Fetch headers gets an HTML bot stub,
 * but a normal browser fetch always carries both, so no spoofing is needed.
 */
const PARAMS_PATH = "/api/common/params";

const PLAYER_HOSTS_CACHE_KEY = "scoreline:player-hosts";
/** Same TTL and lifecycle as the player hosts; written by the same decode. */
const PLAY_SITE_CACHE_KEY = "scoreline:play-site-domains";
/**
 * Mirror origins whose `common:ad` brand object is empty. Written by the
 * same params decode as the player hosts. An empty list is a real answer
 * (every brand currently carries creatives), so callers must not treat it
 * as a cache miss.
 */
const NO_AD_MIRRORS_CACHE_KEY = "scoreline:no-ad-mirrors";

/**
 * Unscrambles the params API's rotation: every code point in 33..126 moves
 * forward by a shift within that 94-code-point window, everything else
 * (newline, CJK, emoji) passes through (verified 2026-10-16: the ciphertext
 * a sample ciphertext decodes to the family's TLD at shift 47, whose direction is
 * irrelevant because a 47-step rotation inside a 94-wide window is its own
 * inverse). The shift itself is operator-chosen, so it is treated as
 * rotating too: nothing here trusts 47 staying current.
 */
const rotatePrintable = (text: string, shift: number): string => {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0);
    out +=
      code !== undefined && code >= 33 && code <= 126
        ? String.fromCharCode(((code - 33 + shift) % 94 + 94) % 94 + 33)
        : ch;
  }
  return out;
};

/** Shifts to try, in order: the verified one, plain JSON, then everything. */
const SHIFT_CANDIDATES: readonly number[] = [
  47, // verified live 2026-10-16
  0, // in case the scramble is dropped entirely
  ...Array.from({ length: 94 }, (_, shift) => shift).filter((shift) => shift !== 47 && shift !== 0),
];

/** Key-matching for the player-host list, tolerant of naming drift. */
const isPlayerDomainsKey = (key: string): boolean => /iframe[_-]?player[_-]?domains/i.test(key);

/** Mirror fronts, a different family from the bare player hosts. */
const isMirrorDomainsKey = (key: string): boolean => /^g[_-]?player[_-]?domains$/i.test(key);

/**
 * The web banner config. `common:ad:app` and `common:ad:app-sdk` are TV and
 * app interstitials and must not match; the anchored end keeps them out.
 */
const isCommonAdKey = (key: string): boolean => /^common[:_-]ad$/i.test(key);

/**
 * Key-matching for the player's embed allowlist. The player page's own JS
 * checks its referrer's domain against exactly this list (verified live
 * 2026-10-16 by reading their bundle). The `playSiteDomainsToB` sibling is a
 * separate blocked list and must NOT match here, hence the anchored end.
 */
const isPlaySiteDomainsKey = (key: string): boolean => /^play[_-]?site[_-]?domains$/i.test(key);

/**
 * Collects player hosts, the play-site allowlist, and quiet mirror origins
 * from anywhere in the decoded params object. Player hosts and the allowlist
 * are unioned from every matching key: the operator nests those lists under
 * brand digits and as JSON strings, and which digit holds them has already
 * shifted once, so those two lists do not care about brand. Quiet mirrors
 * do: a brand is usable only when `g_player_domains[brand]` has origins AND
 * `common:ad[brand]` is an empty object. Renaming a brand is fine; filling
 * its ad object drops it. Depth is capped because the nested-JSON walk is
 * recursive.
 */
type AdEmptiness = "empty" | "filled";

type DomainLists = {
  playerHosts: string[];
  playSiteDomains: string[];
  /** Origins of mirror brands whose ad object is an empty object. */
  noAdMirrorOrigins: string[];
};

type MirrorScan = {
  hostsByBrand: Map<string, string[]>;
  adByBrand: Map<string, AdEmptiness>;
};

const parseStructured = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  const first = value.charAt(0);
  if (first !== "{" && first !== "[") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

/** An origin, or null when the value is a placeholder (`/`) or not a host. */
const mirrorOrigin = (value: string): string | null => {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "/") return null;
  try {
    const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.hostname === "") return null;
    return url.origin;
  } catch {
    return null;
  }
};

const noteMirrorDomains = (value: unknown, scan: MirrorScan): void => {
  const record = parseStructured(value);
  if (record === null || typeof record !== "object" || Array.isArray(record)) return;
  for (const [brand, hosts] of Object.entries(record)) {
    if (!Array.isArray(hosts)) continue;
    const list = scan.hostsByBrand.get(brand) ?? [];
    for (const host of hosts) {
      if (typeof host !== "string") continue;
      const origin = mirrorOrigin(host);
      if (origin !== null) list.push(origin);
    }
    if (list.length > 0) scan.hostsByBrand.set(brand, list);
  }
};

/**
 * A brand is quiet only when its ad value is an empty object. Any key at
 * all means the operator has creatives for it, even if a show-rule would
 * hide them for some visitors. `digit` is the ad-network catalog, not a
 * mirror brand.
 */
const noteAdConfig = (value: unknown, scan: MirrorScan): void => {
  const record = parseStructured(value);
  if (record === null || typeof record !== "object" || Array.isArray(record)) return;
  for (const [brand, config] of Object.entries(record)) {
    if (brand === "digit") continue;
    if (config === null || typeof config !== "object" || Array.isArray(config)) continue;
    if (Object.keys(config).length === 0) {
      if (scan.adByBrand.get(brand) !== "filled") scan.adByBrand.set(brand, "empty");
    } else {
      scan.adByBrand.set(brand, "filled");
    }
  }
};

const quietOrigins = (scan: MirrorScan): string[] => {
  const origins: string[] = [];
  for (const [brand, state] of scan.adByBrand) {
    if (state !== "empty") continue;
    const hosts = scan.hostsByBrand.get(brand);
    if (hosts !== undefined) origins.push(...hosts);
  }
  return [...new Set(origins)].sort();
};

const collectDomainLists = (node: unknown, into: DomainLists, scan: MirrorScan, depth: number): void => {
  if (depth > 4) return;
  if (typeof node === "string") {
    const parsed = parseStructured(node);
    if (parsed === node) return;
    collectDomainLists(parsed, into, scan, depth + 1);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectDomainLists(item, into, scan, depth);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (isPlayerDomainsKey(key) && Array.isArray(value)) {
      for (const host of value) if (typeof host === "string") into.playerHosts.push(host);
    } else if (isPlaySiteDomainsKey(key) && Array.isArray(value)) {
      for (const host of value) if (typeof host === "string") into.playSiteDomains.push(host);
    } else if (isMirrorDomainsKey(key)) {
      noteMirrorDomains(value, scan);
      collectDomainLists(value, into, scan, depth);
    } else if (isCommonAdKey(key)) {
      noteAdConfig(value, scan);
      collectDomainLists(value, into, scan, depth);
    } else {
      collectDomainLists(value, into, scan, depth);
    }
  }
};

/**
 * Decodes a params response into its domain lists without trusting the exact
 * cipher: each candidate shift is applied, parsed, and only counts when the
 * parse succeeds AND yields at least one player host. A wrong shift scrambles
 * the JSON's structural characters too, so a wrong-shift parse is vanishingly
 * unlikely - and requiring a host find on top of it makes a false positive
 * harmless (it would simply find nothing and the next shift would be tried).
 * Returns null when no shift decodes the response into any player host. The
 * play-site allowlist may legitimately come back empty (the key moved); the
 * caller keeps the cached value then, treating the answer as unknown.
 */
const decodeDomainLists = (text: string): DomainLists | null => {
  for (const shift of SHIFT_CANDIDATES) {
    let params: unknown;
    try {
      params = JSON.parse(rotatePrintable(text, shift));
    } catch {
      continue;
    }
    const found: DomainLists = { playerHosts: [], playSiteDomains: [], noAdMirrorOrigins: [] };
    const scan: MirrorScan = { hostsByBrand: new Map(), adByBrand: new Map() };
    collectDomainLists(params, found, scan, 0);
    if (found.playerHosts.length > 0) {
      return {
        playerHosts: [...new Set(found.playerHosts)],
        playSiteDomains: [...new Set(found.playSiteDomains)],
        noAdMirrorOrigins: quietOrigins(scan),
      };
    }
  }
  return null;
};

/** One params fetch shared by the player-host and quiet-mirror resolvers. */
let paramsFetch: Promise<DomainLists | null> | null = null;

const fetchParamsLists = (fresh: boolean): Promise<DomainLists | null> => {
  paramsFetch ??= (async () => {
    for (const apiHost of await resolveApiHosts(fresh)) {
      try {
        const response = await fetch(`https://${apiHost}${PARAMS_PATH}`, { cache: "no-store" });
        if (!response.ok) throw new Error(`Params answered ${response.status}.`);
        const lists = decodeDomainLists(await response.text());
        if (lists === null) throw new Error("Params no longer decode to any player host.");
        writeCache(PLAYER_HOSTS_CACHE_KEY, lists.playerHosts);
        writeCache(PLAY_SITE_CACHE_KEY, lists.playSiteDomains);
        writeCache(NO_AD_MIRRORS_CACHE_KEY, lists.noAdMirrorOrigins);
        return lists;
      } catch {
        // Host dead, bot-stubbed, or the response shape changed: next host.
      }
    }
    return null;
  })().finally(() => {
    paramsFetch = null;
  });
  return paramsFetch;
};

/**
 * The live bare-player hosts, from the same data hosts the feed fails over
 * across. Never throws: every path degrades to the last known list and
 * finally to the env-seeded defaults, so the player screen always has a host
 * to try while the network is still resolving (an empty list when the config
 * middleware is absent; the caller then relies on their match page).
 */
export const resolvePlayerHosts = async (fresh = false): Promise<readonly string[]> => {
  if (!fresh) {
    const cached = readCache<string[]>(PLAYER_HOSTS_CACHE_KEY, (age) => age < CACHE_TTL_MS);
    if (cached !== null && cached.length > 0) return cached;
  }
  const lists = await fetchParamsLists(fresh);
  if (lists !== null && lists.playerHosts.length > 0) return lists.playerHosts;
  const stale = readCache<string[]>(PLAYER_HOSTS_CACHE_KEY, () => true);
  if (stale !== null && stale.length > 0) return stale;
  return (await loadServerDefaults()).playerHosts;
};

/**
 * Mirror origins whose banner config is an empty object, from the same
 * params decode as the player hosts. Never throws. A fresh empty list is
 * returned as-is: the operator filled every brand, and the caller should
 * use the entry page. A failed fetch falls back to the stale list, which
 * may name a brand that has since gained creatives - the embed probe and
 * the next successful decode are what drop it.
 */
export const resolveNoAdMirrorOrigins = async (fresh = false): Promise<readonly string[]> => {
  if (!fresh) {
    const cached = readCache<string[]>(NO_AD_MIRRORS_CACHE_KEY, (age) => age < CACHE_TTL_MS);
    if (cached !== null) return cached;
  }
  const lists = await fetchParamsLists(fresh);
  if (lists !== null) return lists.noAdMirrorOrigins;
  const stale = readCache<string[]>(NO_AD_MIRRORS_CACHE_KEY, () => true);
  return stale ?? [];
};

/** Drops the player-host cache so the next resolution re-reads params. */
export const resetPlayerHosts = (): void => {
  clearCache(PLAYER_HOSTS_CACHE_KEY);
  clearCache(NO_AD_MIRRORS_CACHE_KEY);
};

/**
 * Whether the player page's own JS would accept an embed framed by this
 * hostname: their check compares the referrer's domain against the params
 * `playSiteDomains` list (their mirror fronts; `localhost` is in it, so dev
 * passes), exact or one level under an entry (their site is served on
 * subdomains like www.*). An allowlist that is unknown (null elsewhere) is
 * treated as accepting - absence of evidence is not refusal - because the
 * probe cannot see this gate anyway and the watchdog remains as backstop.
 */
export const isEmbedOriginAllowlisted = (domains: readonly string[], hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return domains.some(
    (domain) => domain !== "" && (host === domain.toLowerCase() || host.endsWith(`.${domain.toLowerCase()}`)),
  );
};
