# In-site playback: the solution space

Written 2026-12-12, after the framing lock killed the page embed and two candidate restorations shipped, one of them wrong.
This doc is the check-and-balance catalog for every approach that exists or was considered, so the next improvement is a choice, not a re-investigation.
Read it against the escalation ladder and the dated facts in `AGENTS.md` - this is the catalog, not the history.

## The constraint stack

Any in-site playback path has to clear four independent gates.
Check each one before trusting any "it works" observation.

1. **The framing gate (response headers).**
The page family (entry hosts and every mirror front) ships `X-Frame-Options: SAMEORIGIN` + `CSP frame-ancestors 'self'` (verified 2026-12-12 across both live generations and all nine `g_player_domains` fronts).
The bare `player.html` hosts ship no framing headers at all - still frameable by anyone.
2. **The client referer gate (their player JS).**
The referrer's root domain must be inside params `playSiteDomains` (localhost and ~100 operator domains are; `scoreline.sbs` is not).
When `document.referrer` is EMPTY, their getter falls back to the parent's origin (behaviorally proven 2026-12-12; reads as Chromium's `ancestorOrigins`) - so stripping the Referer buys nothing in Chrome-family browsers.
The 401/403 stub family (`fcode` 100/101, `icode` 201) is their refusal UI.
3. **The edge moods (per host generation).**
Current player hosts 401/403 referer-less navigations; the previous generation (still serving, `.env` only) answers them 200.
Referer-carrying fetches answer 200 from every IP tested, including Vercel egress.
The match page 403s datacenter IPs while browsers get 200 - probes must classify with framing headers, not status alone.
4. **Our own security constraint.**
Their ad/player JS is untrusted.
It must never run with the app's origin (auth tokens live in localStorage) - anything that relocates their code onto our origin needs a dedicated subdomain.

## The catalog

### S1 - Page embed (rung 1): their match page in a frame
- **Status:** DEAD since 2026-12-12 - the framing lock covers the whole page family.
- **Self-healing:** fully - the pre-mount probe reads the framing headers, so the day the operator loosens them the page embed returns on its own.
- **Cost:** zero (already built).
- **Kills it further:** nothing we control.

### S2 - Direct bare player, default referrer
- **Status:** works only from allowlisted origins - dev (`localhost`) yes, production no.
- **Current use:** the toggle, gated on `playSiteDomains`, dev-only by design.
- **Cost:** zero (already built).

