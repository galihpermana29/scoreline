import { probePlayerUrl } from "./probe";

/**
 * Pre-mount check for the entry page embed (rung 2 of the escalation
 * ladder, shipped 2026-12-12).
 *
 * The source locked framing to itself across its whole family - entry
 * pages and every mirror front answer 200 with `X-Frame-Options:
 * SAMEORIGIN` plus `CSP frame-ancestors 'self'` - so the page embed
 * mounts a frame the browser refuses to render: blank white, load event
 * fired, indistinguishable from a healthy embed anywhere client-side.
 * The probe fetch sees the same framing headers the iframe navigation
 * will, so the watch screen knows a refusal before mounting and offers
 * the source page in a new tab instead (top-level navigation ignores
 * every framing rule).
 */

export type PageEmbedCheck =
  | { kind: "embed"; url: string }
  | { kind: "frame-blocked" }
  | { kind: "unknown" };

/**
 * Checks the exact match-page URL the page embed would mount. Only a
 * definitive framing lock changes behaviour: "frame-blocked" means do not
 * mount, "embed" means mount (following any redirect the probe saw, exactly
 * as the navigation would), and anything else - no prober deployed, a
 * transport failure, a 401/403 that is the edge's mood toward a server-side
 * fetch rather than evidence about the iframe - is "unknown": mount as
 * always and let the load watchdog judge the frame.
 */
export const checkPageEmbed = async (url: string): Promise<PageEmbedCheck> => {
  const probe = await probePlayerUrl(url);
  if (probe.kind === "unknown") return { kind: "unknown" };
  if (probe.kind === "reachable") {
    return probe.frameBlocked ? { kind: "frame-blocked" } : { kind: "embed", url: probe.finalUrl ?? url };
  }
  return { kind: "unknown" };
};
