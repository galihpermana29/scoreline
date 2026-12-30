# Clip tracking format (version 1)

A clip's tracking is what the server measured from it, frame by frame: every person's track, skeleton, team and pitch position, the ball, and how the camera maps the picture onto the pitch.
It is the raw material of the 3D scene and the 3D video.
It is a JSON document, one per clip, stored next to the clip as `<clip id>.tracking.json`.
This page is written for an agent reading it: every field, its units, how each value was measured and how far to trust it.

The types live in `shared/clip-tracking.ts` (`ClipTracking`); the measuring code in `server/tracking/`.
If this page and those types ever disagree, the types are right and this page needs fixing.

## Running it

The tracking runs on the self-hosted server (it needs ffmpeg, the ONNX runtime and two model files).

| Request | Answer |
|---|---|
| `POST /api/clips/<id>/track` | Starts tracking the clip. With a JSON body `{from, to}` (a 3D moment, source seconds) it tracks only that stretch plus two seconds before it (the Ball mode keys a ball kicked that far before the 3D bar) and one second after, and merges it into the clip's tracking (below); a bad range answers 422. 202 with the status. 409 with `{message, clipId, ...status}` while a tracking runs (one at a time across the whole library: it keeps every core busy). 404 when the clip does not exist. |
| `GET /api/clips/<id>/track` | The status: `{state: "idle"}`, `{state: "running", progress: 0..1, stage, startedAt, range}`, `{state: "done", trackedAt, sizeBytes, seconds, framesPerSecond, ranges}` or `{state: "failed", message, finishedAt}`. Whether a 3D moment must be tracked again is not here: `GET /api/clips/<id>/plan` says so (see "When a moment needs tracking"). `seconds` and `framesPerSecond` are null after a server restart. |
| `GET /api/clips/<id>/tracking` | The tracking document. 404 when the clip was never tracked. `?from=A&to=B` answers only that stretch plus two seconds before and one after (frames, tracks and ball trimmed to it, frame indices and times unchanged). |
| `DELETE /api/clips/<id>` | Deletes the clip with all its files, its tracking included (a running tracking of it is stopped). |

### Tracking one 3D moment

A 3D moment only needs its own stretch measured, so the editor tracks per moment.
A range run decodes from the nearest pitch calibration within 15 s before the stretch (the camera is carried from it) and detects only inside the stretch.
Its result replaces the old tracking inside the stretch and keeps everything outside it: old tracks are cut at the stretch's edges, the new tracks get ids above every old id, and the teams are lined up with the old ones by shirt colour.
The document's `ranges` lists the stretches tracked so far (source seconds, merged where they touch); a tracking of the whole clip has no `ranges`.
Read the stretch of a 3D moment back with `GET /api/clips/<id>/tracking?from=<from>&to=<to>`.

Stages reported while running: `starting` (checking or downloading the models), `measuring` (decoding and detecting, up to 90%), `camera`, `tracks`, `ball`, `done`.

Without the server: `npm run clip:track -- <id>` tracks one clip of the library (`SCORELINE_CLIP_LIBRARY`, default `clips/` in the repo) and prints the time taken.
`--seconds N` analyses only the first N seconds, for a quick look.
For tuning, `SCORELINE_TRACK_CACHE=<file>` stores the slow decode-and-detect pass in that file on the first run and reads it on later runs, so the camera, tracker and ball stages re-run in seconds.

The tracking uses the clip's **saved** clip edit for its pitch calibrations (see "Camera").
A clip with no calibration is still tracked: people, teams, skeletons and the ball in the picture, but no pitch positions and no homographies.

### Models

Two ONNX models, downloaded on first use into `SCORELINE_MODELS_DIR` (default `models/` in the repo, gitignored), each from a pinned URL and checked against a pinned SHA-256 (`server/tracking/models.ts`):

| Model | Used for | Licence |
|---|---|---|
| RTMO-m (`Xenova/RTMO-m`, 89 MB) | People: boxes and 17 COCO keypoints, one pass per tile | Apache-2.0 |
| YOLOv10s (`onnx-community/yolov10s`, 29 MB) | The ball: COCO class "sports ball" only | AGPL-3.0 (fine for this private LAN server; replace before distributing it) |

On a Mac the models run on CoreML (the Neural Engine and GPU); elsewhere on the CPU.

## Units

The same as the clip edit (`docs/clip-edit-format.md`):

