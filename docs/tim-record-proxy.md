# tim proxy plus PNG decode: research for recording tim highlights

Written 2026-12-19.
The question: tim channels are iframed verbatim today, so no code of ours touches their media and a "record the last minute" button cannot work there (see `docs/record-last-minute.md`).
This doc researches the fix - proxy the tim play page through our server the way the source player is already proxied, rescue its playlist fetch, and decode its PNG-disguised segments ourselves so a rolling TS buffer can exist server-side.
Every load-bearing claim below was verified live on 2026-12-19 with a scratch prototype (`.scratch/tim-record/`, gitignored), not inferred from the older notes.
Older generations differ in details - where they do, this doc says so and trusts tonight's measurement.

## Verdict

- Feasible, and every layer of the chain was proven live tonight except the final end-to-end recording.
- The play page serves fine through a foreign-origin proxy, the anti-embed guard passes unsandboxed, the ticket fetch succeeds cross-origin, and the playlist gate that initially blocks the proxy origin yields to a server-side fetch carrying the play host as Origin/Referer.
- One design correction came out of the live test: the in-frame fetch/XHR tap does **not** see segment fetches in the current player generation, even while video plays.
- The segment tap therefore cannot live in the frame - instead the proxy rewrites the playlist's segment URLs onto itself (the same trick `rewritePlaylist` already uses for the source in `server/media-worker.ts`), so every segment byte flows through the server whatever loader mechanism the player uses.
- The PNG decode is proven on a current-generation segment: zlib inflate, PNG filter reversal, alpha handling generically, then the `KWP1` header slice yields valid MPEG-TS that ffprobe reads as H.264 1280x720 at 59.94 fps with AAC audio, 4.13 seconds, keyframe packets at segment starts.
- Remaining work is build work, not research risk: a server module in the self-hosted adapter, a Node port of the decoder, the rolling buffer, and the Record button wiring shared with the source design.

## What tonight's live test proved, layer by layer

### 1. The play page proxies cleanly

- A server-side fetch of a tim stream short link (browser UA, app-origin Referer) follows one redirect and returns the small player shell page with HTTP 200.
- The current shell (2026-12-19) loads its guard (`/sand.js`), its probe glue (`/plum.js`), and its player (`/js/bundle.js`, dynamically appended by an inline script) as path-relative URLs, and carries the event/channel id in a `#k=` location hash that an inline script sets when absent.
- Serving that HTML from our origin therefore needs two mechanical rewrites: absolute-ize the `src`/`href` attributes to the play host, and forward the path-relative requests the loaded JS makes on our origin (bundle, wasm probe, stylesheet, ticket path) back to the play host.
- Both were done by the scratch prototype and the page booted from the proxy origin - repeated `/play` fetches across several probe runs each returned 200, so a proxy-side fetch does not burn the one-time token for later loads.

### 2. The anti-embed guard passes on an unsandboxed proxy origin

- With the frame mounted unsandboxed, the proxied player boots: the plum PDF-probe object frame appears in the frame tree (its PDF viewer loads, as expected without a sandbox), and no kill stub ("Remove sandbox…", "SANDBOX DETECTED") ever rendered across several runs.
- This matches the decoded guard logic from the 2026-11-25 generation (`.scratch/tim-streams/sandbox-2026-11-25/deob-inline-1/`): the decisive checks are origin opacity, storage throwing, and the PDF probe erroring under a sandbox - none of which a real, unsandboxed proxy origin trips.
- The hard rule carries over unchanged from the shipped tim mount: **never add a CSP sandbox header or a sandbox attribute on desktop Chromium**, because the PDF probe then errors and the guard nukes the page.
- Phone/TV client classes skip the PDF probe entirely, so a sandboxed mount remains possible there later - but a sandboxed frame's relative fetches resolve against an opaque origin unless `allow-same-origin` is present, which the playlist-rewrite design must account for if that variant is ever built.

### 3. The ticket fetch succeeds cross-origin from the proxy origin

- The player's ticket request (a `/p/<32 hex>` path on the ticket host, XOR-decoded by their bundle into the playlist URL) completed from the proxy origin with a ~139-byte response the tap could read.
- So the ticket host's CORS allows a foreign origin - the ticket step needs no rescue.
- The sandGuard playlist gate (which queues `/p/` requests until the plum verdict) replayed normally through the proxy: the tap, installed before the guard, saw the ticket response arrive after the queue released.

### 4. The playlist gate is an Origin check, and a server rescue passes it

