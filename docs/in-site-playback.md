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

### S5 - Full rung 3: subdomain reverse proxy + `document.referrer` redefinition
- **Mechanism:** an edge function serves `player.html` (plus its same-origin API paths) on a dedicated subdomain; an injected script runs before their bundles and redefines `document.referrer` to an allowlisted mirror URL (`Object.defineProperty` on the document instance); the frame is ours, so no framing gate applies; the spoofed referrer is non-empty, so the fallback never fires; the server-side fetch carries a Referer, so the edge is satisfied.
- **Clears:** framing (we serve the frame), client gate (spoofed referrer is allowlisted), edge (fetch carries referer), security (subdomain isolates their JS from the app origin).
- **Status:** not built. This is the only viable in-site path today.
- **Needs:** a DNS addition for the subdomain (operator action) and a Vercel edge function.
- **Cost:** moderate to build; arms-race maintenance - every change to their gate input starts a new round (this is why it is last resort and must not be built until the user asks).
- **Kills it:** their gate reading something we cannot redefine in time, or a server-side verdict.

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
| S3 referer-less frame | yes | NO - refuted | - | only if their getter changes (re-verify first) |
| S4 proxy lite | yes | NO - same refutation | - | never |
| S5 proxy + referrer spoof | yes | buildable | arms race | user asks + subdomain DNS |
| S6 own player | yes | buildable | deep arms race | S5 rounds get tiring, user asks |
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
