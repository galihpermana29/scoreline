# Capture clip media on the server, not in the player frame

Date: 2026-12-19
Status: accepted

## Context

The Record button saves the last 40 seconds of a live stream as a clip.
A live stream cannot be rewound after the fact, so the media must already sit in a rolling buffer we hold when the viewer presses Record.
Two capture points were possible.

The first research doc (`docs/record-last-minute.md`) proposed copying segments inside the player frame: our injected script already wraps `fetch` and `XMLHttpRequest` before their player runs, so it could copy every segment body and upload it to the server.

The second research doc (`docs/tim-record-proxy.md`) measured that this does not work for tim channels: the in-frame wrappers saw the ticket and the playlists, and zero segment fetches, while video played.
Their segment loader bypasses the page's patched `fetch`/XHR.

## Decision

All clip media is captured on the self-hosted server, for both sources.

- Source player: the injected script routes media requests through the server's media proxy from the first learned media host onwards, instead of only after a CORS failure; the server keeps each playlist and segment it relays.
- tim channels: the play page is proxied, the playlist is rescued server-side, and the playlist's segment URLs are rewritten onto our server, so every segment passes through it regardless of how their loader fetches.

The rolling buffer lives on the server, never in the viewer's tab or TV WebView.

## Consequences

- One capture point and one buffer for both sources; their loader internals stop mattering.
- No double transfer: bytes cross the LAN once, server to viewer, instead of down and back up.
- Every segment is proxied through the home server, which is the path `/mp` already proves on the LAN.
- The first seconds after a mount may go direct (before the media host is learned) and are not captured; harmless for a 40-second clip.
- If the forced proxy path fails, playback falls back to the existing working embed and recording is unavailable for that mount - watching never depends on the recorder.

## Alternatives rejected

- In-frame copy and upload: fails for tim outright, doubles transfer, and depends on their loader keeping its current shape.
- `captureStream` / `MediaRecorder`: cross-origin muting, no WebKit support, re-encoding, broken splices (see `docs/record-last-minute.md`).
- Re-fetching from the playlist at press time: the listed window is shorter than the clip and segment URLs are bound to the fetching egress.
