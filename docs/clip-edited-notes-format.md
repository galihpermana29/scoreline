# The edited video's notes (`<id>.edited.json`)

Every render of a clip edit writes, next to the edited video `<id>.edited.mp4`, a JSON document that says what is in that video.
It is for whoever works on the downloaded video later, usually another agent: every drawing with its note, the free-standing notes, the freezes, slow stretches and zoom keys, and each 3D moment with its camera, its story and the director agent's summary.

The notes are built by the render itself (`shared/clip-edited-notes.ts`, called from `server/clip-render.ts`) from the exact clip edit, 3D scene and tracking that render drew.
So they always describe their own video: editing after a render does not touch them, and the next render at that resolution replaces the video and its notes.
Deleting the edited video or the clip deletes the notes too.
The Draft video `<id>.draft.mp4` has notes of its own, `<id>.draft.json`, in the same format; everything below holds for both, and its routes have `draft` for `edited`.

## Getting them

| Route | What |
|---|---|
| `GET /api/clips/<id>/edited/notes` | The JSON alone (`?download=<name>` as an attachment `<name>.json`). 404 when the edited video has no notes. |
| `GET /api/clips/<id>/edited/zip?download=<name>` | One store-only `.zip` (attachment `<name>.zip`) holding `<name>.mp4` (the edited video) and `<name>.json` (the notes). 404 without notes. |
| `GET /api/clips` | Each clip's `edited.notes` says whether its edited video has notes. |

The Clips screen offers both as "Video" and "Video + notes" while it shows an edited video that has notes; an edited video rendered before notes existed shows the single "Save" until it is rendered again.

How the pair lands on disk: the render writes both as hidden part files, renames the video into place, then the notes.
The notes carry the video's size (`video.sizeBytes`), and the library only offers notes whose size matches the edited video on disk, so a render that died between the two renames never serves notes for the wrong video.

## Conventions

- `t`, `from`, `to`: seconds of the EDITED VIDEO, from 0.
  A span runs from the time of the first frame that shows it to the end of the last frame that shows it (that end is exclusive: grab a frame at `from`, not at `to`).
- `source`: the same instant or stretch in seconds of the original clip (what the clip edit and the 3D scene are written in).
  Times are mapped by the render's own timeline (`shared/clip-timeline.ts`): trim, freezes, slow motion and 3D moments.
  An instant outside the trimmed part is not in the video: its `t` is `null`.
- Picture points: `[x, y]`, 0..1 of the edited video's frame, x from the left, y from the top, with the edit's zoom (camera keys) and a cropped format's crop frame applied.
- 3D points: pitch metres on a 105 x 68 pitch, x from the left goal line, y from the far touchline (`docs/clip-scene3d-format.md`).
- `author`: who made the item.
  `person` = set in the editor (the clip edit, or a person's pick in a 3D moment: Look, Players, the Camera POV lane, "Use this angle", Ball mode);
  `agent` = written by the director agent ("Ask the agent");
  `default` = nobody set it, the render used its default.
- Nothing is invented: every item comes from the documents; only the times and visibility are derived, by the render's own rules.

## The document

```json
{
  "version": 2,
  "about": "...",
  "video": { "file": "<id>.edited.mp4", "resolution": "full", "sizeBytes": 0, "durationSeconds": 23.479, "width": 1920, "height": 1080, "fps": 50, "fps3d": 50, "renderedAt": "..." },
  "clip": { "id": "...", "title": "Saka's run in behind", "match": { "home": "Arsenal", "away": "Manchester United", "sport": "Football", "competition": "Premier League" }, "channel": "...", "recorded": { "from": "...", "to": "..." }, "durationSeconds": 43.42 },
  "inputs": { "edit": "9f2c...", "scene3d": "51ab...", "tracking": "c07d...", "ballPass": null },
  "trim": { "source": { "from": 22.1, "to": 41.9 } },
  "notes": [],
  "drawings": [],
  "freezes": [],
  "slow": [],
  "camera": [],
  "moments3d": []
}
```

`clip.title` is the person's own name for the clip (ticket scl-7rb.23, the Clips screen's Rename), or null when they gave none; it is the title the clip had when the video was rendered.

