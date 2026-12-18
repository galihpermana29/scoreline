import { probePlayerUrl } from "./probe";

/**
 * Direct bare-player embedding (reverse-engineered 2026-10-16).
 *
 * Their mirror pages do not stream anything themselves: each one embeds a
 * dedicated player page at
 * `https://{playerHost}/{lang}/player.html?mdata={base64}&ilang={lang}`,
 * discovered live from the params API (see resolvePlayerHosts in
 * source-sites.ts). That player page is the whole stream - an xgplayer shell
 * that fetches the stream list itself - without the match page's banner ads,
 * so embedding it directly is the clean path to a full-size player.
 *
 * Both facts below were verified live against a football (4439092_1) and a
 * basketball (2244615_2) match:
 *
 * - `mdata` is just the base64 of `{matchId}_{sportType}`, so it is
 *   constructible straight from the feed's own match data.
 * - The player page's gate reads the referrer's root domain against params
 *   playSiteDomains, preferring window.location.ancestorOrigins over
 *   document.referrer (behaviorally proven 2026-12-12: referrer policies,
 *   a document.referrer redefine and a document.location shadow all change
 *   nothing - the getter reads the unforgeable window.location). No client
 *   attribute passes it from a foreign origin; the watch screen therefore
 *   mounts the same-origin proxy URL (playerProxyUrl below, served by
 *   /api/live-player), whose injected gate spoof wraps window.URL - the one
 *   ordinary-global choke point the verdict passes through - so the
 *   claimed referrer resolves to an allowlisted mirror and their player
 *   boots (rung 3, verified live from a non-allowlisted origin).
 *
 * One failure stays invisible from the outside (verified live): a malformed
 * `mdata` still answers 200, because the player shell parses it client-side.
 * So no external probe can tell a good mdata from a broken one; if the
 * operator ever changes the mdata shape, the page will mount and their own
 * player script will fail to boot. The prober below catches gate and host
 * failures, and the watch screen's page-embed fallback is the honest answer
 * for a mdata change, since their own match page constructs its embed with
 * their current code.
 */

export type PlayerSource = {
  /** Bare player host, from resolvePlayerHosts. */
  host: string;
  /** Language segment shared with the mirror routing, e.g. "id". */
  lang: string;
  /** Numeric feed match id, e.g. 2244615. */
  matchId: number;
  /** Numeric feed sport id, e.g. 2 for basketball. */
  sportType: number;
};

/** Absolute URL of the bare player page for one match. */
export const playerUrl = ({ host, lang, matchId, sportType }: PlayerSource): string => {
  const mdata = btoa(`${matchId}_${sportType}`);
  return `https://${host}/${lang}/player.html?mdata=${mdata}&ilang=${lang}`;
};

/**
 * The MEDIA WORKER URL the watch screen actually MOUNTS for player mode
 * (rung 3, proven live end to end 2026-12-12 night): the worker at
 * cloudflare/media-worker serves the picked player host's page with the gate
 * spoof injected before any of their code runs, plus the /mp media rescue.
 * The worker's OWN origin is the isolation boundary - their ad code runs
 * there, off the app origin - so no sandbox is used (the opaque sandbox
 * stalls their player on its processing screen even while segments stream;
 * measured both ways). The path must mirror the player page's own route
 * shape - the page's NUXT router only mounts the player component at
 * /{lang}/player.html, and a path-mangled copy boots the layout but never
 * mounts the player.
 */
export const playerProxyUrl = (
  workerOrigin: string,
  { host, lang, matchId, sportType }: PlayerSource,
  spoof: string,
  recordingSession: string | null = null,
): string => {
  const mdata = btoa(`${matchId}_${sportType}`);
  const params = new URLSearchParams({ host, mdata, ilang: lang, spoof });
  // The clip recorder's session for this mount (self-hosted only): the
  // server tags and keeps every segment it relays for it (src/api/clips.ts).
  if (recordingSession !== null) params.set("rec", recordingSession);
  return `${workerOrigin.replace(/\/+$/, "")}/${lang}/player.html?${params.toString()}`;
};