- From the proxy origin in the browser, the playlist request answered `404 Not Found` (9 bytes) - the same fingerprint refusal a curl gets, now reproduced from a real browser on a foreign origin.
- Server-side fetches of the same captured playlist URL were then tried with different headers.
- With `Origin` and `Referer` set to the tim play host, the request returned `200` and a plain `#EXTM3U` playlist.
- With no Origin, or with Origin set to the ticket host itself, the same URL returned `404`.
- Conclusion: the gate reads the Origin/Referer host, it is not a TLS fingerprint - exactly the shape of the source's `/mp` rescue (`server/media-worker.ts:248-258`), so the fix is a tim equivalent of `/mp` that fetches upstream with the play host as Origin/Referer.
- Tonight's playlist shape: `TARGETDURATION:5`, `EXTINF` of about 4.09-4.10 seconds, `EXT-X-INDEPENDENT-SEGMENTS`, a small listed window, and segments on an image-CDN host family that has already rotated once since the November notes (no longer the TikTok-CDN shape recorded then).

### 5. The in-frame tap sees ticket and playlist, but not segments

- The injected tap (installed at the top of `<head>`, before the guard and bundle) logged the ticket fetch and every playlist fetch with statuses and bodies.
- During the rescue run the proxied player reached actual playing video (screenshot-verified broadcast frames, "Click to Unmute" chrome showing, clicks landing) - and the tap logged **zero** segment fetches, via fetch or XHR.
- So the current segment loader does not go through the page's `window.fetch`/`XMLHttpRequest` as patched - it may hold a captured reference, run in a worker, or use another loading path.
- This kills the "tap segments in the frame and POST copies up" design for tim, and it is exactly why the playlist rewrite matters: if the segment URLs the player fetches are rewritten to our proxy, segments flow through the server by construction, loader mechanism irrelevant.

### 6. The full proxied chain plays

- With the injected wrapper rewriting only playlist requests (`/main/secure/...`) to a scratch `/tim-mp` route, the player advanced from spinner to playing video entirely from the proxy origin.
- The playlist refreshed through the rescue every few seconds with `MEDIA-SEQUENCE` advancing (1518 to 1525 across one 35-second probe) - the rescue is shaped like the source's and inherits its behavior.
- Control runs on the same channel without any proxy played identically (1280x720, playhead advancing), so the channel itself was live and the comparison is clean.
- Taken together: page proxy, guard pass, ticket, playlist rescue, and playback are all proven; segments are the only bytes proven server-side rather than through the proxied player, because the playlist-rewrite step was not part of the scratch prototype.

### 7. PNG segment decode works on the current generation

- A current segment fetched server-side is 1,541,296 bytes with a PNG signature, `IHDR` color type 2 (RGB, no alpha this generation - the decoder must still handle the alpha types generically), no `kwLn` chunk present.
- The November algorithm applies unchanged: concatenate `IDAT`, zlib-inflate, reverse the per-scanline filters (None/Sub/Up/Average/Paeth), strip alpha if the color type has it, truncate to `kwLn` when present, then slice off the 8-byte `KWP1` header (magic plus big-endian length).
- The result was 1,538,780 bytes of MPEG-TS - sync byte `0x47`, exactly 8,185 complete 188-byte packets - and ffprobe read H.264 1280x720 at 59.94 fps, AAC audio, 4.13 seconds, with keyframe packets at the segment start.
- Segments carry no XOR or per-page randomization - the rotating packer keys from November apply only to their inline player script, so the decoder is stable across page loads until the operator changes the disguise itself.
- Segment fetches are origin-agnostic server-side (200 with or without an Origin header), so the `/tim-mp` fetch for segments needs no header spoofing - the spoof matters only for the playlist.

## Recommended build shape (self-hosted adapter only, v1)

### Server: a tim proxy module next to the media worker

- Add the routes to the self-hosted adapter (`server/selfhost.ts` dispatch, with the implementation in a new `server/tim-proxy.ts` modeled on `server/media-worker.ts`) - not to the Vercel edge functions, because the whole point is that segment and playlist bytes flow through the home server, and production has no player mode to record from today anyway.
- `GET /tim/play?u=<stream short url>&sid=<session>` - fetch the short link server-side (browser UA, app Referer, redirects followed) to obtain both the shell HTML and the play origin for this session, rewrite `src`/`href` attributes to that origin, inject a minimal rescue script before any of their code, and serve with `cache-control: no-store`.
- The injected rescue script is deliberately tiny compared to the scratch tap: it only rewrites requests whose URL contains `/main/secure/` (the playlist shape) to `/tim-mp?u=...&sid=...`, on both `fetch` and `XMLHttpRequest`.
- A catch-all forwards other same-origin paths the loaded JS requests relatively (bundle, wasm, css, sand script, disable-devtool) to the session's play origin with the play host as Origin/Referer, while `/tim/*`, `/mp`, and `/api/*` keep their existing owners.
- `GET /tim-mp?u=<upstream>&sid=<session>` - fetch upstream with the play host as Origin/Referer (the proven playlist key), sniff the first bytes, and branch:
  - playlist (`#EXTM3U`): rewrite every segment line to an absolute `/tim-mp?u=<segment url>&sid=<session>` URL (the `rewritePlaylist` pattern), and record the `MEDIA-SEQUENCE`/`EXTINF` mapping keyed by segment URL for ordering and duration math.
  - segment (PNG signature): stream the bytes to the caller unchanged, and tee a copy into the decoder-plus-buffer pipeline described next.
  - anything else: passthrough untouched.
