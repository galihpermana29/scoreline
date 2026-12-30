import { isEmptyFeedAnswer, parseFeed, type RawFeed } from "../shared/feed";
import {
  bodySignatureSpec,
  parseBodySignature,
  signedPath,
  type BodySignatureSpec,
} from "../shared/body-signature";

/**
 * Server-side access to the source network: host discovery and the feed
 * fetch. Not a Convex function module - plain helpers the cron actions share.
 * The path and parameters are the client's (FEED_PATH, language=8, stream=false);
 * the data host's signing token is minted the same way the web client does.
 */

export const FEED_PATH = "/api/match/live";
const LANGUAGE = 8;
const REQUEST_TIMEOUT_MS = 12_000;

/** Cloudflare rate-limits bursts, so requests to the feed are spaced at least this far apart. */
export const REQUEST_SPACING_MS = 1700;

/** The operator's hosts answer best to browser-like clients, so the cron identifies as a desktop browser. */
const BROWSER_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36",
  accept: "*/*",
} as const;

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const envList = (name: string): string[] =>
  (process.env[name] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");

const bareHost = (entry: string): string => entry.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
const originOf = (entry: string): string => (/^https?:\/\//.test(entry) ? entry.replace(/\/$/, "") : `https://${entry}`);

/** SCORELINE_API_HOSTS from the Convex env: the last-resort fallback when discovery has nothing. */
export const fallbackHosts = (): string[] => envList("SCORELINE_API_HOSTS").map(bareHost);

/**
 * Discovers the feed hosts the way `resolveApiHosts` does in the browser:
 * read an entry page from SCORELINE_ENTRY_HOSTS and extract the `apis-data`
 * hosts from its inline config block (slashes arrive escaped as /).
 * Returns null when no entry host yields any, so the caller keeps what it had.
 */
export const discoverHosts = async (): Promise<string[] | null> => {
  for (const entry of envList("SCORELINE_ENTRY_HOSTS")) {
    try {
      const response = await fetch(`${originOf(entry)}/id`, {
        headers: BROWSER_HEADERS,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) continue;
      const pageText = (await response.text()).replace(/\\u002[fF]/g, "/");
      const urls = pageText.match(/https:\/\/apis-data[a-z0-9-]*(?:\.[a-z0-9-]+)+/g) ?? [];
      const hosts = [...new Set(urls.map((url) => new URL(url).host))];
      if (hosts.length > 0) return hosts;
    } catch {
      // This entry host is down or rotated: try the next one.
    }
  }
  return null;
};

/** Signature tokens stay fresh for this long before a new one is minted. */
const BODY_SIGNATURE_TTL_MS = 10 * 60 * 1000;
const bodySignatures = new Map<string, { token: string; at: number }>();

const signatureKey = (spec: BodySignatureSpec): string => `${spec.path}?${spec.query}`;

/** Mints one signing token, trying the hosts in order; a 423 later re-mints. */
const getBodySignature = async (
  hosts: readonly string[],
  spec: BodySignatureSpec,
  fresh = false,
): Promise<string> => {
  const key = signatureKey(spec);
  if (!fresh) {
    const cached = bodySignatures.get(key);
    if (cached !== undefined && Date.now() - cached.at < BODY_SIGNATURE_TTL_MS) return cached.token;
  } else {
    bodySignatures.delete(key);
  }
  let lastError = "No data host configured.";
  for (const host of hosts) {
    try {
      const response = await fetch(`https://${host}${spec.path}?${spec.query}`, {
        headers: BROWSER_HEADERS,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`answered ${response.status}`);
      const token = parseBodySignature(new Uint8Array(await response.arrayBuffer()), spec.code);
      if (token === null) throw new Error(`carried no code ${spec.code}`);
      bodySignatures.set(key, { token, at: Date.now() });
      return token;
    } catch (error) {
      lastError = `${host}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  throw new Error(lastError);
};

export type FeedResult =
  | { kind: "data"; feed: RawFeed; host: string }
  | { kind: "empty"; host: string }
  | { kind: "failed"; error: string };

/**
 * Fetches one sport's feed, failing over across the host list.
 * - 200 with a protobuf content type is data.
 * - 499 with an empty PBMatchLiveResp is "no data for this sport right now": not a failure.
 * - anything else (connection error, non-protobuf answer, other status) fails over to the next host.
 * A 423 (token rotated or expired) re-mints once and retries the same host.
 */
export const fetchFeed = async (hosts: readonly string[], sportType: number): Promise<FeedResult> => {
  const query = `sportType=${sportType}&language=${LANGUAGE}&stream=false`;
  const spec = bodySignatureSpec(FEED_PATH, query);
  let signature: string | null = null;
  if (spec !== null) {
    try {
      signature = await getBodySignature(hosts, spec);
    } catch (error) {
      return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
    }
  }
  let lastError = "No feed host configured.";
  for (const host of hosts) {
    try {
      const request = async (token: string | null) => {
        const path = token === null ? FEED_PATH : signedPath(token, FEED_PATH);
        return fetch(`https://${host}${path}?${query}`, {
          headers: BROWSER_HEADERS,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      };
      let response = await request(signature);
      if (response.status === 423 && spec !== null) {
        await response.body?.cancel().catch(() => undefined);
        signature = await getBodySignature(hosts, spec, true);
        response = await request(signature);
      }
      const type = response.headers.get("content-type") ?? "";
      if (response.status === 200 && type.includes("protobuf")) {
        return { kind: "data", feed: parseFeed(new Uint8Array(await response.arrayBuffer())), host };
      }
      if (response.status === 499 && isEmptyFeedAnswer(response.status, await response.text())) {
        return { kind: "empty", host };
      }
      lastError = `${host} answered ${response.status} ${type || "with an unknown type"}.`;
    } catch (error) {
      lastError = `${host}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return { kind: "failed", error: lastError };
};

/** A GET against the league endpoints, which answer plain protobuf to a browser-UA fetch. */
export const fetchLeagueBytes = async (hosts: readonly string[], path: string): Promise<Uint8Array | null> => {
  for (const host of hosts) {
    try {
      const response = await fetch(`https://${host}${path}`, {
        headers: BROWSER_HEADERS,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 200 && (response.headers.get("content-type") ?? "").includes("protobuf")) {
        return new Uint8Array(await response.arrayBuffer());
      }
    } catch {
      // Next host.
    }
  }
  return null;
};
