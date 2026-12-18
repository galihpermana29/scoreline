# Record the last minute: research

Written 2026-12-19.
The request: a Record button on the watch screen marks the click as the end of a recording, the system goes back one minute, and the output is a one-minute video of the stream.
This doc is the feasibility research for that feature - no code has been written.
Read it against the constraint stack in `docs/in-site-playback.md` and the dated facts in `AGENTS.md`.

## Verdict

- The feature is buildable, but only on a path we control the media bytes on - today that is the proxied player mode on the self-hosted LAN deployment.
- The backward direction is the hard part: nothing can rewind a live embed after the fact, so the last minute must already be sitting in a rolling buffer we maintain before the user clicks.
- The recommended shape is: tap the raw HLS segments as the player loads them (inside the proxied frame, where our injected script already runs), keep a rolling buffer on the self-host server, and on click concatenate the trailing 60 seconds of MPEG-TS segments into a downloadable file.
- Page mode, tim streams, and the production (Vercel + Cloudflare worker) deployment cannot support it today, for reasons spelled out per path below.
- The button should therefore appear only where recording is actually possible, and stay hidden - never shown broken - everywhere else, matching how the direct-player toggle already gates itself on `playSiteDomains`.

## Why the obvious approaches are dead

### The playlist window is shorter than one minute

- A live HLS playlist is a sliding window: the server removes old segments and `EXT-X-MEDIA-SEQUENCE` advances, so only the segments still listed can even be asked for (RFC 8216 section 4.3.3.2 and 6.2.2).
- Measured on this source (`.scratch/quality/run-player.json`): 15 segments of `EXTINF:3` totaling 48 seconds, `TARGETDURATION:4`, same shape on the basketball run.
- So at click time, "re-fetch the last minute from the playlist" fails twice over: the oldest needed segments are already out of the window, and the signed segment URLs are session-bound to the egress IP that fetched the playlist and expire (measured 2026-12-13 in the egress investigations - a segment minted by another egress answers `440`/`471` from everywhere).
- Conclusion: the bytes must be captured as they stream past, never re-fetched later.

### What the player buffered is not extractable

- hls.js buffers decoded media into a MediaSource `SourceBuffer`, and no browser API can dump buffered ranges back out as a file.
- The same applies to their xgplayer-based player, which is also MSE/HLS underneath.

### `captureStream` + `MediaRecorder` cannot reach this video

- The parent page cannot even obtain the `<video>` element inside a cross-origin iframe - the same-origin policy blocks it outright, and every embed mode we ship is cross-origin from the app's point of view in production.
- Even same-origin, `HTMLMediaElement.captureStream()` mutes tracks whose source is not origin-clean - video freezes on the last frame and audio goes silent rather than erroring (W3C Media Capture from DOM Elements, Security Considerations).
- Safari and every iOS browser (all WebKit) do not implement `captureStream()` at all (MDN compatibility data).
- A rolling `MediaRecorder` buffer has a second, independent problem: chunks from one recording session form one logical container stream, so splicing out a middle minute produces a broken file in the general case, cuts only land on chunk boundaries that happen to start on a keyframe, and everything is re-encoded at a browser-chosen bitrate.
- `getDisplayMedia` screen capture would record the user's whole screen behind a picker prompt - not a program feed, and not acceptable as this feature.

## Where the bytes actually are, per embed path

### Proxied player mode (the only viable path)

