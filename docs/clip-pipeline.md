# The clip pipeline: where things live

A map for finding code, not a set of rules.
A clip goes from a recording or an import, through the editor, tracking, the 3D moment and the director agent, to the edited video.
Each part below names the files to open first.
The file formats and their API routes are in the `docs/clip-*-format.md` documents; this map points at code.

All of it runs only on the self-hosted adapter (`server/selfhost.ts`), never on Vercel.
Code shared by the browser and the server lives in `shared/`, server-only code in `server/`, browser code in `src/`.

## The Clip library

- A clip is a package of files beside each other in one folder: `<id>.mp4`, `<id>.json`, and optionally `.edit.json`, `.tracking.json`, `.scene3d.json`, `.ballpass.json`, `.edited.mp4`, `.edited.json`, `.draft.mp4`, `.draft.json`.
- Package rules and the description file: `shared/clip-package.ts`, `docs/clip-package-format.md`.
- Listing, serving video, delete, rename, and "out of date" detection: `server/clip-library.ts`.
- The folder is `SCORELINE_CLIP_LIBRARY` (`/clips` in the container, `/var/lib/scoreline/clips` on the home server, `./clips` on the Mac).

## Getting a clip in

| What | Where |
|---|---|
| Record button, segment capture, cutting the 40 s clip | `server/recorder.ts`, the `/mp` route in `server/media-worker.ts` |
| Recording a tim channel | `server/tim-proxy.ts`, `server/tim-segment.ts` |
| Import an uploaded video (chunked upload, stream copy or convert) | `server/clip-import.ts`, `server/clip-import-job.ts`, `src/screens/ClipImport.tsx` |
| The Clips screen, its cards and player | `src/screens/ClipsScreen.tsx`, `src/screens/ClipRenders.tsx` |

## The editor