- **Time**: source seconds, seconds into the clip as recorded.
- **Frames**: the tracking analyses the clip at `analysis.fps` frames per second (25 by default); analysis frame `i` shows source second `i / analysis.fps`. Every per-frame value is keyed by this index (`f` or `i`).
- **Picture positions**: normalised to the clip's frame, `[0, 0]` top-left, `[1, 1]` bottom-right.
- **Pitch positions**: metres on a 105 x 68 pitch. `x` runs along the length from the **left** goal line (0) to the right one (105); `y` runs across from the **far** touchline (0, the one furthest from the main camera) to the near one (68).
- **Homographies**: 3x3 matrices, row major, as a list of 9 numbers. A point `[x, y]` maps through `m` to `[(m0 x + m1 y + m2) / w, (m3 x + m4 y + m5) / w]` with `w = m6 x + m7 y + m8`.
- **Colours**: `#rrggbb`.

## The document

| Field | Meaning |
|---|---|
| `version` | `1`. |
| `clipId` | The clip's package id. |
| `createdAt` | When the tracking finished (ISO time). |
| `source` | The clip's own picture: `width`, `height`, `fps`, `durationSeconds`. |
| `analysis` | How it was measured: `fps` (analysis frames per second), `frames` (how many), `seconds` (wall-clock time the tracking took), `framesPerSecond` (analysis frames per wall-clock second), `models` (`pose`, `ball`), and `calibrations` (see "Camera"). |
| `cuts` | Source seconds where the picture cuts to another shot. |
| `shots` | The clip cut into shots (see "Shots"). |
| `frames` | One entry per analysis frame: its shot and homographies (see "Camera"). |
| `teams` | The two teams' kit colours: `{"team-a": "#rrggbb", "team-b": "#rrggbb"}` (null when no teams could be told apart). |
| `tracks` | Every person followed through the clip (see "Tracks"). |
| `lastTrackId` | The highest track id this clip ever used, written once a stretch was tracked again. An id that no track has any more is never given to someone else. |
| `renumbered` | `[{track, from, to}]` in source seconds, left out when empty: where the person once measured as `track` is still in the picture but goes by another number, because a stretch was tracked again (see "Tracking a stretch again"). |
| `ball` | The ball's positions and a note on how much of it was found (see "Ball"). |

### Shots

```json
{ "index": 1, "from": 15.64, "to": 16.72, "firstFrame": 391, "lastFrame": 418, "anchors": [] }
```

A shot is a stretch of the clip filmed by one camera without a cut.
A cut is detected when the picture's colour histogram jumps, or when it jumps less but no single camera motion explains the change from one frame to the next (a replay, a close-up).
`from` and `to` are the source seconds of its first and last analysis frame.
`anchors` lists the source times of the clip-edit calibrations inside the shot; a shot with none is **uncalibrated**: its frames have no homography and its people no pitch positions.
Tracks never continue across a cut: the same player after a cut is a new track.

`calibrations` lists every calibration the run could reach when it measured the shot, as `{at, fingerprint, anchors}`: its `at` (null for one without a moment), a fingerprint of its four points, and whether it anchored this shot (`false`: it belongs to another shot).
A tracking made before 2026-12-30 has none.

### Camera

```json
{ "i": 300, "t": 12, "shot": 0, "toImage": [ ...9 numbers ], "toPitch": [ ...9 numbers ], "camera": "lines" }
```

