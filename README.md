# Scoreline

A local mirror-client for a live sports-streaming network.
It mirrors the network's live match listings across every sport it carries, and embeds its actual video streams directly, without the ad-wrapped pages.

This is a personal reverse-engineering and interoperability project, built to understand how a heavily rotating sports-streaming network keeps itself alive, and to mirror it cleanly.
It serves no content of its own: every score, team, and video frame comes from the source network at runtime, and the app deliberately adapts to that network's constant domain and config rotation instead of pinning anything down.

## What it does

- **Live scores across the network's full sport range** - football, basketball, tennis, baseball, cricket, motorsport, rugby, american football, aussie rules, ice hockey, badminton, volleyball, combat sports, cycling, handball, and horse racing - refreshed every minute.
- **Leagues browse** with per-sport artwork and live league tables.
- **Deep links** in the source network's own URL shape, so a match page here mirrors a match page there.
- **Direct ad-free player embeds** - the network's bare player page, mounted in the full frame with no banners, probed and verified server-side before anything mounts.
- **Rotation resilience as a first-class feature** - no embedded origin is hardcoded for actual use.
  Entry domains, feed hosts, and player hosts are all discovered at runtime, cached briefly, re-resolved on failure, and probed before use; when the direct player stops being served, the app falls back to the network's own match page automatically and says so.

## How it works

The app is a Vite + React 19 + TypeScript frontend with no backend of its own.
Two dev-server middlewares stand in where the browser is deliberately blind:

- `/api/resolve-redirect` walks server-side redirect chains (old-generation hosts 301 to the current one without CORS headers, invisible to page JavaScript).
- `/api/probe-player` requests a player embed URL exactly as the browser's iframe navigation will, so a refused or dead embed is detected before a blank frame ever mounts.

Everything else is client-side:

- `src/api/source-sites.ts` - the runtime discovery chain: entry origin, feed hosts, and the player-host list decoded out of the network's scrambled params API.
- `src/api/aelive.ts` - the protobuf feed client and its per-request host failover.
- `src/api/player.ts` / `src/api/probe.ts` - the direct-player URL contract and the probe-based host picker.
- `src/screens/StreamScreen.tsx` - the watch screen: probe-then-mount, load watchdog, epoch-rotated retries, and the automatic page-embed fallback.
- `src/lib/route.ts` - the deep-link shape shared with the source network.

The full map of the network, its verified behaviors with dates, and the symptom-by-symptom failure catalog live in [AGENTS.md](AGENTS.md).
That file is the real documentation of this project - start there.

## Getting started

Requires Node 18+ (18.17 or newer for Vite) and npm.

```bash
npm install
npm run dev        # serves on http://localhost:5188 (strict port)
```

Open `http://localhost:5188` and pick a live match.

The dev port is fixed at 5188 because the probe middleware derives its Referer from it.
If the port is taken, kill the stale process rather than changing the config.

```bash
npm run typecheck  # the code-quality gate; there is no test suite yet
```

## Self-hosting on a home server

The app ships a single-container self-hosted deployment: one Node process serving the static
client build, the same-origin API endpoints, the proxied player page, and the media rescue
routes. On a LAN it needs no external services - no Vercel, no Cloudflare - everything runs
in one container, reachable at `http://<server-ip>:5188`.

**The one hard requirement: run it on a home (residential) connection.**
The source network's media CDN only serves video segments to clean residential egress -
measured directly, datacenter and rented-proxy egress are refused (see `AGENTS.md`, the
2026-12-12/13 dated facts). On a VPS the app boots, the match list fills, the player chrome
renders - and video spins forever. The home server's own internet line is the feature.

Quick start (Docker):

```bash
cp .env.example .env            # fill in the SCORELINE_* seeds and VITE_CONVEX_URL
export VITE_CONVEX_URL=...      # the Convex deployment for accounts/alerts (build arg)
docker compose up -d --build    # builds the client, compiles the server, starts on :5188
```

Environment (all values also documented inline in `docker-compose.yml`):

| Variable | Required | What it is |
|---|---|---|
| `VITE_CONVEX_URL` | yes (build arg) | The Convex deployment for accounts and match alerts. |
| `SCORELINE_ENTRY_HOSTS` | recommended | Current-generation entry host seeds (discovery refreshes them at runtime). |
| `SCORELINE_REDIRECTING_ENTRY_HOSTS` | recommended | Old-generation entry hosts whose 301s walk to the current generation. |
| `SCORELINE_API_HOSTS` | recommended | Data-feed host seeds. |
| `SCORELINE_PLAYER_HOSTS` | recommended | Bare-player host seeds. |
| `SCORELINE_TIM_API_HOSTS` | optional | Second-source (external channels) host seeds; unset disables those chips. |
| `SCORELINE_MEDIA_WORKER_URL` | no | When unset, the server self-seeds it with its own origin - this deployment IS the media worker. |

