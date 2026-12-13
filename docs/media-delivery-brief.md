# Media delivery brief - the problem, stated once

A self-contained, high-level statement of an engineering problem.
No project context required.

---

## The system

A web page embeds an HLS media player in an iframe, served through a same-origin page proxy.
The media source (an independent network) applies multiple access controls, which the delivery chain has progressively solved:

1. **Framing locks** (response headers preventing the player page from being framed) - solved by serving the player page from our own proxy rather than framing the source's page directly.
2. **A client-side embed-permission check** (the player's own JS validates its parent's origin) - solved by an injected script that satisfies the check from the inside.
3. **An origin gate on the media CDN** (the video playlist and segments are only served to requests carrying a specific `Origin` header, which a browser cannot write) - solved by a proxy route that fetches upstream with the required header.

The remaining gate, and the open problem:

4. **An egress gate on the media CDN** - the CDN refuses requests that originate from cloud/datacenter IP ranges, regardless of headers.
Everything upstream of this gate works - the player boots, the playlist resolves, the media URLs are correct - but the proxy's own fetch of the media is refused, so the video never starts.

## The problem, stated once

> Deliver HLS media to an embedded player where the media server (a) requires a specific `Origin` header the browser cannot send, and (b) refuses requests originating from cloud/datacenter IP ranges, accepting residential egress.
> A proxy can satisfy (a) but every deployable proxy platform fails (b).
> Find a delivery path that satisfies both constraints simultaneously, for arbitrary visitors, without copying or re-hosting the media.

## What has been measured

- Residential (home ISP) egress: **accepted**, with the minimal header set (a browser-like user agent plus the required Origin and Referer) - proven end to end with live video, twice, on two different live matches.
- Cloudflare Workers egress: **refused** at the token/relay layer, on the same token a residential fetch had already used - the platform's network fingerprint is detected and rejected.
- Vercel egress: **refused at the media/segment layer** - measured 2026-12-13 with a fresh, never-consumed token: the playlist serves fine from Vercel, but a segment the residential side had never touched answers `471 "Forbidden (Wan)"`. Two further stacked gates were measured the same night: the segment host answers `403` to every Origin except the player host's own (foreign or absent Origin both refused), and segment URLs are **session-bound to the egress IP that fetched the playlist** - a playlist fetched from Vercel mints segments that answer `440 "Forbidden (SN)"` from everywhere, including Vercel itself (its egress IP rotates per request).
- Mobile/cellular (CGNAT) egress, dialed directly through a 4G hotspot: **refused** - `442` at the segment layer on a fresh token, while the same device's home Wi-Fi passes. The "mobile IP space is nearly always accepted" assumption is false for this CDN.
- Rented residential-proxy pools, both classes, **refused** (2026-12-13, clean live-window test): a paid Indonesian pool exit (which turned out to be mobile CGNAT space on a national carrier) answers `471 "Forbidden (Wan)"`, and a paid United States exit that is a **genuine fixed-line ISP IP** (a consumer ISP, not CGNAT, not datacenter) answers the same `471`. Both refused with exactly the code the datacenter platforms get, on a provably live window, with each egress using its own consistent session.
- The pattern across every measured row: the segment host accepts exactly **clean, unshared consumer IPs** (the project's own home connection) and refuses every shared or hosted range - datacenter, carrier CGNAT, and paid pools of both residential flavors. The filter behaves like an IP-reputation allowlist, not a "residential vs datacenter" class check.
- The consequence for architecture: the same single residential-class egress must fetch the playlist and every segment, with the player-host Origin spoofed. Any split of that chain across egress classes is measured dead, and the one accepted egress class cannot be bought - it must be owned (the home connection) or borrowed per-client (extension/WebView).

## Candidate paths

1. **An egress path the CDN accepts.** Every rentable variant is now measured dead (Vercel, Cloudflare, hotspot CGNAT, paid CGNAT pools, paid fixed-line pools - see above).
   The one proven egress is **the project's own home connection**: a small always-on hop on that line (a spare computer, SBC, or the like) that dials out to the public app through a reverse tunnel (WireGuard/FRP/ngrok-style), so NAT and dynamic IPs never matter. This is the only remaining path that serves arbitrary visitors. Its limit is the home line's upload bandwidth, which caps concurrent viewers - a WebRTC single-ingest fan-out (below) is the scale follow-on, not a separate path.
2. **Native playback from the visitor's own network.** If the required `Origin` header could be satisfied some way other than a proxy fetch - the visitor's own browser is, by definition, the egress the CDN accepts.
   Measured 2026-12-13: the segment host answers `403` to a foreign or absent Origin, so no page-level or native-HLS trick can pass. The only mechanisms that can write the header at the visitor are a browser extension (declarativeNetRequest) or a controlled WebView - both per-client installs, acceptable for a known audience, not arbitrary visitors. Note the egress gate applies to the visitor too: a client on a shared/dirty IP (mobile tethering, for example) would be refused even with the header satisfied.
3. **A relaying layer between the CDN and the proxy** - a second hop whose egress differs from the first.
   Measured dead in its cheapest form (the split-by-egress-class idea: the session binding answers `440 "Forbidden (SN)"` to any segment fetched by an egress other than the one that fetched the playlist, and the egress gate answers `471` to datacenter segment fetches regardless). A relay whose single residential ingest owns the whole chain and then fans out to viewers over WebRTC remains a compositional variant of (1) - constant ingest cost instead of per-viewer.

## What "solved" looks like

A visitor presses play on a live stream and the video starts, in-page, with no manual steps, from any ordinary home connection.
The verification ceiling: automated rigs can prove every stage except the final user-gesture start of playback - the last confirmation is always a real person clicking play.

## Standing constraints

- Hostnames and configuration are never hardcoded; they are discovered at runtime (the network rotates them without notice).
- The media is never copied, cached long-term, or re-hosted - the chain is a live pass-through.
- The system must degrade honestly: if in-page delivery is impossible, the visitor gets an explanation and a direct link, never a silently blank player.