- Credentialed CORS is not needed here (their loader fetches with credentials omitted, and the ticket step already proved cross-origin reads work), but echoing the request Origin costs nothing and matches the source worker's posture.

### Buffer: decode on the server, ring by segment

- The decoder is a Node port of the proven algorithm (inflate via `node:zlib`, then the filter-reversal loop) - it runs per segment on the homeserver, roughly 1.5 MB of pixels per 4-second segment, and its cost must be measured before enabling by default.
- Decoded TS is stored per session keyed by segment URL (dedupe: a loader refetch or a seek re-request must not duplicate a segment in the ring), ordered by playlist sequence, with arrival timestamps for the trailing-window math.
- Retention follows the source design in `docs/record-last-minute.md`: about 180 seconds rolling, sized for the 60-second clip plus the live-edge lag.
- Tonight's playlist listed only about 3 segments at a time, which changes nothing for the buffer - segments are captured as they pass through `/tim-mp`, not re-fetched from the playlist later.

### App: mount tim through the proxy when recording is armed

- When a tim channel is picked on the LAN deployment, the iframe src becomes `/tim/play?u=<channel url>&sid=<session>` on the app's own origin instead of the verbatim tim URL, with the same client-class sandbox decision as today.
- Desktop stays unsandboxed (their guard demands it), which means the existing ad-tab reality on desktop is unchanged; phone/TV classes can keep their sandboxed mount with `allow-same-origin`, since the plum probe skips them and the proxied fetches are same-origin.
- The Record button from the source design works unchanged against the session buffer, and stays hidden whenever the mount is not proxied (production, page mode, asset-forwarding failure).

## Risks and open items

- **Rotation risk is the standing one:** the bundle is obfuscated and has already changed shape twice since October (inline packed player in November, external bundle plus external sand script by December), and the segment host family changed in the same window.
- The decoder survived that rotation tonight, but each future rotation needs the rig re-run (`/api/channels` gives always-on test channels even when `/api/live-upcoming` returns no events, as it did during tonight's research - channels, `TARGETDURATION:5` playlists, ~1.5 MB PNG segments).
- **Unproven end-to-end:** playing through a playlist whose segment lines were rewritten to `/tim-mp`, with decode and ring-buffer capture attached, then exporting a clip and ffprobing it - this is the first build milestone, and it needs a live channel for the duration.
- **Guard evolution:** tonight's guard passes a proxy origin, but a future generation could check `location.origin`/`document.referrer` against expected fronts the way the source gate checks `playSiteDomains` - detectable only by re-running the rig, and the failure mode would be the kill stub, which the watch screen already knows how to surface as "not playing" rather than a blank frame.
- **disable-devtool:** the proxied page still loads their anti-devtools script, so verification rigs must keep using network-level capture (as the November buffering rig did) rather than evaluating inside their frame.
- **Costs:** every segment byte now flows viewer-to-homeserver-to-viewer on the LAN (it already flows through the home connection today), plus one PNG decode per segment on the homeserver - both unremarkable on wired LAN, both worth a number in the first live run.

## Evidence trail

- Scratch prototype, runs, and screenshots: `.scratch/tim-record/` (`proxy.mjs`, `run-proxy*.json`, `run-direct*.json`, `shot-*.png`, captured playlist and decoded segment samples).
- Prior-generation decodes this builds on: `.scratch/tim-streams/buffering-2026-11-25/inline-4.unpacked.js` (PNG decoder, ticket XOR), `.scratch/tim-streams/sandbox-2026-11-25/deob-inline-1/deobfuscated.js` (sandGuard v2.1), `.scratch/tim-streams/sandbox-2026-11-25/pdf-exp/` (sandbox PDF-probe proofs).
- Repo patterns reused: `server/media-worker.ts` (gate spoof injection, `/mp` rescue, playlist rewrite), `server/selfhost.ts` (adapter routing), `docs/record-last-minute.md` (buffer, retention, button, and export design), `docs/in-site-playback.md` (the rung-3 precedent).
- Live verification discipline follows `AGENTS.md`: every claim above was re-measured on 2026-12-19 from a non-allowlisted LAN origin, with a direct (unproxied) control on the same channel.