LAN devices (TV, tablet, phones) open the app directly in any browser; TV-first navigation
works with the app's TV Mode. The remote-first shell for TV and tablet lives in [`android/`](android/README.md) -
a thin WebView wrapper pointed at the LAN address, built and sideloaded over ADB.
The `SCORELINE_*` seed lists are the source network's current
addresses - they rotate, discovery re-derives them at runtime, and they never belong in the
repo (`.env` is gitignored).

When video spins: check the container logs for the `/mp` route - if segment fetches answer
`4xx`, the egress is being refused (wrong network, or the source rotated something); the
triage runbook lives in the deployment's homeserver notes.

### Import your own videos

The Clips screen's Import button (or a file dropped onto the page) adds a video from your
device to the Clip library: mp4, mov, m4v, mkv or webm, up to 20 minutes and 4 GB. The upload
resumes after a dropped connection or a reload (choose the same file again). H.264 files are
copied as they are; anything else (iPhone HEVC, WebM, rotated or variable-frame-rate video) is
converted on the server. The disk needs room for the file twice over above
`SCORELINE_CLIP_MIN_FREE_MB`. An imported clip works like a recorded one: play, save, edit,
Track, 3D, render. Any clip can be renamed from its card. Format and API:
[`docs/clip-package-format.md`](docs/clip-package-format.md).

### Track on the Mac

Track (measuring a 3D moment's players and ball) takes about 23 minutes on the home server's two cores.
A faster machine on the same LAN, such as the Mac, can take that work over while the clips stay on the server.
In a checkout on the Mac (with `npm ci` done, ffmpeg installed, and the models in `models/` or downloaded on first use), start the worker:

```bash
npm run track:worker -- --server http://<server-ip>:5188
```

It connects out to the server and waits; the server never needs the Mac's address.
While it runs, each 3D moment's Tracking section in the clip editor offers "Run on: Server / Mac", with Mac picked by default.
The worker downloads the clip video, tracks it, streams progress to the editor's bar and uploads the result; the server stores it exactly as its own Track would.
"Stop tracking" in the editor reaches the worker within a few seconds.
If the worker stops, crashes or the Mac sleeps mid-job, the job fails within about 30 seconds with nothing written, and one click runs it on the server instead.
Ctrl-C stops the worker; a job in progress is reported failed at once.
Keep the Mac's checkout on the same commit as the server: the server refuses a tracking document of another format version.
Render and the director agent always run on the server.

## How to contribute

Read [AGENTS.md](AGENTS.md) first, especially "The one rule that outranks everything else".
Every fact about the source network in this repo was verified live on a specific date, and the operator rotates domains, ciphers, and keys without notice.
Before diagnosing or changing anything in the streaming pipeline, re-verify the specific fact you are relying on, using the playbook commands in that file.

Ground rules:

- Run `npm run typecheck` before proposing anything; it must pass.
- No source-network host may be hardcoded for actual use.
  Discovery, cache, and fallback paths exist so nothing needs to be; a new host only ever lands in the compiled-in candidate lists, next to its verification date.
- Comments in this codebase explain **why**, not what.
  Look at any existing module before writing new one - the reasoning behind every design decision is documented in place, and new code is expected to keep that standard.
- If you verify a new behavior of the source network (a moved gate, a changed cipher, a new host family), update the dated facts in `AGENTS.md` as part of your change.
- Keep raw investigation notes and throwaway scripts out of the repo - `.scratch/` is gitignored for exactly that.

Especially welcome contributions:

- Coverage for failure modes not yet in the catalog (something the network did that the app handled badly).
- Improvements to discovery resilience - the whole point of the architecture is that the network changes and the app does not care.
- UI polish on the match cards, league browse, and watch screen.

Open a pull request with a description of what you verified and how.
For anything touching the reverse-engineered contracts, describe the live verification you performed - date, commands, results - because "it worked on my machine" does not apply to a network that rotates under you.

## Legal

This project embeds and mirrors content that belongs entirely to the original network and its broadcasters.
It is a personal research tool with no warranty, no availability guarantees, and no content of its own.
Do not use it to redistribute anything, and check what accessing this network means where you live.