| Field | Meaning |
|---|---|
| `i`, `t` | Analysis frame index and its source second. |
| `shot` | Index into `shots`. |
| `toImage` | Pitch metres to picture position, for this frame. Null when the shot is uncalibrated. |
| `toPitch` | Picture position to pitch metres (the inverse of `toImage`). Null with it. |
| `camera` | How this frame's homography was obtained: `"anchor"` (a calibration of the clip edit, snapped onto the lines of this frame), `"lines"` (carried from the neighbouring frame by the camera's motion, then snapped onto the painted lines seen in this frame: the most trustworthy), `"motion"` (carried by the camera's motion only, because too few markings were in view: it drifts, by tens of pixels after a few seconds of fast panning or zooming), or null (uncalibrated). |

How it is measured:

1. **Motion.** A broadcast camera turns and zooms about a fixed point, so two consecutive frames are related by one homography over the whole picture.
   Corners are picked on the previous frame away from the people, followed into the next frame (pyramidal Lucas-Kanade, checked backwards), and a homography is fitted with RANSAC (OpenCV compiled to WebAssembly).
   Broadcast graphics (the score bug, a channel logo) stand still while the camera moves and would pull every motion towards "no movement"; corners that stay still while most of the picture moves are learned as graphics as the clip plays and left out from then on.
2. **Anchors.** Every calibration of the clip edit (`pitch` and `pitches`, see "Several calibrations" in `docs/clip-edit-format.md`) gives the mapping at its `at`.
   An analyst's four points are close but rarely exact, so the anchor is first snapped onto the painted lines of that frame (see 4).
   A calibration without `at` (older clip edits) is placed on the frame where it snaps best; `analysis.calibrations` lists every anchor as `{at, frame, located}`, `located: true` meaning its moment was found this way.
3. **Carrying.** From every anchor the mapping is carried forwards and backwards through its shot, one frame at a time, by the measured motion.
   Between two anchors in the same shot, the forward and backward results are blended by distance.
4. **Snapping onto the lines.** Painted-line pixels are found in each frame (thin, brighter than the grass on both sides, less green than grass).
   A carried mapping is moved (a few pixels at most) so the pitch's markings sit on those pixels: the distance from every visible marking to the nearest line pixel is minimised, with a pull back towards the carried mapping so a view showing only parallel lines cannot slide.
   The snap is kept only when at least 40 marking points are in view and at least 30% of them land on a line; otherwise the frame keeps the carried mapping (`camera: "motion"`).

To get a shot measured, calibrate at least once inside it; on a long pan from one end to the other, calibrate again where the view has moved far.
A calibration every five seconds or so, wherever markings are in view, keeps the drift between anchors small.

### When a moment needs tracking

`server/clip-plan.ts` decides it for every 3D moment, and `GET /api/clips/<id>/plan` answers it with a reason (`docs/clip-edit-format.md`, "What a render needs").

- **Needed**: the tracked `ranges` do not cover the moment, or a calibration its camera came from was moved, removed or added since.
  Calibrations are compared by content through the shot's `calibrations`; a tracking without them is compared by their times alone.
- **Ready** otherwise: notes, drawings, trim, freezes, zoom and format never matter, and neither does a calibration in another shot.
- **A pitch calibration first**: nothing lies inside the moment's stretch or within 15 s of it (the tracker's own reach), a known cut separates it from the moment, or the moment was tracked with the current calibrations and still has no pitch camera.
  Tracking it (again) would give nothing.

A moment has **usable tracking** when at least one frame inside it has a pitch camera; out-of-date tracking still counts.
Without it the moment plays as footage.

### Tracks