- The watch screen mounts `playerProxyUrl(workerOrigin, ...)` - the bare player page served by our media worker with the gate spoof injected before their code runs (`src/api/player.ts:71-79`, `server/media-worker.ts:184`).
- Media then flows two ways, generation by generation: browser-direct to the relay when the serving generation is origin-agnostic (measured on the LAN with zero `/mp` traffic, `AGENTS.md` 2026-12-13 correction), or through the `/mp` rescue after a CORS failure, after which the rewritten playlist forces every segment through `/mp` (`server/media-worker.ts:211-229,300-308`).
- Consequence for recording: a server-side tap inside `/mp` alone would miss every direct fetch, and the split between the two paths is not ours to predict per match.
- The one place that sees every segment on both paths is inside the frame: the injected `gateSpoofScript` already wraps `window.fetch` and `XMLHttpRequest.prototype.open/send` before any of their code runs (`server/media-worker.ts:92-135`), today only rewriting URLs.
- On the self-hosted deployment the frame is additionally same-origin and unsandboxed - one Node process serves app and worker routes (`server/selfhost.ts:236-244`, `src/screens/StreamScreen.tsx:1494`) - so the parent page could also reach the frame's DOM directly, but the injected script is the earlier and more survivable hook because it runs before their player and survives their document hops.

### Page mode

- Fully browser-direct into their nested player with no proxy tap anywhere, and framing-locked since 2026-12-12 besides.
- Nothing to record from - excluded.

### tim streams

- The play page is iframed verbatim from tim's rotating host and never touches our server (`src/screens/StreamScreen.tsx:1430-1433`).
- We cannot inject a tap into a page we do not serve, and their segments are PNG-disguised TS that only their custom `PngFragmentLoader` un-wraps (PNG filter reversal plus the in-band `KWP1` header, decoded 2026-11-25).
- Recording tim would mean proxying their play page ourselves and reimplementing the PNG un-wrap server-side - a separate project, excluded from v1.

### Production (Vercel + Cloudflare worker)

- The deployed worker's `/mp` fetches are refused by the relay with `471 Forbidden (Wan)` (measured 2026-12-12 night and again 2026-12-13 afternoon), and `SCORELINE_MEDIA_WORKER_URL` is unset on Vercel, so player mode does not even arm there.
- A pure client-side variant (ring buffer inside the frame, export by `postMessage`) would not need server egress, but it still needs a booting proxied player, which production does not reliably have - so production stays out of v1 regardless.

## Recommended design (v1, self-hosted LAN only)

### Capture: tap segments in the injected script, spool them to the server

- Add a fourth, isolated section to `gateSpoofScript` in `server/media-worker.ts` (and its twin in `cloudflare/media-worker/src/index.ts` only if it is ever revived - the self-hosted file is the live one), following the existing section-isolated pattern so a failure there can never take playback down with it.
- The section wraps the same `fetch`/`XHR` choke points the rescue wrappers already use, and copies responses that are media: playlists (first bytes `#EXTM3U`, carrying `EXTINF` durations and `MEDIA-SEQUENCE`) and segments (first byte `0x47`, the MPEG-TS sync byte - their content-type disguises vary, so sniff bytes, not headers, exactly as the playlist sniff at `server/media-worker.ts:284-285` already does).
- Each copied segment is POSTed to a new self-host endpoint (for example `POST /api/record-segment?sid=<session>&seq=<n>`) as it arrives, so the homeserver disk - not the viewer's RAM, and not the TV WebView's - holds the buffer.
- The session id is generated by the app per player mount and passed through `playerProxyUrl` as an extra query parameter, which the worker route turns into a constant inside the injected script.
- The server keeps, per session, a rolling directory of segment files named by arrival order, and deletes anything older than the retention window.
- **Retention sizing:** keep 180 seconds, not 60 - the clip needs 60 seconds ending at the click, but the playhead lags the live edge by the player's buffer (their `EXT-X-START:TIME-OFFSET=4` plus hls.js-style `maxBufferLength` ahead-of-playhead buffering), so segments arriving "now" are not yet on screen.
- At 2-5 Mbps a segment stream runs 0.25-0.625 MB/s, so 180 seconds is roughly 45-112 MB per active session on the homeserver disk - unremarkable there, and the reason the buffer belongs server-side rather than in a phone tab or TV WebView.
- A channel switch or remount bumps the embed epoch and mints a new session id, which naturally resets the buffer - a clip can never silently span two channels.

### Export: concatenate on click