/**
 * The origin the gate spoof claims to be. The verdict compares the claimed
 * referrer's root domain against params playSiteDomains, so any of the
 * operator's own domains passes: prefer a real mirror origin from the
 * quiet-mirror resolution when one exists, else claim the first operator
 * domain in the decoded allowlist (localhost and LAN entries only pass in
 * dev, and the xxx- rows are their blocklist, not theirs-to-claim). Null
 * when nothing is decoded: player mode then stays unavailable.
 */
export const gateSpoofOrigin = (
  mirrorOrigins: readonly string[],
  playSiteDomains: readonly string[] | null,
): string | null => {
  if (mirrorOrigins.length > 0) return mirrorOrigins[0] ?? null;
  const domain = playSiteDomains?.find(
    (entry) => entry.includes(".") && !entry.startsWith("localhost") && !entry.startsWith("xxx-") && !/^\d/.test(entry),
  );
  return domain === undefined ? null : `https://${domain}/`;
};

/** What pickPlayerUrl decided for one match. */
export type PlayerPick =
  | { kind: "embed"; url: string; host: string }
  | { kind: "refused"; hosts: readonly string[] }
  | { kind: "unreachable"; hosts: readonly string[] };

/**
 * Picks the first listed player host that provably serves this match's
 * player page, by probing each candidate URL exactly as the iframe will
 * request it (server-side; see src/api/probe.ts) before anything mounts.
 *
 * - The first "reachable" host wins, so a dead listed host never costs a
 *   watchdog round-trip - the frame mounts only on verified ground.
 * - "unknown" (no prober deployed) embeds the first candidate as before:
 *   absence of evidence is not failure, and the load watchdog still judges
 *   the mounted frame.
 * - A "reachable" host whose response forbids framing (the framing-lock era,
 *   2026-12-12: `X-Frame-Options: SAMEORIGIN` + `frame-ancestors 'self'`)
 *   is counted with the refusals: the browser would mount a blank frame that
 *   claims to be healthy, so no host serving that policy is ever mounted.
 * - Every host refused (401/403, or framing-locked): the gate turned against
 *   this embed, and no host will serve it - reported so the caller falls
 *   back to their full match page instead of mounting a blank frame that
 *   claims to be healthy.
 * - No host answered at all: reported the same way; their match page is the
 *   remaining path to the stream.
 *
 * The probe mirrors what the mount actually fetches: the watch screen mounts
 * the same-origin proxy URL, whose server-side fetch carries a Referer to the
 * player host exactly like this probe - so a host that answers the probe
 * answers the proxy too (the edge's referer-less 401/403 moods never apply,
 * the proxy is the one carrying the Referer; and the client-side referer gate
 * is handled by the spoof the proxy injects, not by the navigation). The
 * referer-less probe variant (`referrerless: true`) stays available for a
 * future frame that is genuinely referer-less.
 */
export const pickPlayerUrl = async (
  hosts: readonly string[],
  source: Omit<PlayerSource, "host">,
): Promise<PlayerPick> => {
  const candidates = hosts; // usePlayerHosts unions the resolved list with the env-seeded previous generation.
  let refused = false;
  for (const host of candidates) {
    const url = playerUrl({ ...source, host });
    const probe = await probePlayerUrl(url);
    if (probe.kind === "unknown") return { kind: "embed", url, host };
    if (probe.kind === "reachable") {
      if (probe.frameBlocked) {
        refused = true; // served, but the browser may not frame it
        continue;
      }
      return { kind: "embed", url, host };
    }
    if (probe.kind === "refused") refused = true;
    // Unreachable: this host is not serving the page; try the next listed.
  }
  return refused
    ? { kind: "refused", hosts: candidates }
    : { kind: "unreachable", hosts: candidates };
};