```json
{
  "id": 7, "role": "team-b", "roleConfidence": 0.94, "colour": "#d9dcd6",
  "shot": 0, "firstFrame": 12, "lastFrame": 388,
  "samples": [
    { "f": 12, "box": [0.41, 0.38, 0.43, 0.47], "score": 0.82,
      "keypoints": [[0.42, 0.39, 0.91], ...17 entries],
      "foot": [0.421, 0.468], "pitch": [38.2, 30.1], "pitchRaw": [38.4, 30.0] }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | Unique in the document. Stable for as long as the tracker could follow the person; a new id after a long occlusion or a cut. Kept when a stretch is tracked again (see "Tracking a stretch again"). |
| `role` | `"team-a"`, `"team-b"`, `"referee"`, `"keeper"` or `"unknown"`. |
| `roleConfidence` | The share of the track's frames whose own shirt colour agreed with `role` (0 to 1). |
| `colour` | The track's median shirt colour. |
| `shot` | The shot of the track's first sample. |
| `firstFrame`, `lastFrame` | Its first and last frame. |
| `samples` | One per frame the track covers, in frame order. Frames can be missing in between: a player who was not found again in a stretch tracked anew keeps their samples on both sides of it. |

A sample:

| Field | Meaning |
|---|---|
| `f` | Analysis frame index. |
| `box` | `[x1, y1, x2, y2]` in the picture. |
| `score` | The detector's confidence (0 to 1); 0 on predicted samples. |
| `keypoints` | 17 COCO keypoints, each `[x, y, confidence]`, in this order: nose, left eye, right eye, left ear, right ear, left shoulder, right shoulder, left elbow, right elbow, left wrist, right wrist, left hip, right hip, left knee, right knee, left ankle, right ankle ("left" is the person's own left). Empty on predicted samples. A keypoint below 0.3 confidence is a guess. |
| `foot` | The point the person stands on, in the picture: midway between the ankles (when both are seen with confidence 0.4 or more), else the bottom centre of the box. |
| `pitchRaw` | `foot` through the frame's `toPitch`, in metres. Null in uncalibrated frames. |
| `pitch` | `pitchRaw` smoothed over time (a 5-frame median, then a 7-frame mean, within runs of consecutive calibrated frames): use this one for positions, distances and speeds. |
| `predicted` | `true` when the person was not detected in this frame and the tracker carried them on its prediction: hidden behind another player, out of the picture, or after the last detection when the shot or the analysed stretch ends first. Predicted samples have a `pitch` like detected ones, so the 3D keeps drawing the person. |

#### Tracking a stretch again

A new run numbers its people from 1, so its tracks are matched to the clip's existing ones before anything old is dropped, and a match keeps the old id (`server/tracking/match.ts`, called where every run is stored, whichever machine measured it).
The 3D scene then needs no change: it is never written by a Track.

Both runs look at the same pixels, so a person has the same box in both.
The rules, on the frames of the stretch where both tracks were detected (predicted samples do not count):

| Rule | Value |
|---|---|
| A frame agrees when the boxes overlap (intersection over union) by at least | 0.5 |
| Agreeing frames a match needs | 5 |
| Share of the shared frames that must agree | 60% |
| Lead over the next best candidate of either track | 1.5 times its agreeing frames |

- Matches are one-to-one, by the best total over the whole stretch.
- Tracks the 3D scene joins as one person (`corrections.merge`) are not each other's rivals.
  When the new run follows that person in one piece, the piece takes the id the scene keeps them under.
- A matched track keeps the id only while it is that person.
  From where it sits on somebody else's old boxes for 3 frames or more, one of the two runs swapped two people at a collision, and the boxes cannot say which.
  That part becomes a track of its own: under the other person's old id when nobody else continues it (the new run joined what the old one kept apart), else under a new id, drawn without a name.
- Anyone else gets a new id, above every id the clip ever used.
  An unmatched player is better than a wrong name.

Where an old track's person is still seen under another id (somebody else's box sits on the old one for 3 frames or more, and nobody has the old id there), the merge records the stretch in `renumbered`.
From the tracks alone that would look the same as a person who left the picture, who is not recorded.

A matched track that also lived outside the stretch is one track again with its new part, unless a cut lies between them; then the part just measured keeps the id.

The players the scene names but the tracking no longer has are listed by `GET /api/clips/<id>/plan` (`docs/clip-scene3d-format.md`, "Missing players").

How it is measured:

- **People.** RTMO-m runs on 640 x 640 tiles: the whole frame at its own resolution with wide overlaps, plus the far part of the picture (8% to 62% of its height) again at 1.8x, so far players (about 30 px tall at 720p) are found.
  Tile results are merged by non-maximum suppression; a box cut by a tile edge is dropped (the overlapping tile sees it whole).
- **Off the pitch.** In calibrated frames, a person standing more than 3 m outside the pitch (spectators, coaches, ball kids) is dropped.
- **Tracker.** ByteTrack-style: every track's box is first moved by the camera's motion, then by its own velocity; confident detections are matched first (to every track, lost ones included), weak ones (score 0.3 to 0.5) then keep partly hidden tracks alive.
  Matches within each pass are chosen by maximum-weight assignment (Hungarian) over the IoU similarities instead of greedy best-first pairing.
  A lost track's box grows the longer it is lost, and it takes back only a detection whose shirt colour is close to its own (in a duel the player in front must not take the hidden player's id); after five frames lost it also searches untaken detections by foot distance, with a strict colour gate.
  While lost it travels at the median of its last ten foot steps, slowing by 5% per frame.
  A lost track is carried for up to 2 seconds of being unseen inside the picture, and for as long as it stays out of the picture; found again, its predicted boxes are corrected towards where it came back; never found again, it ends at its last detection, unless the shot or the analysed stretch ends first, when it keeps its predicted tail.
  Tracks with fewer than 8 detected frames are dropped as noise.
- **Second look.** Where a track is predicted inside the picture, the pose model runs again on a square crop (2.5 body heights, 192 to 400 px) around the predicted spot; a person found there that overlaps no known detection is added, and the tracker runs again.
  It finds players half behind others and people lying on the grass that the whole-frame pass missed (Arsenal clips: 12 to 16 more boxes from about 100 hidden spots, no phantoms), at about 10 to 13 s per tracking on the Mac.
- **Joins (re-identification).** A track that starts within 5 seconds after another ended, in the same shot, on the same team (a first team vote, and a median torso colour within CIELAB distance 35 when both are known), and within 1.5 m + 3 m per second of where the first one would have moved, continues the first one: it keeps the FIRST id, and the gap is filled with predicted samples on a straight line on the pitch.
  Where the first one would have moved depends on how they were lost.
  Someone hidden inside the picture (both boxes stand clear of its left, right and bottom edges) keeps running: the speed of their last 15 located samples is carried on for up to 2 seconds.
  They may also have stopped on the way, so the distance is measured to the nearest point between that spot and the one the rule below gives.
  Someone who left the picture, or comes in from its edge, is carried on for only 0.5 seconds at the speed of their last 5 samples: whoever comes in next is often a team-mate.
  No join is made when another track that was there at the same time fits nearly as well (within 15% of the allowed distance).
- **Teams.** The median colour of the shirt (between shoulders and hips, grass pixels left out) per detection, then per track; tracks are split into two kit colours (k-means in CIELAB, longer tracks weigh more).
  `team-a` is the colour with more tracks.
  A kit far from both team colours is a referee or a goalkeeper: `keeper` when the track stays inside a penalty box, otherwise `referee`.
  Which team is the home side is **not** known: match `teams` colours to the clip's description and frames.

### Ball

```json
"ball": {
  "samples": [{ "f": 290, "image": [0.348, 0.451], "pitch": [9.8, 27.3], "score": 0.47, "source": "detected" }],
  "note": "Ball found in 580 of 1063 frames (55%), 117 more interpolated across gaps up to 12 frames. ..."
}
```

| Field | Meaning |
|---|---|
| `f` | Analysis frame index; at most one sample per frame, in frame order. |
| `image` | The ball's centre in the picture. |
| `pitch` | The ball's position on the pitch **assuming it is on the ground**: wrong while it is in the air (a lofted pass appears to run away from the camera). Null in uncalibrated frames. |
| `score` | The detector's confidence; 0 when interpolated. |
| `source` | `"detected"` or `"interpolated"` (a gap of up to 13 frames between two detections, filled along a straight line in the picture with the camera motion carried through, so a lofted ball is not forced onto the ground plane). |

Frames without a sample: the ball was not found there (hidden, blurred, out of the picture, or the detector missed it).
Where the ball is unknown it is simply not drawn.

How it is measured: the COCO detector's "sports ball" candidates (confidence 0.08 or more) on 480 px tiles enlarged to the model's 640 input (the ball is 4-10 px in broadcast frames and the upscale finds it markedly more often than unscaled 640 px tiles; no on-pitch filter is applied because a lofted ball's ground projection leaves the pitch). Candidates are then linked into one path by a beam search over camera-compensated constant-velocity transitions: a candidate extends a hypothesis if it lies within the growing speed gate around the prediction, earning its confidence minus a distance and per-skipped-frame cost; hypotheses may wait up to 12 frames and every candidate starts its own hypothesis, so the best-scoring chain wins rather than a set of non-overlapping tracklets.
It finds a ball rolling or passed along the grass well, and keeps a lofted ball over the stands that the old on-pitch filter and tracklet picker lost (measured on the two hand-checked clips: frame recall 0.46/0.62 -> 0.77/0.93, samples >12 px wrong 77/19 -> 7/2); it still misses the ball at players' feet, in heavy motion blur or against floodlights for stretches of up to half a second, which are interpolated.
The 3D scene may correct or add ball positions by hand.

## Reading it well

- Positions and speeds: trust `pitch` most on frames whose `camera` is `"anchor"` or `"lines"`; on `"motion"` frames far from an anchor allow several metres of drift.
- To check a stretch by eye, draw the pitch markings through `toImage` on its frames: where they sit on the painted lines, the positions are good.
- A player who leaves the picture and comes back usually comes back as a new track; so does every player after a cut.
- `role` is a vote over colours: two players of the same team in an unusual light can still disagree; check `roleConfidence`.
- Jersey numbers and names are not read: the tracking knows kits, not people.