`inputs` (ticket scl-7rb.24) are fingerprints of the documents the render read, `null` for one this edit does not use.
They say nothing about the match: the Clip library compares them with the documents as they are now to know that the video is out of date.

`video.resolution` is `"full"` or `"draft"` (the 720p Draft video).
Three separate values say what the video is made of: `width` and `height` are its output size, `fps` is its frame rate (always the clip's own), and `fps3d` is how often its 3D moments were drawn (below `fps`, a 3D frame is held across the extra output frames), or null when it plays no 3D moment.

`video.file` is the name the render gave the video; a downloaded zip renames both files to a readable name, and `file` keeps the library name.

`video.format` (ticket scl-7rb.21) is the frame the video was cut to: `{ratio, use, frame, upscale}`.
`ratio` is `"original"`, `"16:9"`, `"9:16"`, `"1:1"` or `"4:5"`; `use` says where that ratio is posted; `frame` is `"follow"` (the crop frame followed the ball) or `"manual"` (it moved between the person's keys), `null` for the original frame; `upscale` is how much the render enlarged the crop (1 = not at all, below 1 = made smaller, as in most drafts).
With a cropped format, picture points are 0..1 of the cropped video, so a point outside 0..1 lies outside its frame.

### `notes`: the free-standing notes

`{author, t, source, text, tags}` in time order: the clip edit's notes (the editor's notes lane), each at the first moment of the video showing its source time.

### `drawings`: every shape the person drew

One entry per clip-edit drawing, in document order (later ones are drawn on top):

- `id`, `kind` (`arrow`, `line`, `pen`, `chain`, `ellipse`, `rect`, `zone`, `spotlight`, `tag`, `text`, `magnifier`), `colour`, `plane` (`screen` or `pitch`), `text` (a tag's or text's words, or a shape's label), `source` (`{from, to}`, its window in clip seconds).
- `air` (only on an arrow in the air): `{peak, author}`, its highest point in metres; `author` is `person` when they set the height and `default` when it follows the drawn bend.
- `note`: the person's note on the shape (their instruction about it to the director agent), or null; `noteOnScreen`: whether the video also shows it as a label beside the shape.
- `footage`: each stretch it is drawn on the footage, `{from, to, points}`, where `points` lists its picture points at the stretch's first frame, at each of its keyframes inside the stretch and at its last frame: `{t, source, points}`.
  These are the drawing's own control points (for a pitch-plane shape, the points the person placed; the video draws the perspective shape through them).
  A drawing inside a 3D moment shows on the footage only during the cross-fades.
- `threeD`: for each 3D moment its window overlaps, either `{moment, shown: true, from, to, pitch}` - a stretch it is drawn on the 3D pitch, with `pitch` its points in metres per keyframe (`{t, source, points}`); the 3D camera may frame only part of it, or none while it looks elsewhere (a screen-plane curved arrow's `points` is its sampled curve, not only its three control points; an arrow in the air has only its tail and tip) - or `{moment, shown: false, reason}`: the 3D scene hides it (`hideDrawings`), or it could not be carried onto the grass (off the pitch in the picture, a magnifier, no calibration).

An empty `footage` and `threeD` means the drawing is not in the video (outside the trim).

### `freezes`, `slow`, `camera`: the clip edit's time and zoom

- `freezes`: `{author, source, hold, from, to, inside3d}`.
  A freeze on the footage holds the picture from `from` to `to`.
  `inside3d` is the index of the 3D moment it is inside (it then holds the 3D play at that instant; several freezes at one instant hold together, and `from`/`to` is their shared hold), or null.
- `slow`: `{author, rate, source, from, to}`: the stretch plays at `rate` (0.5 = twice as long).
- `camera`: the zoom keys, `{author, t, source, x, y, w, ease}`: the visible rectangle (top-left and width, frame units of the source) at that time.

### `moments3d`: each 3D moment

A 3D moment that played as footage (no usable tracking) has no entry: its stretch is described like any other footage.
One entry per 3D moment the video plays, in time order (`index` is the order; `drawings[].threeD[].moment` points here):

- `author` (`person`: the moment itself is the person's), `from`, `to` (where the 3D plays in the video, cross-fades included), `source` (its stretch of the clip).
- `entry`: the stretch of the 3D scene entry that was drawn (`{from, to}` source seconds), or null when the moment has no entry and played with defaults.
- `tracked`: whether the clip's tracking covered it (without it the 3D pitch has no players).
- `directedByAgent`: whether the entry holds anything the director agent wrote.
- `look`, `players`: `{value, author}` - `grey` / `grass` / `studio` and `solid` / `stick`; the agent never sets them, so they are the person's or the default.
  `grass`: a person's grass override, or null.
- `beats`: the moment's pacing in the video: `fade-in`, `fly-in`, `play` (`source` stretch, `rate`, `replay`), `hold` (a freeze, `source` instant), `fly-out`, `fade-out`, each with `from`, `to` and the caption `label` the 3D shows.
- `camera`:
  - `shots`: the camera shots, each with its `author` (`person` for the Camera POV lane's shots and every `custom` angle, else `agent`), the scene's own fields (`shot`, `target`, `goal`, `transition`, `duration`, `degrees`, `view`), `t` (the first moment the 3D reaches its time), `source`, and `move` (`{kind, from, to}`: when the camera moves to it; null for the opening shot, which the `fly-in` beat reaches).
  - `keys`: raw camera keys of an older entry (agent), each with `t`, `times`, `source`.
  - `transition`: the entry's fade and fly overrides (agent), or null.
  - `default`: set when the moment has no shots or keys (the 3D holds the broadcast camera's angle).
- `title`, `header`: always null since the 3D stopped drawing the agent's words (ticket scl-7rb.18, `docs/clip-scene3d-format.md` "Words in the 3D"): the 3D shows its own default captions. `panel` and `inset`: `{value, author}` (the info card and the footage inset).
- `overlays`: `{ballTrail, playerTrails, annotations}` booleans: which optional 3D overlays were switched on for this moment (all false when left out); the agent's rings, measurements and marks only drew when `annotations` was true, tracked run lines when `playerTrails` was true, and the ball trail when `ballTrail` was true.
- `teams`, `identities`: who is who (agent): team names and kit colours, track ids with shirt numbers and labels. An identity may carry `from`/`to` source seconds when a track changes player part way through the moment.
- `events`: `{author, kind, by, to, label, tone, foot, t, times, source}`: `t` is the first moment the 3D reaches it, `times` every one (a replay shows it again).
- `callouts`: always empty (no name chips are drawn, ticket scl-7rb.18).
- `rings`, `measurements`, `metrics`, `marks`: the scene's items with their own fields; `from` and `to` are where they show in the video (while the 3D is on screen and its clock is inside their stretch), `shows` the stretches one by one (a replay shows them again), `source` their stretch in clip seconds.
  Their words are data, not on screen: a mark's `text`, a measurement's or a metric's `label` and an event's or identity's `label` are never drawn (a distance or speed shows its measured number, a metric only its number on the info card). Rings, measurements and marks are listed even when `overlays.annotations` was false and they were not drawn (run measurements follow `overlays.playerTrails`).
  Track ids refer to the clip's tracking (`<id>.tracking.json`), which does not travel with the zip; `identities` names the ones that matter.
- `pacing`: the scene's own slow stretches, freezes and replays: `{author, kind, rate | hold, source, label, from, to, shows}`.
- `hideDrawings`: the clip-edit drawings the agent left out of this moment (`{author, ids}`), or null; `corrections`: the agent's track `merge`s and `hide`s, or null.
- `ball`: the ball corrections: `keys` (`{author, at, image?, air?, t, times, source}`, `at` in pitch metres, `air: true` for a ball clicked in flight), `withPlayer` (`{author, with, from, to, shows, source}`: the ball at that track's feet), `inAir` (`{author, peak?, from, to, shows, source}`); `author` is `person` when a person set them in Ball mode.
- `summary`: `{author: "agent", text}`, the director agent's closing words for this moment - what it did, what it decided against, and its answers to the person's notes - or null when no agent run left one (scenes directed before the summary was kept have none).

## Version

`version` is 2.
Version 1 had a `renderFps` on each 3D moment and no `video.resolution` or `video.fps3d`.
A change that renames or removes a field raises it; new fields may appear without a version change.