- Clicking Record sends the session id (and the click's arrival time) to a new endpoint, for example `GET /api/record-clip?sid=<session>&seconds=60`.
- The server takes the segment files whose arrival times fall in the trailing window, snaps the start back to a whole segment boundary, and streams their bytes concatenated as one MPEG-TS file.
- MPEG-TS segments are byte-concatenable in sequence order - each carries its own PAT/PMT tables (RFC 8216 section 3.2) - so plain concatenation already yields a valid `.ts` file with zero transcoding.
- Start-of-clip integrity depends on the first video frame of the first kept segment being an IDR.
- RFC 8216 section 3 says a video segment *should* contain an IDR so it can be decoded standalone, which makes segment-boundary starts usually clean - but "should" is not "must", so this needs the live ffprobe check listed under open measurements before it is promised.
- An `EXT-X-DISCONTINUITY` (ad break, encoder restart) inside the window breaks naive concatenation - the recorder should detect sequence gaps in what it captured and either shorten the clip to after the gap or answer with a "clip unavailable, try again in a few seconds" notice, never a corrupt file presented as good.
- ffmpeg's concat demuxer (`ffmpeg -f concat -c copy`) tolerates discontinuities better and remuxes TS to MP4 losslessly (FFmpeg Formats section 3.6), at the cost of shipping an ffmpeg binary in the runtime image.
- Recommendation: v1 ships the concatenated `.ts` download (no new binary in the image, plays in VLC/mpv and most desktop players), and MP4 remux is a fast follow if sharing the clip to chat apps matters - the homeserver runtime stage of the `Dockerfile` is a Debian slim image, so adding `ffmpeg` there is a one-line apt install, kept server-side only in the self-hosted adapter, never in the Edge/worker code.

### End-of-clip semantics: be honest about what "end" means

- v1 defines the end as the last segment fully captured at click time - the live edge as received, not the frame currently on screen.
- Because the screen lags the edge, the moment the user reacted to (the goal) sits inside the clip offset from its end by that lag - still in the clip, which is the point of the feature, but not exactly at its tail.
- A refinement is possible later: the injected script lives in the frame and can read their `<video>` element's `currentTime` and `buffered` ranges, so it could report the playhead's segment position to the parent and the server could end the clip at the watched position instead of the edge.
- Do not build that refinement until the lag is measured live (see open measurements) - if the lag is only a few seconds, edge-aligned clips are fine.

### The button

- A toolbar button in `StreamScreen.tsx` next to Servers (`src/screens/StreamScreen.tsx:1305-1400` is the existing toolbar row), shown only when all of these hold: proxied player mode is mounted, a recording session is live, and the buffer holds at least the requested lookback.
- While the buffer fills, the button shows the buffered seconds ("Record · 42s buffered") and is disabled below 60 - or, better, enabled with the clip length clamped to what exists and the notice saying so.
- Click feedback: brief "Saving last minute..." state, then the browser download starts; on failure, the existing notice pattern with a plain reason.
- TV Mode: the toolbar is already d-pad navigable through `tvnav.ts` rows, so the button joins the same row system rather than inventing a second focus path.
- Hidden entirely in page mode, on tim channels, and whenever the worker URL is unset - the same self-gating pattern the embed-mode toggle and the "Load with their ads" affordance already use.

## Alternatives considered

### Pure client-side ring in the frame, export by postMessage

- The injected tap copies segments into OPFS (origin-private file system) inside the frame instead of POSTing them to the server, and on Record the frame sends the concatenated `Blob` to the parent by `postMessage`, which triggers the download.
- This needs no server storage and would work in any deployment where the proxied player boots, including a future revived Cloudflare worker.
- It costs frame RAM/disk on every viewer device (Safari has no `captureStream`, but OPFS segment storage is plain file writing and works there), and OPFS is best-effort evictable under storage pressure (MDN: Storage quotas).
- On the TV WebView, a 45-112 MB rolling buffer in page storage is the riskiest place to put it - which is why the server-spooled design is recommended for the deployment that actually exists today.
- Keep this as the fallback design if the recording button is ever wanted outside the LAN.

### Own player (S6) with a segment hook

- Building our own `<video>` + hls.js player over a decrypted `stream/detail` (catalogued as S6 in `docs/in-site-playback.md`) would let a custom hls.js `fLoader` hand us every fragment `ArrayBuffer` directly - the cleanest tap of all.
- It is also the deepest build on the table (blob decryption, the `rb-session` chain, ongoing arms race) and is unjustified by this feature alone - the injected-script tap gets the same bytes without it.

### Re-fetch at click time

- Dead, per the playlist-window measurement above: 48 seconds are listed, the minute asked for is 60, and the URLs are egress-bound and expiring.

## Open measurements before building (per the AGENTS.md discipline)

1. Confirm how their player loads segments today (XHR `arraybuffer` via hls.js, per the existing statics decodes) and that a response-copy tap in the injected script sees complete segment bodies on both the direct and the `/mp` paths - rig: extend `scripts/stream-quality/probe.mjs`, which already records every playlist body.
2. Measure the live-edge lag: at a known playback instant, compare the newest captured segment's media time against the `<video>` playhead, to size the 180-second retention and settle the end-of-clip semantics.
3. Sample 20+ consecutive segments with ffprobe: first frame an IDR at every segment boundary, SPS/PPS presence per segment, discontinuity frequency across a full match, and the actual per-second byte rate (to replace the 2-5 Mbps estimate with this source's numbers).
4. Verify the concatenated `.ts` plays start-to-finish in a strict player and that a mid-window discontinuity is detectable from the captured playlist text alone.
5. Confirm copy-cost safety: cloning every segment body in the injected wrapper must not perturb playback (the rescue wrappers today touch URLs only) - measure frame times with the tap on versus off in the LAN deployment, from a non-allowlisted origin, never localhost.

## Scope summary

| Path | Recordable in v1 | Why |
|---|---|---|
| Proxied player, self-hosted LAN | Yes | Injected tap sees all segment bytes; server spools the rolling buffer on the accepted home egress |
| Proxied player, production worker | No | Worker `/mp` egress refused (`471 Wan`); player mode dormant |
| Page embed | No | Browser-direct media, framing-locked, no tap point |
| tim channels | No | Page not served by us; PNG-disguised segments need their un-wrap |
| Direct player (dev/localhost toggle) | No (could be, later) | No injected script in that mount; the tap would need the same injection the proxy provides |

## Sources

- RFC 8216 (HLS), sections 3, 3.2, 4.3.3.2, 6.2.2 - https://www.rfc-editor.org/rfc/rfc8216.html
- W3C, Media Capture from DOM Elements (captureStream semantics, cross-origin muting) - https://w3c.github.io/mediacapture-fromelement/
- MDN, `HTMLMediaElement.captureStream()` (Safari/iOS absence) - https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/captureStream
- MDN, `MediaRecorder` (`start(timeslice)`, chunk semantics) - https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder
- MDN, Storage quotas and eviction criteria (OPFS/IndexedDB headroom) - https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria
- MDN, Origin Private File System - https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system
- FFmpeg Formats documentation, concat demuxer (section 3.6) - https://ffmpeg.org/ffmpeg-formats.html
- FFmpeg wiki, Concatenate (concat protocol for MPEG-TS) - https://trac.ffmpeg.org/wiki/Concatenate
- hls.js API reference (buffer defaults, custom loaders) - https://github.com/video-dev/hls.js/blob/master/docs/API.md
- Repo evidence: `server/media-worker.ts`, `server/selfhost.ts`, `src/api/player.ts`, `src/screens/StreamScreen.tsx`, `docs/in-site-playback.md`, `docs/media-delivery-brief.md`, `.scratch/quality/run-player.json`, and the dated facts in `AGENTS.md`.