### S3 - Direct bare player, referer-less (referrerpolicy trick)
- **Status:** REFUTED, shipped and reverted the same day (PR #17 -> #18).
- **Why it failed:** every verification ran from localhost, which the allowlist admits regardless of referrer; from a non-allowlisted origin with both `no-referrer` and `same-origin` policies, the 201 stub fired with the parent origin in the report - their getter falls back to `ancestorOrigins` when the referrer is empty.
- **Do not retry** without first re-verifying that their getter changed (the clean test is the LAN-IP harness pattern in `.scratch/rung3-player/`).

### S4 - Proxy on a subdomain, referer-less frame, no spoofing
- **Status:** dead by the same refutation as S3 - the client gate fires on the parent origin via the fallback even when the frame is referer-less.
- Listed only so it is not re-derived: the "lite" proxy without referrer spoofing solves nothing the attribute did not.

### S5 - Same-origin proxy with the window.URL gate wrap - **BUILT 2026-12-12 night**
- **Mechanism (the layers, in the order they were refuted, all proven from a non-allowlisted origin):**
referrer-policy tricks on the iframe (no-referrer / same-origin) - dead, their getter prefers `window.location.ancestorOrigins` over `document.referrer`;
`document.referrer` redefine alone - dead, same reason;
`document.location` shadow with a faked `ancestorOrigins` - dead, they read `window.location`, which is unforgeable;
**`window.URL` wrap - WORKS**: the verdict resolves the referrer string through `new URL(referrer).host`, ordinary global JS, so the injected script rewrites the parent origin into a claimed allowlisted mirror.
- **Hard requirements discovered on the way:** the proxy must serve the page path-mirrored at `/{lang}/player.html` (the page's NUXT router never mounts its player component at any other path), and the injection runs before any of their code.
- **Isolation:** the response carries `CSP sandbox allow-scripts allow-popups` - their ad code runs in an opaque origin, off the app's storage, with in-memory storage/cookie shims so their player loses nothing (the sandboxed variant booted identically in the harness).
- **Status:** shipped and verified in-app (the "Live player" flag, their player component's own UI in the frame). Works against the current player-host generation - the proxy carries the Referer itself, so no dependence on any dying host.
- **Maintenance:** every change to their gate's input path starts a new round; re-derive from the current statics, and read the stub's `ref`/`cur` report for what the gate saw.

### S6 - Own player over their stream API
- **Mechanism:** no embed at all - decode the `stream/detail` response (encrypted blob decrypted client-side into `mil`, per the 2026-10-17 facts), reimplement the `rb-session` chain, play the stream in our own `<video>` + hls.js.
- **Clears:** every framing and referer gate by construction (there is no frame of theirs); the CORS-open data hosts already serve our fetches.
- **Status:** not built. The deepest option: the most initial reverse-engineering, the most to re-chase whenever their crypto or session chain changes.
- **Precedent:** the tim chain was decoded the same way (2026-11-25) - tractable, but tim's changes are also chased monthly.
- **When to prefer over S5:** when the proxy rounds get tiring - S6 is one bigger arms race instead of many small ones, and the viewer gets a native player with no ads at all.

### S7 - Allowlist membership
- **Mechanism:** get a domain we control onto `playSiteDomains`, then S2 works in production as-is.
- **Status:** not pursued - it depends on the operator listing us (they have no channel to ask through), or on a listed domain lapsing (registering a lapsed operator domain is legally murky and rotates without notice).
- **Cost:** zero code. Listed for completeness; not recommended.

### S8 - Second source (tim-streams)
- **Status:** shipped long ago - additive channels beside the source's own servers, different curation, no badminton.
- Not a replacement for the source; unchanged by the framing lock.

### S9 - Open-on-source (rung 2)
- **Status:** shipped - the "Source locked" notice with the Open-on-source button, plus the long-standing Source link.
- Works as long as their site works in a normal browser; the honest terminal fallback; not in-site.

## Decision table (as of 2026-12-12)

| Path | In-site | Works today | Maintenance | Trigger to build |
|---|---|---|---|---|
| S1 page embed | yes | no (framing lock) | none | none - self-healing on their change |
| S2 direct player, allowlisted | yes | dev only | none | none - reacts to playSiteDomains |
| S3 referer-less frame | yes | NO - refuted | - | never (getter reads ancestorOrigins first) |
| S4 proxy lite | yes | NO - same refutation | - | never |
| S5 proxy + URL wrap | yes | **YES - built 2026-12-12** | arms race | built; rounds start when their gate moves off `new URL` |
| S6 own player | yes | buildable | deep arms race | if S5 rounds get tiring, user asks |
| S7 allowlist | yes | no (operator) | none | never (murky) |
| S8 tim second source | yes | yes (additive) | already carried | none |
| S9 open-on-source | no | yes | none | none - shipped |

## Verification discipline (the check-and-balance that failed once)

- **Never verify from localhost.** It is on their allowlist - the gate passes there no matter what the mechanism does.
The clean rig: a harness served from a non-allowlisted origin (the LAN-IP pattern in `.scratch/rung3-player/h3.html`), frames side by side with different policies.
- **Boot signals, not pixels:** a booted player fetches `common/params`, `match/detail`, and the hls/xgplayer script stack; a refused one shows the 201 stub with a `ref` report.
Read the stub's payload - it names exactly what their gate saw.
- **The ceiling:** synthetic clicks cannot start video (user activation); verification ends at "player chrome booted, no stub".
- **Probes cannot see client-side gates.** The probe sees edge and framing only; the referer gate is invisible until a browser runs it.
- **Deploy ops:** Vercel dedupes a merge whose tree matches the just-built branch preview (no production build appears; the merge looks "stuck").
Remedy: `vercel promote <preview-url>` (piped `y`), which builds production from that source in the usual ~40s.

## The media relay gate (2026-12-12 late night)

Rung 3's proxy passes the referer gate and their player boots fully inside it - but live-match playback exposed a second, deeper gate.
The chain after `stream/detail` (origin-agnostic, ACAO open) decrypts the token URL: the token host 302s (origin-agnostically) to the playlist host, and the PLAYLIST host checks the browser's Origin - only the player host's own origin gets 200 + CORS; foreign origins get 403/442 with no ACAO, so hls dies with `ERR_FAILED` on every attempt.
The direct embed plays the same match fine; no page-level trick can fix this, because the browser's Origin on fetches is the one thing the injection cannot write.

Continuations:

- **S5a - media proxy through the edge.** Inject fetch/XHR wrappers mapping their media URLs to our endpoint, which fetches upstream with the player-host Origin/Referer server-side and streams back.
OPEN QUESTION (measure before building): do the SEGMENTS ride the same gated relay - then all video bytes flow through Vercel and the plan's bandwidth limit is the constraint - or an open CDN after the playlist - then only the tiny playlist proxies through and the cost is nothing.
- **S6 - own player.** Replicate the stream/detail blob decryption, proxy only what is gated, play the rest directly. The end state with full control; the deepest build.

## Status after the final build (2026-12-12, ~13:20 UTC)

S5 is complete as `cloudflare/media-worker` - the worker origin is the isolation boundary (no sandbox), both routes (the spoof-injected player page and the /mp origin-spoofed media rescue) live on it, and the app arms player mode only when `SCORELINE_MEDIA_WORKER_URL` is configured - a staged rollout: unset keeps today's honest page-mode default, set turns in-site playback on.
Every layer was proven live before it shipped; the full bug log (section-kill, credentials CORS, self-host poisoning, the sandbox verdict) is in `AGENTS.md`'s dated facts and `.scratch/rung3-player/NOTES.md`.
Deploy is two commands plus one env var; see the worker's wrangler.jsonc comment.

## The egress gate (2026-12-12 late night) - where S5 stands now

Two "keeps spinning" causes were found and separated tonight:

1. **Relative-segment playlists** - fixed in the worker (`/mp` rewrites every segment URI to an absolute `/mp` URL after sniffing `#EXTM3U`; both playlist flavors flow uniformly).
2. **The relay's egress gate** - the wall. The controlled A/B on the same token URL with the same minimal headers: home IP = `302` accepted (even reused tokens); the deployed Cloudflare Worker = `442 Forbidden (Wan/VWE)` rejected. The rig always worked because its proxies egressed from the home IP; Cloudflare Workers egress from Cloudflare's network with `Cdn-Loop`/`Cf-Worker` headers that runtime controls, and the relay refuses them.

Status:
- **S5 (the worker) is deployed but dormant**: `SCORELINE_MEDIA_WORKER_URL` is unset, production is back on the honest page-mode default. The staged rollout absorbed the failure exactly as designed.
- **Vercel egress is the open question**: the token relay accepts it (302), the playlist host refused the consumed test token from home and Vercel alike - token-state confounded. One clean fresh-token test decides whether the media proxy can live on the Vercel app (S5a, with the Hobby bandwidth ceiling) instead.
- **A home-egress proxy** (any always-on device on the home connection) is proven to work - the rig's exact conditions - but is operator infrastructure.
- **S6 (own player)** also needs the playlist served through an accepted egress; the same gate applies.

Verification lesson for whoever runs the fresh-token test: the relay tolerates reused tokens from home, so a token the browser already touched is fine for an egress A/B - only the IP varies.
