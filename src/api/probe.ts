/**
 * Client for the player prober (see the plugin in vite.config.ts).
 *
 * Why a prober exists at all: a cross-origin iframe fires its load event for
 * a 401 text page exactly as happily as for the real player, so the watch
 * screen cannot tell a refused embed from a healthy one - a tightened gate
 * or a dead player host would look like a working player right up until the
 * user stares at a blank frame. The browser also cannot ask itself: page
 * JavaScript is not allowed to set Sec-Fetch-Dest (a forbidden header), so
 * no client-side fetch can reproduce the iframe navigation the gate checks.
 * So the exact embed URL is requested outside the browser, with the app's
 * own Referer and real iframe Sec-Fetch metadata, and the answer is exposed
 * same-origin at /api/probe-player. In dev that endpoint is the Vite
 * middleware; in production it has to be a real endpoint (server route or
 * function) returning the same shape - until then this degrades to "unknown"
 * and the embed trusts the load watchdog alone.
 */

export type PlayerProbe =
  | { kind: "reachable"; status: number; finalUrl: string | null; frameBlocked: boolean }
  | { kind: "refused"; status: number; frameBlocked: boolean }
  | { kind: "unreachable"; status: number; frameBlocked: boolean }
  | { kind: "unknown" };

/**
 * Probes one player embed URL and classifies the answer. Only definitive
 * signals are acted on: a 2xx is reachable, a 401/403 means the gate
 * refused, anything else the host answered with means it is not serving the
 * page. A missing endpoint (404 - e.g. a static production build) or a
 * failed probe is "unknown", which callers must treat as "no evidence" and
 * fall back to their normal behaviour, never as a failure.
 *
 * `options.referrerless` (the referer-gate hole, 2026-12-12): the watch
 * screen mounts the bare player with referrerPolicy="same-origin", so the
 * browser's iframe navigation carries NO Referer - and the source's edge
 * answers the referer-less navigation differently from the referer-carrying
 * one (the current player hosts 401/403 it; the previous generation serves
 * it). A probe that sends a Referer would approve hosts the browser then
 * cannot load, so player-mode probes must mirror the frame exactly and omit
 * it. An older middleware that ignores the extra parameter degrades to the
 * referer-carrying verdict - same "no evidence" philosophy as everywhere.
 *
 * `frameBlocked` (the framing-lock era, 2026-12-12): the source started
 * answering with `X-Frame-Options: SAMEORIGIN` + `frame-ancestors 'self'`,
 * so a "reachable" verdict can still be a frame the browser will refuse to
 * render. It is carried on EVERY answered verdict, not just 2xx: the lock
 * rides every response of that family - including the 403 stubs their edge
 * serves to datacenter IPs (measured 5/5 from the production probe, while
 * the real iframe in a browser gets the 200 with the same lock) - so the
 * framing headers are definitive evidence about the iframe no matter what
 * the status says. An older middleware that does not report the field is
 * treated as frameable - absence of evidence, as everywhere else here.
 */
export const probePlayerUrl = async (
  url: string,
  options?: { referrerless?: boolean },
): Promise<PlayerProbe> => {
  try {
    const referrerless = options?.referrerless === true ? "&referrerless=1" : "";
    const response = await fetch(`/api/probe-player?url=${encodeURIComponent(url)}${referrerless}`);
    if (response.status === 404) {
      // The endpoint is not deployed: no evidence either way.
      return { kind: "unknown" };
    }
    if (!response.ok) {
      // 502: the prober tried and the transport failed, so the host is as
      // unreachable from this machine as the iframe would find it.
      return response.status === 502 ? { kind: "unreachable", status: 502, frameBlocked: false } : { kind: "unknown" };
    }
    const body = (await response.json().catch(() => null)) as Partial<{
      status: number;
      url: string;
      frameBlocked: boolean;
    }> | null;
    if (body === null || typeof body.status !== "number") {
      return { kind: "unknown" };
    }
    const frameBlocked = body.frameBlocked === true;
    if (body.status >= 200 && body.status < 300) {
      return {
        kind: "reachable",
        status: body.status,
        finalUrl: typeof body.url === "string" ? body.url : null,
        frameBlocked,
      };
    }
    if (body.status === 401 || body.status === 403) return { kind: "refused", status: body.status, frameBlocked };
    return { kind: "unreachable", status: body.status, frameBlocked };
  } catch {
    return { kind: "unknown" };
  }
};
