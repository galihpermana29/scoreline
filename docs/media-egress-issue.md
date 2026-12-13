# Technical issue: HLS delivery through a proxy with conflicting Origin and egress constraints

A standalone technical problem statement.
No project context required - read this as a pure engineering challenge.

---

## The problem

An HLS live stream is served by a media CDN with two independent access controls:

1. **An Origin header check**: every request to the media endpoints must carry `Origin: https://<origin-host>` (the host that "owns" the stream). Browsers cannot set this header on cross-origin requests - it is written by the browser itself based on the request's origin, and no page JS can override it. A server-side proxy CAN set it.

2. **An egress IP filter**: the CDN refuses requests originating from cloud/datacenter IP ranges (AWS, GCP, Cloudflare Workers, etc.), returning its own rejection codes (`471`/`442`). Requests from residential IPs are accepted.

The goal: deliver this HLS stream to arbitrary visitors in a web page, for a smooth in-page viewing experience.

## The conflict

- To satisfy constraint 1 (Origin), the media requests must go through a **server-side proxy** (the only place the required `Origin` header can be written).
- To satisfy constraint 2 (egress), the fetch must originate from a **residential-class IP**.
- Deployable proxy platforms (serverless functions, CDN workers, etc.) all run on **datacenter IP ranges**.

These constraints conflict: the proxy that can satisfy the header requirement automatically fails the IP requirement.

## Measured behavior

Controlled A/B test - same URL, same headers (browser-like UA + the required `Origin`/`Referer`), different egress:

| Egress | Token/relay layer | Media layer |
|---|---|---|
| Residential (home ISP) | `302` (accepted, redirect chain completes) | `200` - segments stream, video plays |
| Cloudflare Worker | `442`/`471` (rejected - CDN's "foreign network" codes) | unreachable |
| Vercel Edge function | `302` (accepted) | `403` on the test token - media-layer verdict unknown, needs a fresh-token test |

Additional facts:

- The CDN runs behind its own edge (Cloudflare-fronted) - the egress filter is at the origin, not the CDN's edge.
- Cloudflare Worker subrequests carry `Cdn-Loop`/`Cf-Worker` headers that the runtime does not allow user code to remove - a Worker cannot disguise its egress.
- The identical proxy code, run on a residential connection, delivers the full chain (token -> redirect -> playlist -> segments -> video). The ONLY variable is the egress IP class.
- Token URLs in the chain appear to tolerate one reuse from residential egress; the tolerance from datacenter egress was never observed (all refused).

## Requirements for any solution

1. The media fetch carries the required `Origin` header.
2. The fetching hop egresses from an IP class the CDN accepts.
3. Works for arbitrary visitors at scale (no per-visitor manual setup).
4. The chain is a live pass-through (no copying, caching, or re-hosting of the media).
5. Degrades gracefully on failure (no infinite spinner).

## The delivery chain (for context)

```
1. Player page loads in an iframe (served by our proxy)
2. Player JS fetches a stream-detail API (CORS-open, no constraints)
3. Player JS resolves a token URL on the media relay
4. Token URL 302-redirects to the playlist host
5. Playlist host serves an M3U8 (sometimes with relative segment paths)
6. Player fetches segments (multi-megabyte, disguised as .json)

Steps 3-6 are the gated ones - all require the Origin header and acceptable egress.
```

## Candidate approaches identified so far

1. **A serverless platform whose egress the CDN accepts.** Vercel's token layer is already proven; the media layer needs one test with a fresh token. If it passes, this is the cheapest path. Bandwidth becomes the constraint (HLS at ~4.5 Mbps ≈ 2 GB per viewer-hour).

2. **A residential-egress hop.** Any always-on host on a residential connection running the same proxy code. Proven to work. The cost is infrastructure that must be owned and kept online.

3. **A two-hop relay.** Keep the existing proxy; add a second upstream hop whose egress is residential-class. Compositional - the residential hop fronts the existing architecture.

4. **Something that satisfies the Origin check from the visitor's own browser.** The visitor's egress is, by definition, residential-class. The blocker is the Origin header. Open design question: is there any mechanism (browser API, service worker, media element behavior, extension, etc.) that could make the visitor's own requests carry the required header or otherwise satisfy the CDN's checks?

**Looking for approaches outside this list.**

## Acceptance criteria

- A visitor on a residential connection sees the video start in-page.
- Server logs show the full chain (`token -> 302 -> playlist -> segments`) completing with 2xx/3xx from the deployed egress.
- The solution does not depend on hardcoded hostnames (they rotate).

## Non-goals

- Caching, storing, or re-encoding the media.
- Modifying the provider's infrastructure.
- Per-visitor network configuration.
