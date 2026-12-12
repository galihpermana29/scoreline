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
 * Checks the exact match-page URL the page embed would mount. The framing
 * lock is definitive evidence no matter what status the probe saw: the lock
 * headers ride every response of the locked family - the 200 the real
 * iframe receives, and the 403 stubs their edge serves to datacenter IPs
 * (the production probe's egress) - so a reported `frameBlocked` answers
 * the only question that matters, "may this browser frame it?", before
 * anything mounts. "embed" means mount (following any redirect the probe
 * saw, exactly as the navigation would). Everything else - no prober
 * deployed, a transport failure, a refused answer with no framing verdict -
 * is "unknown": mount as always and let the load watchdog judge the frame;
 * the edge's mood toward a server-side fetch is not evidence about the
 * iframe.
 */
export const checkPageEmbed = async (url: string): Promise<PageEmbedCheck> => {
  const probe = await probePlayerUrl(url);
  if (probe.kind === "unknown") return { kind: "unknown" };
  if (probe.frameBlocked) return { kind: "frame-blocked" };
  if (probe.kind === "reachable") return { kind: "embed", url: probe.finalUrl ?? url };
  return { kind: "unknown" };
};