- The editor's shell and state: `src/editor/ClipEditor.tsx`, `src/editor/editState.ts`, `src/screens/ClipEditorScreen.tsx`.
- Picture and timeline: `src/editor/Stage.tsx`, `src/editor/Timeline.tsx`, `src/editor/clock.ts`, `src/editor/viewZoom.ts`.
- Drawing tools and the right-hand panel: `src/editor/tools.tsx`, `src/editor/Inspector.tsx`.
- The edit document (drawings, notes, freezes, slow stretches, zoom): `shared/clip-edit.ts`, format `docs/clip-edit-format.md`.
- How drawings are drawn on the footage, in preview and render alike: `shared/clip-scene.ts`, notes on shapes `shared/clip-note.ts`.
- Edited-video time versus source time: `shared/clip-timeline.ts`.
- Pitch calibration (the broadcast camera): `shared/clip-pitch-camera.ts`, `shared/clip-pitch.ts`, `shared/clip-ground.ts`, editor side `src/editor/calibrate.ts`.
- Crop to 9:16, 1:1, 4:5: `shared/clip-format.ts`, `src/editor/crop.ts`.
- Ball mode: `src/editor/ball.ts`, `src/editor/BallPanel.tsx`, the ball model itself `shared/clip-ball.ts`.
- Camera POVs and the free camera: `src/editor/PovPanel.tsx`, `src/editor/PovCone.tsx`, `src/editor/povs.ts`, `src/editor/freeCamera.ts`.
- The one button and its run (Track, the agent and one render from a snapshot): `src/editor/RenderControl.tsx`, `src/editor/RenderDialog.tsx`, `src/editor/RunSteps.tsx`, `src/editor/useRun.ts`; on the server `server/clip-run.ts` and `server/clip-run-merge.ts` (how the agent's story joins edits made meanwhile), types `shared/clip-run.ts`.
- What each 3D moment and video still needs, and why (one planner for the dialog, the Track panel and the agent): `server/clip-plan.ts`, answer type `shared/clip-plan.ts`.

## Tracking (where players and the ball come from)

Tracking turns the footage into positions on the pitch: who is where, which team, where the ball is, and how the camera moves.
Format: `docs/clip-tracking-format.md`.

| What | Where |
|---|---|
| The job, ranges, storing the result | `server/clip-track.ts`, merge into an existing tracking `server/tracking/merge.ts` |
| Players keeping their track number when a stretch is tracked again | `server/tracking/match.ts` |
| Every place a 3D scene names a track, and the players it names that are missing | `shared/clip-scene3d-tracks.ts`, shown by `src/editor/MissingPlayers.tsx` |
| One pass over the frames, the order of every step | `server/tracking/pipeline.ts` |
| Running the models on a frame: 640x640 tiles, score thresholds, the second look | `server/tracking/detect.ts` |
| Which models, their download URL and SHA-256 | `server/tracking/models.ts` |
| Keeping ids through a shot: matching, lost tracks, prediction, colour gate, rejoining | `server/tracking/tracker.ts` |
| Team split by shirt colour | `server/tracking/teams.ts` |
| Which pitch calibrations reach a stretch, and their fingerprints | `server/tracking/calibrations.ts` |
| Ball detection inside the tracking | `server/tracking/ball.ts` |
| The camera, frame by frame, from the pitch lines | `server/tracking/camera.ts`, `server/tracking/geometry.ts` |
| The ball pass over the whole clip (for Follow ball crops) | `server/tracking/ballpass.ts`, `server/clip-ballpass.ts`, format `docs/clip-ballpass-format.md` |
| Track on the Mac (worker that connects to the server) | `server/track-remote.ts`, `server/track-worker-cli.ts`, `npm run track:worker` |
| Track from the command line | `server/clip-track-cli.ts`, `npm run clip:track` |
| A frame with track ids drawn on it (`frame?tracks=1`) | `server/tracking-overlay.ts` |
| Shared reading of a tracking (motion, lead time before a moment) | `shared/clip-tracking.ts` |

The models are files in the gitignored `models/` folder (`SCORELINE_MODELS_DIR`), downloaded on first use: RTMO-m for people and their pose, YOLOv10s for the ball.
An `.onnx` file holds only trained weights; nothing in it is readable or adjustable.
What can be tuned is the code around the models (`detect.ts`, `tracker.ts`, `pipeline.ts`), or the model itself can be swapped for a larger one in `models.ts`.
Small players in low-resolution footage are missed most: 480p loses players that 720p keeps.

## The 3D moment

What a moment says (story, camera, corrections) and how it is drawn are separate.

**The scene (data).**
- The 3D scene document, validation, saving one moment: `shared/clip-scene3d.ts`, format `docs/clip-scene3d-format.md`.
- What the moment shows at one instant (camera pose, figures, ball, marks): `shared/clip-scene3d-state.ts`.
- The broadcast camera in 3D and picture rays: `shared/clip-camera3d.ts`.
- Players as data (spots, facing, gait, kicks): `shared/clip-players.ts`.
- The ball (keys, flights, touches, physics): `shared/clip-ball.ts`.
- The person's drawings placed on the 3D pitch: `shared/clip-drawings3d.ts`; an arrow in the air: `shared/clip-air.ts`.
- Grass colour and mowing stripes measured from the footage: `shared/clip-grass.ts`, `server/clip-grass.ts`.

**The look (drawing).**
Everything below is three.js, the same code in the editor Preview, `/clips/<id>/3d` and the render.

| What you see | Where |
|---|---|
| The player body and its animations (idle, walk, jog, sprint, crouch idle, crouch forward) | `public/scene3d/player.glb` (Quaternius mannequin, CC0, `public/scene3d/LICENSE.md`), packed by `scripts/player-model/pack.mjs` |
| Kits, numbers, animation choice, stick figures | `src/scene3d/players.ts` |
| Pitch, lines, goals, stands, sky, lights, and the three looks (Dark grey, Real grass, Studio) | `src/scene3d/grass-world.ts` |
| Arrows, rings, callout chips, labels, note chips, the header, the footage inset | `src/scene3d/view.ts` |
| Holding a clip's moments ready to draw | `src/scene3d/runtime.ts` |
| The page the render opens | `scene3d.html`, `src/scene3d/render-page.ts` |
| The full-screen 3D page | `src/screens/Clip3dScreen.tsx` |

## The director agent (Ask the agent)

- The job: workspace, brief, the `claude` run, saving its summary: `server/clip-direct.ts`, command line `server/clip-direct-cli.ts` (`npm run clip:direct`).
- The prompt the agent follows: `docs/clip-3d-director.md`.
- The agent writes through `PUT /api/clips/<id>/scene3d/moment`, so it can change only what the scene format allows: it can merge or hide tracks, but it cannot add a player the tracking never saw.

## The render (the edited video)

- The render: decode, compose each frame, encode, audio rules, colour: `server/clip-render.ts`.
- What a render can be asked for (full resolution or the 720p draft, the 3D frame rate) and the choices used last: `shared/clip-render-options.ts`.
- 3D frames from headless Chromium: `server/scene3d-frames.ts`.
- Render and Track run in their own processes: `server/job-process.ts`, `server/job-worker.ts`.
- The notes JSON beside the edited video, and the zip: `shared/clip-edited-notes.ts`, `server/zip.ts`, format `docs/clip-edited-notes-format.md`.

## Where to start for a common question

| Question | Open first |
|---|---|
| A player is missing or swaps id in 3D | `server/tracking/tracker.ts`, then `server/tracking/detect.ts` |
| Players are found but in the wrong place on the pitch | `server/tracking/camera.ts`, `shared/clip-pitch-camera.ts` |
| The 3D ball flies wrong | `shared/clip-ball.ts` |
| The players or the pitch should look different | `src/scene3d/players.ts`, `public/scene3d/player.glb`, `src/scene3d/grass-world.ts` |
| A label or chip in 3D is in the way | `src/scene3d/view.ts` |
| The render differs from the Preview | `server/clip-render.ts`, `server/scene3d-frames.ts` |
| The agent did something odd | the run's `transcript.jsonl` under `SCORELINE_DIRECTOR_DIR`, then `docs/clip-3d-director.md` |
| An edited video says "out of date" | `server/clip-library.ts` (`editedVideos`, `changedSince`) |
