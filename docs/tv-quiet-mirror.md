# TV first open misses the quiet mirror

A brief for an agent with an empty context window.
Read `AGENTS.md` first, especially the 2026-10-18 Ads guard facts and the escalation ladder.
This is a bug to fix.
No code has been written for it.

## The problem

On the TV, the first time a match opens with Ads guard already on, the watch screen usually falls back to the source's normal match page, the one with the banner ads.
Turning Ads guard off and then on again loads the quiet mirror, the same page with those banners absent.
A laptop on the same match usually gets the quiet mirror on the first open.
The visitor described it on 2026-11-07: play, get the ad page, turn Ads guard off, turn it on, then get the page without the ads.

That fallback is the heavy part of watching on this TV.
The normal match page is their full site, ad scripts included, inside our frame.
The quiet mirror is the same player without those scripts.
Fixing the miss does not add a feature.
It makes the first open take the path Ads guard already prefers.

Ads guard defaults to off (`localStorage` key `scoreline:hide-ads`, read in `StreamScreen.tsx`).
If the shield is off, the ad page is the designed view, not this bug.
Confirm the shield is on before treating a first open as a failure.

## What done looks like

With Ads guard already on, the first Watch Live on the TV lands on the quiet mirror and stays there.
The crop for that page is `(0, 0)` (`PAGE_EMBED_VIDEO_CLEAN`).
The entry page stays at y=80, with the existing mask.
If every quiet candidate is actually dead, the screen still falls back to the entry page and shows the existing notice.
Ads guard off still means the entry page with their ads.
Server chips, TV auto-start, External channels, and the page crop stay as they are.

## How the code decides

`resolveNoAdMirrorOrigins` in `src/api/source-sites.ts` builds the candidate list from the params decode.
`pickNoAdMirrorUrl` in `src/api/no-ad-mirror.ts` probes each candidate through `/api/probe-player` and mounts the first one that answers 2xx without redirecting to a different origin.
The probe runs on the website's server (the Vercel function in production), not on the TV.
`embedEpoch` rotates which candidate is tried first (`StreamScreen.tsx`).
A quiet frame that does not fire `load` within 15s (`EMBED_LOAD_TIMEOUT_MS`) is dropped for that mount.
The entry page replaces it, and that drop does not spend the entry page's own retry.
Toggling Ads guard while a match is playing bumps `embedEpoch`, which both remounts and rotates the candidate order.
One off-then-on is two bumps.

## Leading hypothesis

The probe can say a host is fine because the server can reach it, and the TV's own network can still fail to load that same host.
The 15s watchdog then does what it was built to do and shows the entry page.
The toggle rotates to a later candidate, and that one loads.
A laptop is not on the TV's network, so its first candidate loads and the bug never appears.
This was not reproduced off the TV.
Treat it as a hypothesis until a live TV session shows the picked origin, the probe result, and whether the iframe `load` never fires.

Earlier passes already looked at a too-short watchdog, a too-short probe (the probe's own timeout is 10s in `server/endpoints.ts`), a redirect that depends on the TV user agent, and the WebView's storage settings.
Do not start by re-tuning those.
Re-verify them only if the network-mismatch hypothesis dies on the device.

## How to reproduce

The TV is the Chiq AI PONT PLUS, package `sbs.scoreline.tv`, a WebView on `https://scoreline.sbs/` with `ScorelineTV/` in the user agent.
WebView was 138 on 2026-11-07.
Network adb that evening was `192.168.1.27:5555`.
`192.168.1.7` no longer answered.
The address is DHCP and will move.
`adb exec-out screencap` is corrupted on this set.
Use `adb shell screencap -p /sdcard/x.png` and `adb pull`.
Do not run `adb root`.

Open a live match with Ads guard on and do not touch the shield.
Record whether the quiet notice appears ("The quieter mirror did not answer").
Then turn the shield off and on and record whether the picture changes to the quiet crop.
Compare with the same match in a normal browser.
Hosts stay in `.env` only.
Never write a host name into this repo.

## Do not

Do not build a proxy, and do not switch production to the bare player.
The escalation ladder in `AGENTS.md` still applies.
Do not change the 10000px crop.
Do not make External channels the default, and do not try to slim their player.
That page was already investigated: removing its scripts leaves a blank video.
Do not rewrite the TV app.
Its install is about 32KB and the weight is the page inside the WebView.
The External autoplay patch already lives in that app, uncommitted, and is a separate change.
