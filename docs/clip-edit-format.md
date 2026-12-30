# Clip edit format (version 1)

A clip edit is the drawings, zoom, freezes, slow motion, trim and notes laid over one clip of the Clip library.
It is a JSON document, one per clip, stored next to the clip as `<clip id>.edit.json`.
Rendering it produces the edited video, stored next to the clip as `<clip id>.edited.mp4`, or the 720p Draft video, `<clip id>.draft.mp4`.
The editor in the app reads and writes it, and an agent can write it directly over HTTP without ever opening the app.
This page is written for that agent: every field, its units, the rules the server checks, and a full example.

The server checks every document with one validator (`shared/clip-edit.ts`, `validateClipEdit`).
If this page and the validator ever disagree, the validator is right and this page needs fixing.

## The HTTP API

All routes live on the self-hosted server (for example `http://192.168.1.32:5188`).
There is no authentication: it is a single-user server on a private network.
`<id>` is the clip's package id, as listed by `GET /api/clips` (for example `20261218-184450-ae4435388-e7d7`).

| Request | Answer |
|---|---|
| `GET /api/clips` | Every clip, newest first: `{clips: [...], totalBytes}`. Each clip has `id`, `match`, `quality` (`width`, `height`, `fps`) and `clip.durationSeconds`. |
| `GET /api/clips/<id>/edit` | The clip's edit. When none was saved yet, a starter document (the whole clip, nothing drawn). The header `x-clip-edit` says `saved` or `starter`. 404 when the clip does not exist. |
| `PUT /api/clips/<id>/edit` | Validates and saves the whole document (it replaces the previous one). 200 with the saved document; 422 with `{message, problems: [{path, message}]}` when it is not valid; 400 when the body is not JSON; 413 above 4 MB. |
| `GET /api/clips/<id>/frame?t=<seconds>&w=<pixels>` | A PNG of the clip's own picture at source time `t`, `w` pixels wide (64 to 1920, height follows the aspect ratio; leave `w` out for the clip's own size). No drawings. Use it to see where players are before placing drawings. |
| `GET /api/clips/<id>/frame?edit=1&t=<seconds>` or `?edit=1&out=<seconds>` | The same PNG with the saved edit applied: camera, magnifiers and drawings, exactly as the render draws that frame. `t` picks a source time, `out` a time on the edited video (use `out` to see a moment inside a freeze or a slow stretch). `out` without `edit=1` answers 400. Use it to check a document before rendering. |
| `POST /api/clips/<id>/render` | Starts rendering the saved edit (the starter document when none is saved) into the edited video. 202 with the status; 409 with `{message, ...status}` while this clip is already rendering; 404 when the clip does not exist. |
| `GET /api/clips/<id>/render` | The render status (see "Rendering"). |
| `GET /api/clips/<id>/plan` | What each 3D moment and each edited video needs, and why (see "What a render needs"). |
| `GET /api/clips/<id>/edited` | The edited video (`video/mp4`). Single byte ranges are answered with 206, so players can seek. `?download=<name>` makes it an attachment under that name (sanitised; `<id> edited.mp4` when it is unusable). 404 when it was never rendered. |
| `DELETE /api/clips/<id>/edited` | Deletes the edited video only; the clip and its edit stay. 409 while a render of this clip runs, 404 when there is none. |
| `DELETE /api/clips/<id>` | Deletes the clip, its description, its clip edit, its edited video and its tracking (a running render or tracking of it is stopped first). |

A good agent loop: list the clips, fetch frames at a few times, write the document, PUT it, read any 422 problems and fix exactly those paths, PUT again.
Then check a few `frame?edit=1` moments, POST the render, poll its status until `done`, and fetch the edited video.

```bash
B=http://192.168.1.32:5188
ID=20261218-184450-ae4435388-e7d7
curl -s "$B/api/clips/$ID/edit"                                   # starter or saved document
curl -s -o frame-18.png "$B/api/clips/$ID/frame?t=18&w=1280"      # what the picture shows at 18 s
curl -s -X PUT -H 'content-type: application/json' --data-binary @edit.json "$B/api/clips/$ID/edit"
curl -s -o check.png "$B/api/clips/$ID/frame?edit=1&out=4.5"       # the edited video's picture at 4.5 s
curl -s -X POST "$B/api/clips/$ID/render"                         # 202 {"state":"running",...}
until curl -s "$B/api/clips/$ID/render" | grep -q '"state":"\(done\|failed\)"'; do sleep 1; done
curl -s -o edited.mp4 "$B/api/clips/$ID/edited"
```

A 422 answer names every problem at once, with a path into the document:

```json
{
  "message": "The clip edit is not valid.",
  "problems": [
    { "path": "items[2].keyframes[0].points[1][0]", "message": "must be between -0.5 and 1.5" },
    { "path": "items[4].style.width", "message": "must be between 1 and 40" },
    { "path": "time[2].from", "message": "overlaps the slow stretch time[1]" }
  ]
}
```

## Units

- **Time** is always **source seconds**: seconds into the clip as recorded, from 0 to the clip's `durationSeconds`.
  Never output seconds: the edited video's own timeline is derived from the document (see "The output timeline").
- **Positions** are **normalised to the clip's frame**: `[0, 0]` is the top-left corner, `[1, 1]` the bottom-right, `[0.5, 0.5]` the centre, whatever the clip's resolution.
  Points may go a little outside the frame (from -0.5 to 1.5), for example an arrow running off screen.
- **Sizes in pixels** (line `width`) are pixels of a **720-high** output; they scale with the output height, so a 6 stays a 6 at 720p and becomes 9 at 1080p.
- **Radii** (`radius` of a spotlight or magnifier) are **fractions of the frame width**.
- **Pitch positions** (only inside `pitch`) are **metres** on a 105 x 68 m pitch; see "The pitch".
- **Colours** are `#rrggbb`.

## The document

| Field | Type | Meaning |
|---|---|---|
| `version` | `1` | The format version. Always 1. |
| `clipId` | string | The clip's package id. Must match the `<id>` in the URL. |
| `trim` | `{start, end}` | The part of the clip that plays, in source seconds. `end` must be at least 0.5 s after `start`. The starter is the whole clip. |
| `camera` | list of camera keyframes | Zoom and pan. Empty = the whole frame throughout. |
| `time` | list of time effects | Freezes and slow stretches. |
| `items` | list of drawings | Everything drawn on the picture, back to front (later items are drawn on top). At most 400. |
| `notes` | list of notes | The analyst's intent, for the analysis agent. Not drawn on the video. |
| `pitch` | optional calibration | Where the pitch lies in the picture, so drawings can lie flat on the grass. Leave it out when nothing is drawn on the pitch. See "The pitch". |
| `pitches` | optional list of calibrations | More calibrations, each set at its own moment, for a camera that pans, zooms or cuts. Needs `pitch`. See "Several calibrations". |
| `format` | optional format | The ratio the edited video is cut to (16:9, 9:16, 1:1, 4:5) and how its crop frame moves. Left out (or `"ratio": "original"`): the clip's own frame. See "Format". |

No other top-level field is allowed.

### Camera keyframes

```json
{ "t": 23, "x": 0.35, "y": 0.3, "w": 0.6, "ease": "ease" }
```

| Field | Meaning |
|---|---|
| `t` | Source seconds. Keyframes must be in increasing time order. |
| `x`, `y` | The top-left corner of the visible rectangle, in frame units. |
| `w` | The rectangle's width in frame units, from 0.25 (4x zoom, the closest allowed) to 1 (the whole frame). Its height is also `w`, because the rectangle keeps the frame's aspect ratio. `x + w` and `y + w` must not pass 1. |
| `ease` | How the camera moves from this keyframe to the next: `"ease"` (smooth start and stop) or `"linear"`. |

Before the first keyframe the camera holds the first keyframe; after the last it holds the last.
To zoom in smoothly, add a whole-frame keyframe where the move starts and a zoomed one where it ends.
Drawings follow the picture through a zoom (they stay on the same players) but keep their line widths and text sizes on screen.

### Time effects

```json
{ "kind": "freeze", "at": 18, "hold": 2.5 }
{ "kind": "slow", "from": 23, "to": 25, "rate": 0.5 }
```

| Kind | Fields | Meaning |
|---|---|---|
| `freeze` | `at` (source s), `hold` (0.1 to 30 output seconds) | The picture stops at `at` for `hold` seconds, then play continues. Several freezes at the same time add up. Audio is silent during a freeze. |
| `slow` | `from`, `to` (source s, at least 0.1 apart), `rate` (`0.5` or `0.25`) | That stretch plays at `rate` speed, so it lasts `(to - from) / rate` seconds in the edited video. Slow stretches must not overlap each other. |
| `3d` | `from`, `to` (source s, 1 to 30 apart) | A 3D moment: that stretch becomes a 3D replay on a 3D pitch, told by the clip's 3D scene (`docs/clip-scene3d-format.md`). |

Effects outside the trim are ignored; a slow stretch crossing a trim edge is cut at that edge.

A 3D moment sets its own pace (its 3D scene's slow motion, freezes and replays), so no slow stretch or other 3D moment may overlap it: the save answers 422 naming the clashing entry (`time[1]`: "overlaps the 3D moment time[3]...").
Freezes may (ticket scl-45d.4):
- A freeze exactly at a 3D moment's `from` holds the footage first ("freeze into 3D"): the picture stops for its hold with its attached drawings, then the 3D fades in on that same frozen instant and flies to its analysis camera with the scene clock held there - the attached drawings stay on the 3D grass at full opacity the whole time - and leave as the 3D play starts running. A freeze exactly at `to` holds the footage after the 3D fades out.
- A freeze strictly inside a 3D moment holds the 3D play at its instant for its hold (as if the 3D scene's `pacing` had a freeze there), and its attached drawings show on the 3D grass during it. Where the 3D scene's `pacing` also has a freeze at that instant (within 0.0015 s), the clip edit's freeze wins: its hold, never the two added up (the pacing freeze's caption is kept).
Documents saved before this rule (which could not hold a freeze at or inside a 3D moment) load and render unchanged.
Drawings on screen inside a 3D moment are not drawn over the footage there: the 3D draws them on its grass instead, at the same pitch places and for the same times (see "The person's drawings in 3D" in `docs/clip-scene3d-format.md`).
A 3D moment crossing a trim edge is cut at that edge, and dropped when less than half a second of it is left.
A 3D moment without usable tracking (no frame inside it has a pitch camera, `docs/clip-tracking-format.md`) plays as footage as a whole, exactly as if it were not marked: freezes inside it hold the footage, and it keeps its sound, zoom, crop and drawings.
The mark and its story stay saved, and it plays in 3D once it is tracked.
Its tracking runs per moment: the editor's Track button (or `POST /api/clips/<id>/track` with `{from, to}`) measures the moment plus a second each side.

### Notes

```json
{ "t": 18, "text": "Mannheim 15 receives unpressed.", "tags": ["pressing trigger", "overload left"] }
```

| Field | Meaning |
|---|---|
| `t` | Source seconds. |
| `text` | Free text, up to 4000 characters. |
| `tags` | Up to 20 short labels (each 1 to 60 characters), for example `"pressing trigger"`, `"overload left"`. |

## Format

```json
{ "ratio": "9:16", "frame": "follow", "pins": [{ "t": 31.2, "x": 0.62, "y": 0.5 }], "keys": [] }
```

The edited video can be cut to a social ratio (ticket scl-7rb.21).
The crop frame lies inside the camera's view (the zoom of "Camera keyframes" still applies inside it), takes the view's full height (or its full width for a ratio wider than the clip), and moves along the clip.

| Field | Meaning |
|---|---|
| `ratio` | `"original"` (the clip's own frame), `"16:9"` (YouTube), `"9:16"` (Stories, Reels, TikTok, Shorts), `"1:1"` (square posts) or `"4:5"` (Instagram feed). |
| `frame` | `"follow"`: the frame follows the ball by itself, held by the person's `pins`. `"manual"`: the frame moves only between the person's `keys`. |
| `pins` | Follow ball's pins, in increasing time order: at `t` (source seconds) the frame is centred at `x`, `y` (frame units), and it eases back onto the ball's path over one second each side; two pins under two seconds apart glide straight from one to the other. At most 200. |
| `keys` | Manual's keys, in increasing time order: `t`, `x`, `y` as for pins, plus `move`, how the frame goes to the next key: `"ease"`, `"linear"` or `"cut"` (holds, then jumps to the next key at its time). Before the first key the frame holds it, after the last it holds the last. At most 200. |

Both lists are kept whichever `frame` is picked, so switching back finds them again.
Switching Follow ball to Manual in the editor starts the keys from the automatic path when there are none yet: a key at each end, then one where the keys' glide strays furthest from the path, at least 0.5 s from every other key, until the glide stays within 5% of the frame's width or there are 8 keys.
A centre that would put the frame past the view's edge is held at the edge.

The edited video's size: the short side is the clip's own height, so a 1080p clip gives 1920x1080 (16:9), 1080x1920 (9:16), 1080x1080 (1:1) and 1080x1350 (4:5).
The crop of a portrait ratio is narrower than that (a 9:16 crop of a 1080p clip is 608 pixels wide), so the render enlarges it 1.78x; the editor's Format picker says so whenever a ratio is enlarged.
Drawings and notes keep their picture positions, so they sit on the same players; their line widths and text sizes are the ones a 720-high landscape video would have on its short side, and notes shown on screen are placed inside the cropped frame.
A 3D moment is drawn natively at the crop's ratio: at its fades the 3D camera shows exactly the crop frame of the broadcast camera, so the cut lines up; during its own shots it shows the same-sized window from the middle of the 3D camera's picture, so each shot keeps its subject in the middle; between the two it glides with the camera's move in and out.

### Follow ball

The automatic path is computed from, in order of trust: the person's ball corrections in the 3D scene (a ball key's clicked point, a ball at a player's feet), then the 3D moments' tracking of the ball, then the ball pass over the whole clip (`docs/clip-ballpass-format.md`), then where those only filled the ball in.
A 3D moment's ball keys own the ball from its first key to its last, glided between in the picture, as they do for the 3D ball.
A short run of ball-pass sightings (under 0.5 s) that jumps away from the ball seen around it is dropped as a stray detection, and so is one wild sample between two that agree.
Gaps under a second are bridged; a longer gap (the ball out of the picture) holds the frame still, and over its last 0.8 s the frame glides to where the ball is seen again, so it never snaps there.
The frame then follows like a camera operator: it stays put while the ball (0.3 s ahead) is inside the middle third of the frame, then closes on it with limited speed and acceleration, and keeps the ball at least 7% of its size from its edge.
The editor and the render compute the same path from the same documents, on a 25 Hz grid.
A crop that spans the whole picture along one axis (the full height of a 9:16 crop) cannot move along it: a ball near the top or bottom of the picture stays there.
The ball pass finds any ball, so a spare ball resting by the touchline can hold the frame for as long as it is the only one seen; pin the frame there (or switch to Manual).


A drawing with `"plane": "pitch"` lies on the grass: a spotlight ring is a circle on the ground seen in perspective, a rectangle follows the pitch's own lines, a curved arrow bends along the ground.
For that the document needs a calibration: four points whose position is known both in the picture and on the pitch.
The editor does not ask for those four points: the person lines the drawn pitch up on the footage (drag to move it, scroll or pinch to zoom, camera controls and optional pins for the last pixels), and the editor stores four points that camera sees, plus the camera itself (see "The camera" below).
One calibration is one mapping, true for the frame it was set on; with a single calibration it is used for the whole clip, so calibrate on a moment where the markings are clearly visible and use pitch drawings around that moment.
When the camera pans, zooms or cuts, add more calibrations (see "Several calibrations").

```json
"pitch": {
  "preset": "custom",
  "at": 12,
  "points": [
    { "image": [0.1094, 0.5833], "pitch": [5.5, 43.16] },
    { "image": [0.4648, 0.4861], "pitch": [5.5, 24.84] },
    { "image": [0.6836, 0.5361], "pitch": [16.5, 26.69] },
    { "image": [0.0755, 0.7611], "pitch": [16.5, 54.16] }
  ]
}
```

- `image` is a position in the picture, in frame units like every other point (from -0.5 to 1.5, so a marking just off screen can still be used).
- `pitch` is the same spot on the pitch, in metres: `x` along the pitch's length from the left goal line (0 to 105), `y` across it from the far touchline (0 to 68). The validator accepts -20 to 125 and -20 to 88, so points on the run-off around the pitch are allowed.
- Exactly four points. Both the four image points and the four pitch points must form a convex shape, in the same order (going round the same way): a crossed or mirrored set is rejected with a problem at `pitch`.
- `preset` names which markings the points sit on. It is a hint for the editor's calibration tool; the server only uses the points.
- `at` is the source second whose frame the image points match. Optional on `pitch` (older documents have none); the editor sets it whenever the calibration changes, to the moment on screen.
- `camera` is optional: the camera the editor lined up (see "The camera"). Every reader of the document uses the four points alone.

| `preset` | The four pitch points, in order |
|---|---|
| `left-box` | The left penalty box: far goal-line corner (0, 13.84), far front corner (16.5, 13.84), near front corner (16.5, 54.16), near goal-line corner (0, 54.16). |
| `right-box` | The right penalty box: (105, 13.84), (88.5, 13.84), (88.5, 54.16), (105, 54.16). |
| `left-goal-area` | The left goal area: (0, 24.84), (5.5, 24.84), (5.5, 43.16), (0, 43.16). |
| `right-goal-area` | The right goal area: (105, 24.84), (99.5, 24.84), (99.5, 43.16), (105, 43.16). |
| `custom` | Any four points: where the preset's markings are not in view, pick four visible marking points (a box corner, where the D meets the box line, a goal-area corner) and give their metres. |
| `camera` | Four points the editor chose itself from the camera lined up on the footage: picture points towards the frame's corners (10% in, pulled inwards where the camera sees no pitch there) and the pitch spots under them. Any four points of one camera give the same mapping. |

### The camera

The editor's calibration tool works on a camera, not on points: every gesture moves a broadcast camera standing somewhere around the pitch, so whatever the person does, the drawn pitch stays a real, unmirrored pitch seen in perspective.
It keeps that camera beside the points, so the next edit continues from it exactly:

```json
"pitch": {
  "preset": "camera",
  "at": 17,
  "points": [ ... four points ... ],
  "camera": { "position": [43.126, 75.854, 6.73], "pan": -29.1439, "tilt": 8.5818, "roll": 0.6306, "fov": 16.7365, "aspect": 1.7778 }
}
```

| Field | Meaning | Allowed |
|---|---|---|
| `position` | Where the camera stands, in pitch metres: along the length, across the width (68 is the near touchline, so the main camera stands above 68), and its height above the grass. | -200 to 305, -200 to 268, 0.5 to 500 |
| `pan` | Degrees turned round the vertical: 0 looks across the pitch towards the far touchline, positive turns towards the right goal. | -180 to 180 |
| `tilt` | Degrees below the horizon it looks. | -30 to 90 |
| `roll` | Degrees turned round its line of sight. | -45 to 45 |
| `fov` | Vertical field of view in degrees (the editor shows it as a full-frame lens length: smaller angle, longer lens). | 1 to 120 |
| `aspect` | The picture's width over its height. | 0.25 to 5 |
| `offset` | Optional: the optical centre off the picture's middle, in picture heights (x right, y down). Only a camera recovered from an older four-point calibration has one. | -2 to 2 each |

Any other key is rejected with a problem at its path.
The points stay the truth: if the camera does not reproduce them (a hand edit, an older editor), the editor ignores it and recovers a camera from the points.
A calibration without `camera` (every one set before this field existed) opens exactly as stored; the editor recovers the camera that sees those four points, and only stores new points once the person moves the pitch.
Four points that no real camera could see (possible with hand-placed points) still draw as stored; the first move then starts from the centre-circle view.

Pitch drawings keep their points in the picture, like every other drawing: their shape is built on the ground through the camera of the frame on screen.
That camera is, in order: a calibration set on that very frame (its `at` within 0.02 s); else the tracking's measured camera of the frame (within 0.25 s), wherever a 3D moment's tracking covers it (the moment plus a second each side - the stretch the editor and the render both hold); else the calibration in force then (see "Several calibrations").
So on a frame the broadcast camera has panned to since the calibration, a rectangle still runs along that frame's own pitch lines, and the 3D lays the shape on the same players (`docs/clip-scene3d-format.md`, "The person's drawings in 3D").
What changes on the ground:

| `kind` | On the pitch |
|---|---|
| `arrow` | The body (straight or bent) follows the ground; the head keeps its on-screen size and points along the end of the path, so a far arrow stays readable. |
| `line`, `pen`, `zone` | Already straight on the ground; drawn as given. |
| `chain` | The links are drawn as given; the markers are circles lying on the ground. |
| `ellipse`, `rect` | The two points are opposite corners of a rectangle whose sides run along the pitch's length and width; the ellipse is the one inside that rectangle. |
| `spotlight` | The ring is a circle on the ground around the feet. `radius` is still a fraction of the frame width, measured at the feet: it is converted to metres there, so the ring keeps that width across and is flattened by the perspective. The beam and the dim stay upright on screen. |

Deleting the last calibration in the editor turns every pitch drawing and every arrow in the air back into a plain screen drawing; a document with either and no `pitch` is rejected.

### An arrow in the air

From the broadcast camera a line that rises and a line that bends away across the grass look the same, so a curved arrow over a lofted pass would swing sideways in the 3D.
`"air": {}` on an `arrow` says it is the first kind (ticket scl-hyt.8, `shared/clip-air.ts`): the tail and the tip stand on the grass, the ground under it is the straight line between them, and its height is a parabola along that line.
Without `air` an arrow lies on the grass as described above.

- `peak` (optional, 0.5 to 20): the highest point in metres.
  Left out, it follows the drawing: the height at which the path passes through the bend point, read through the camera of the first keyframe's frame, kept between 0.5 and 20 m.
  With no bend, or a bend that says no height (towards the camera, over an end of the arrow, or with the camera looking almost along it), it is 12% of the arrow's length, at least 1.5 and at most 6 m.
- One height holds for the whole arrow, also when its keyframes move it.
- It works for both planes and needs the document's `pitch`; `plane` changes nothing while the arrow is in the air.
- The footage and the 3D draw the same path, so nothing jumps in the cross-fade.
  In the 3D it is drawn over the players, with a soft shadow on the grass straight under it; the footage has no shadow.
- How curved it looks depends on the camera: from high above or from behind it is almost straight, and the shadow is what shows its height.

### Several calibrations

A broadcast camera pans, zooms and cuts, so one mapping is only true near the frame it was set on.
`pitches` holds more calibrations, each exactly like `pitch` and each with its own `at`:

```json
"pitch":   { "preset": "left-box", "at": 12, "points": [ ... ] },
"pitches": [
  { "preset": "left-box", "at": 19.5, "points": [ ... ] },
  { "preset": "custom",   "at": 31,   "points": [ ... ] }
]
```

- A drawing at source time `t` uses the calibration set at or before `t` that is latest; before the first one, the first one - unless the tracking measured that frame's camera (see above).
  A `pitch` without `at` counts as set at the clip's start.
- Every entry of `pitches` needs `at`, and no two calibrations may share a moment (rounded to the millisecond).
- At most 40 calibrations in all. `pitches` without `pitch` is rejected.
- A document with only `pitch` behaves exactly as before: one mapping for the whole clip.
- The tracking (`docs/clip-tracking-format.md`) uses every calibration as an anchor: it carries each one through its shot by the camera's own motion, so calibrate at least once per shot you want measured, and again where the view has moved far (a long pan from one box to the other).

In the editor, "Add a calibration here" (in the clip edit panel) adds one at the playhead, starting from the points of the calibration in use there, to be dragged onto the markings of that frame.

## Drawings (`items`)

Every drawing has these fields:

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Unique within the document: 1 to 40 letters, digits, `-` or `_`. |
| `kind` | string | One of the kinds below. |
| `from`, `to` | source seconds | When the drawing is on screen (`to` not before `from`). |
| `style` | object | See "Style". All seven fields are required. |
| `plane` | `"screen"` or `"pitch"` | `"screen"`: drawn flat on the picture. `"pitch"`: lies flat on the grass in perspective (needs the document's `pitch`; see "The pitch"). `tag`, `text` and `magnifier` always face the viewer and must stay `"screen"`. |
| `keyframes` | list | Where the drawing's points are over time. At least one; see "Keyframes". |
| `text` | string, optional | The words of a `tag` or `text` (required there), an optional short label on every other kind. Up to 500 characters. |
| `note` | string, optional | What the person means by this shape, up to 1000 characters: the director agent reads it as an instruction about this shape ("this is the winger's run, show his speed"). Every kind except `magnifier`. See "Notes on a shape". |
| `noteOnScreen` | boolean, optional | `true` shows `note` on screen as a label beside the shape. Left out or `false`: the note is for the agent only. Not on `magnifier`. |

Some kinds take extra fields, listed with the kind.

### Notes on a shape

A drawing's `note` says what the shape means, right where it is drawn (ticket scl-7rb.13).
"Ask the agent" lists every drawing inside the 3D moment with its note (`drawings.json` and `brief.md`), and the agent treats each note as an instruction about that shape and answers it in its summary.
The notes of the clip edit (`notes`) stay as they are.

With `noteOnScreen: true` the note also shows on screen: a dark chip with the shape's colour down its left edge, joined to the shape by a short leader, in the text font at 16 pixels of a 720-high output.
Its words wrap at 260 pixels a line and four lines at most (an ellipsis ends the last line when they go on); the line breaks typed in the note are kept.
On the footage it shows on every frame the shape shows, with the shape's own fade and opacity, beside the shape's end (an arrow's tip, a line's or chain's last point), under an area (rectangle, ellipse, zone, spotlight ring), under a tag's pointer, or under a text box.
It tries below right, below left, above right, above left, then each side (then the same six a longer leader away), and takes the first place inside the frame that keeps clear of the shape's end points, every label and the notes already placed; with no place clear the one covering the least label is pulled inside the frame, still off the end points where any place allows.
When the point it attaches to is off the picture (the camera zoomed or turned away), the note is not drawn.
Inside a 3D moment the same chip stands beside the shape on the grass, at the shape's label point (an arrow's tip, a line's end, an area's or a circle's middle, a tag's point), wherever the shape is carried into the 3D (see `docs/clip-scene3d-format.md`); a scene mark that replaces the drawing keeps its note.
An empty note or a note with `noteOnScreen` left out draws nothing extra.

### Keyframes

```json
{ "t": 15, "points": [[0.77, 0.815]], "ease": "ease" }
```

A keyframe places all of the drawing's points at source time `t`.
One keyframe means a still drawing.
With two or more, the points glide from one keyframe to the next (`ease`: `"ease"` or `"linear"`, used from this keyframe to the next), and hold the first keyframe before it and the last after it.
Keyframes must be in increasing time order, and every keyframe of a drawing must have the same number of points.
This is how a spotlight follows a player, or a defensive line shifts with the defence.

### Kinds and their points

| `kind` | Points per keyframe | What is drawn | Extra fields |
|---|---|---|---|
| `arrow` | 2: start, end. Or 3: start, bend, end | An arrow with a head at the end. With 3 points it is curved and passes through the bend point. Convention: solid = pass or ball, dashed = player run. | `air` (optional object): the arrow goes through the air instead of over the grass; see "An arrow in the air". |
| `line` | 2: the two ends | A straight line. | |
| `pen` | 2 to 2000 | A freehand stroke through the points. | |
| `chain` | 2 to 64 | A connected line: a marker on each point (one per player), joined in order. A formation line, a back four, a pressing line. | `closed` (optional boolean): join the last point back to the first and fill the shape (needs at least 3 points). |
| `ellipse` | 2: opposite corners of its box | An ellipse filling that box. | |
| `rect` | 2: opposite corners | A rectangle. | |
| `zone` | 3 to 64: the corners | A filled polygon (an area of the pitch, a space). | |
| `spotlight` | 1: the player's feet | A ring under the player's feet. | `radius` (0.005 to 0.5, default 0.035): the ring's half-width. `beam` (optional boolean): a beam of light rising above the ring. `dim` (0 to 0.85, default 0): how dark the rest of the frame gets. |
| `tag` | 1: the point it sits above | A name or number label with a small pointer down to the point. `text` required. | |
| `text` | 1: the box's centre. Or 2: centre, pointer target | A text callout box; with 2 points a pointer line runs to the target. `text` required; `\n` starts a new line. | |
| `magnifier` | 2: the spot to enlarge, the lens centre | A circular inset at the lens centre showing the spot enlarged, joined to a small circle around the spot. | `radius` (0.005 to 0.5, default 0.09): the lens's half-width. `zoom` (1.5 to 4, default 2): how much it enlarges. |

### Style

```json
{ "color": "#ffd60a", "width": 6, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0 }
```

| Field | Meaning |
|---|---|
| `color` | The stroke (and label) colour, `#rrggbb`. |
| `width` | Line width, 1 to 40 pixels of a 720-high output. |
| `dash` | `true` for a dashed line (a run), `false` for solid (a pass). |
| `fill` | Fill colour `#rrggbb` for ellipses, rectangles, zones, closed chains and spotlight rings, or `null` for none. Zones and closed chains fill with `color` when `fill` is null; a spotlight ring with `fill` null gets a faint wash of `color`. |
| `fillOpacity` | Opacity of the fill alone, 0 to 1. Around 0.3 reads well on grass. |
| `opacity` | Opacity of the whole drawing, 0 to 1. |
| `fade` | Seconds of fade in after `from` and fade out before `to`, 0 to 5, measured in the edited video's own time. New drawings get `0`: they appear and disappear instantly (ticket scl-45d.4); saved documents keep whatever they hold. Inside a 3D moment the same value fades the drawing on the 3D grass (in the scene's own seconds). |

Football telestration habits that read well: yellow or white for the attacking team, red for threats and spaces, dashed for runs, solid for passes, fills around 30%.

## The output timeline

The edited video is built from the document by one rule set, the same in the editor (whose one view plays the output timeline) and in the render (`shared/clip-timeline.ts`):

1. Only `trim.start` to `trim.end` plays.
2. Inside it, slow stretches play at their rate and freezes insert their hold.
3. Each 3D moment replaces its stretch with its beats (fade in, fly in, the 3D play with its own pacing, fly out, fade out; see "How a 3D moment plays" in `docs/clip-scene3d-format.md`), so it lasts `2 x fade + 2 x fly + (to - from)` plus its own slow motion, freezes (its pacing's and this document's freezes inside it) and replays.
4. The edited video's length is therefore `trim.end - trim.start`, plus every hold, plus the extra time of every slow stretch and every 3D moment.

During a 3D moment the drawings of this document are not drawn: the 3D scene tells that stretch.

A drawing is on screen while the source time is between its `from` and `to`.
Its fades run in edited-video time, so:

- a drawing whose `from` equals a freeze's `at` fades in during that freeze, on the frozen picture;
- a drawing whose `to` equals a freeze's `at` stays through the whole freeze and fades out at its end.

That is how to show drawings "during a freeze": put the freeze at the moment, and start the drawings exactly there.

A drawing whose `from` and `to` are both exactly a freeze's `at` is on screen for exactly that freeze: it appears as the picture stops and is gone as play resumes.
The editor calls such a drawing **attached** to the freeze, and needs no other field for it:

- a drawing made while the playhead stands on a freeze is attached to it (`from = to = at`, its keyframe at `at`);
- moving the freeze moves its attached drawings with it (`from`, `to` and every keyframe shift by the same amount), and changing the hold changes how long they show;
- "Detach" turns one into an ordinary drawing from the freeze's moment, on screen for as many seconds of play as the freeze held; "Attach" does the opposite;
- deleting a freeze detaches its drawings the same way, so they do not vanish;
- when several freezes share one moment, their holds add up and an attached drawing stays through all of them; moving one of them leaves the drawings with the others.

An agent writing the document directly gets the same result by setting `from` and `to` of a drawing to the freeze's `at`.

## Rendering

`POST /api/clips/<id>/render` turns the saved document into one of the clip's two edited videos, one render per clip at a time.
The choices belong to the request, not to this document or the 3D scene:

| Body field | Value | Meaning |
|---|---|---|
| `resolution` | `"full"` (default) or `"draft"` | `full` makes `<id>.edited.mp4` at the clip's own size (or its format's size, see "Format"). `draft` makes the Draft video `<id>.draft.mp4`, whose short side is 720: 1280x720, or 720x1280 for 9:16. |
| `fps3d` | `30` or `50` | How often every 3D moment is drawn at most. Left out: the rate that video was last made with, else 50 for full resolution and 30 for a draft. |

A draft is only offered when the full output is larger than 720p on its short side; asking for one otherwise answers 422, and an unknown value 400.
Each video has its own notes and is replaced only by a render of its own resolution; the clip and the other video are never touched.
Deleting the clip deletes both.
`GET /api/clips/<id>/render` answers one of:

| `state` | Other fields |
|---|---|
| `idle` | Nothing rendered yet and nothing running. |
| `running` | `resolution`, `progress` (0 to 1), `startedAt`. |
| `done` | The video rendered last: `resolution`, `renderedAt`, `sizeBytes`, `durationSeconds` (the edited video's length), `renderSeconds` (how long the render took; `durationSeconds` and `renderSeconds` are `null` when the render ran before the server last started), `stale` (`true` when something the video is drawn from changed after the render read it: render again to include the change), `changed` (what did: any of `edit`, `scene3d`, `tracking`, `ballPass`). |
| `failed` | `resolution`, `message` (ffmpeg's own words, for example a missing encoder), `finishedAt`. The previous edited video, if any, stays in place and is still served; the status goes back to `done` once a render succeeds. |

Every answer also carries `videos` (`{full, draft}`, each null or what `GET /api/clips` lists for it) and `options`, what the editor's render dialog offers: the `full` and `draft` sizes (`draft` null when there is none to make), the clip's `fps`, `choosesFps3d` (the clip runs above 30 fps and a moment plays in 3D, so the 3D rate changes something) and `last`, the resolution rendered last and the 3D rate of each video.
`last` is read from the videos' own notes, so nothing is stored apart and every browser opens on the same choices.

Out of date (`stale`) is decided by content, not by time: before a render reads anything it fingerprints the clip edit, and, when the edit has a 3D moment, the 3D scene and the tracking, and, when the frame follows the ball, the ball pass.
The fingerprints are stored in the edited video's notes (`inputs`, `docs/clip-edited-notes-format.md`), so a save made while the render runs counts as a change, and saving the same content again does not.
An edited video without them (rendered before they existed, or whose notes could not be written) is compared by file times.
`GET /api/clips` lists the two videos apart, `edited` and `draft`, each null or with its `sizeBytes`, `renderedAt`, `stale`, `changed`, `notes`, `format` (ratio and size), `fps` and `fps3d`, plus `rendering` (`{resolution, progress}` while a render runs, else `null`); the Clips screen lists the draft as its own item and marks an out-of-date video on its card and in its player, with a Render again button.

### What a render needs

`GET /api/clips/<id>/plan` answers what the editor's render dialog shows, judged by one planner on the server (`server/clip-plan.ts`) from the saved documents: `{moments, render, cameras}`.
Every step is `{state, reason}`: `ready`, `needed`, `optional` (worth running again, what is there still works) or `blocked` (cannot run without a pitch calibration).

- `moments`: each 3D moment in time order, with `from`, `to`, `shows` (`3d`, `footage` or `outside` the trim) and three steps.
  `calibration` is `needed` when no pitch calibration reaches the moment.
  `tracking` follows "When a moment needs tracking" in `docs/clip-tracking-format.md`.
  `direction` is `needed` without a story, which is anything in the scene entry a person does not set in the editor (its range, look, players, shots, identities, ball, overlays and grass).
  It is `optional` when the notes or drawings changed since the agent ran, or when the story does not cover the whole moment.
  `missing` lists the players its story names that the tracking does not have ("Missing players" in `docs/clip-scene3d-format.md`).
- `render`: `full` and `draft` (null without a draft), each with a step for a 3D rate of `30` and of `50`.
  A render is needed when the video was never made, is out of date, was drawn at another 3D rate, or when a moment above still needs a step.
- `cameras`: the stretches with a measured pitch camera, which decide what plays in 3D.

A render never waits for these steps: it draws the clip as it is.
The editor's button starts a run instead, which does them first.

### The run

`POST /api/clips/<id>/run` does the ticked steps one after the other, without anyone waiting beside it (`server/clip-run.ts`): Track and the director agent for each moment in time order, then one render.

```json
{ "moments": [{ "from": 31.4, "to": 34.4, "track": true, "direct": true }], "render": { "resolution": "draft", "fps3d": 30 }, "where": "mac" }
```

`moments` names 3D moments of the saved clip edit, `render` is `null` to leave the video out, and `where` (`server` or `mac`) is where every Track of the run runs.
It does exactly these steps and never adds one.
It answers 202 with `{run}`, 409 while anything else works on the clip, 422 when the request does not fit the saved clip, and 503 without the Mac or the agent it needs.
While it goes, a manual Track, Ask the agent, a render and a second Start on that clip answer 409; saving the clip edit and the 3D scene stays open.
Track and the agent each run for one clip at a time: a run waits for another clip's and says so in the step's `stage`.

`GET /api/clips/<id>/run` answers `{run}`, the clip's run or its last ended one (null without): `state` (`running`, `done`, `failed`, `stopped` or `interrupted`), `message` (why it ended early), and `steps`, each with its `kind`, `moment`, `state`, `progress`, `stage`, `note` and `warning`.
`DELETE` stops it: it reads as `stopping` until the active step's process is gone.

- **Snapshot.** Start copies the clip's documents into `<library>/.runs/<run id>/`, with the video linked in, and every step reads that.
  Edits made during the run are not in its video; the video carries the snapshot's fingerprints, so they show as changes afterwards.
- **Agent.** It works on `/api/runs/<run id>/api/clips/<id>/...`, the same routes over the snapshot, and never reaches the live clip. Those answer 410 once the run is over.
- **Results** are saved to the live clip after each step: the tracking as it is, the video moved into place, and the agent's story merged with what the person changed since Start.
  The merge goes by fixed groups: camera (`shots`, `camera`, `shotsBy`), ball (`corrections.ball`, `ballWith`, `ballAir`, `ballBy`), `identities`, `look`, `players`, `grass` and `overlays`.
  A group the person changed keeps their value whole; everything else is the agent's.
  A story that does not validate after the merge, or whose moment was deleted, is not saved, and the step carries a `warning`.
- **No camera found.** When Track finds no pitch camera in a moment, its agent is skipped, the moment plays as footage, and the run goes on.
- **Ending early.** Any failure ends the run. Finished steps stay saved, no video is replaced, and a result that arrives later is dropped.
  There is no resume: the next press plans again from the saved documents.
  A snapshot found at start-up is a run the server was stopped in: it reads as `interrupted` and the snapshot is removed.
- Deleting the clip stops its run first.

The edited video is H.264 (yuv420p, BT.709 tags for HD clips) at the size above and always at the clip's own frame rate, with AAC sound, and its length is exactly the output timeline's.
Frames are drawn by the same scene code as the editor (`shared/clip-scene.ts`) and rasterised on the server; the font is the same Barlow SemiBold.
A 42-second 720p60 clip with every kind of drawing renders in about 30 seconds on an Apple M4.

3D moments are drawn by the app's own 3D page (`/scene3d.html`, the same drawing as the editor's stage) in headless Chromium, one frame at a time, and stitched into the same encode: the 3D picture replaces the footage, cross-fades over it at the moment's edges, and gets the moment's footage pasted into its inset.
The Chromium is the newest one Playwright cached (`~/Library/Caches/ms-playwright` or `~/.cache/ms-playwright`, or `PLAYWRIGHT_BROWSERS_PATH`); `SCORELINE_CHROMIUM` names another executable.
It draws with SwiftShader (software WebGL), so the same document renders the same frames every time.
The request's `fps3d` caps how often the browser draws the 3D picture, one rate for every 3D moment.
The edited video still keeps the clip's own frame rate: at 30 a drawn 3D frame is held across the extra output frames (at a 50 fps source the hold cadence is 2,2,1), while at 50 every output frame up to 50 gets its own 3D draw.
On a clip of 30 fps or less it changes nothing.
Scenes saved before this choice may still hold a per-moment `renderFps`; it stays valid and nothing reads it.
A render with no 3D moment never starts a browser.

A draft is composed at 720p from the start: the footage, the drawings and the 3D page are all drawn at the draft's size, never scaled down from a finished full-size picture.
The footage is decoded no larger than the draft can show, except with a magnifier, which needs the clip's own pixels.

Every render also writes the edited video's notes, `<id>.edited.json`, beside it: every drawing with its note, the free-standing notes, freezes, slow stretches, zoom keys and each 3D moment (its camera, story and the director agent's summary), all timed in seconds of the edited video and marked as made by the person or the agent.
They are built from the exact documents the render drew, renamed into place with the video, and deleted with it; the Clips screen saves the video alone or the video plus notes as one zip.
The format is `docs/clip-edited-notes-format.md`.

The sound follows the picture:

- normal stretches keep the clip's sound;
- freezes are silent for their hold;
- 3D moments are silent for their whole length;
- slow stretches keep their sound, slowed with the pitch kept (`atempo`), so voices sound slow, not deep;
- a clip without sound gives a silent sound track of the right length.

## How the picture is put together

For every frame of the edited video: the clip's picture cropped to the camera rectangle (with a cropped format, to its crop frame inside it) and scaled to the output size, then each magnifier's enlarged spot, then every drawing in document order.
The editor and the render use the same drawing code (`shared/clip-scene.ts`), so what the editor shows is what the edited video shows.
All text uses one font shipped with the app (Barlow SemiBold, `public/font/clip-edit/`).

## A full example

One of each drawing kind, a camera move, a freeze, a slow stretch and a note, on a real 42.5-second clip.
The drawings appear at 18 s, exactly at the freeze, so they fade in on the frozen picture; the spotlight and the tag follow player 15 from 15 s to 19 s; the camera zooms in from 20 s to 23 s; 23 s to 25 s plays at half speed; the video runs from 12 s to 30 s of the clip.

```json
{
  "version": 1,
  "clipId": "20261218-184450-ae4435388-e7d7",
  "trim": { "start": 12, "end": 30 },
  "camera": [
    { "t": 20, "x": 0, "y": 0, "w": 1, "ease": "ease" },
    { "t": 23, "x": 0.35, "y": 0.3, "w": 0.6, "ease": "ease" }
  ],
  "time": [
    { "kind": "freeze", "at": 18, "hold": 2.5 },
    { "kind": "slow", "from": 23, "to": 25, "rate": 0.5 }
  ],
  "items": [
    {
      "id": "spot-15", "kind": "spotlight", "from": 15, "to": 24, "plane": "screen",
      "style": { "color": "#ffffff", "width": 5, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 },
      "radius": 0.035, "beam": true, "dim": 0.35,
      "keyframes": [
        { "t": 15, "points": [[0.77, 0.815]], "ease": "ease" },
        { "t": 19, "points": [[0.72, 0.78]], "ease": "ease" }
      ]
    },
    {
      "id": "tag-15", "kind": "tag", "from": 15, "to": 24, "plane": "screen", "text": "15",
      "style": { "color": "#ffd60a", "width": 4, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 },
      "keyframes": [
        { "t": 15, "points": [[0.77, 0.62]], "ease": "ease" },
        { "t": 19, "points": [[0.72, 0.6]], "ease": "ease" }
      ]
    },
    {
      "id": "pass", "kind": "arrow", "from": 18, "to": 22, "plane": "screen",
      "style": { "color": "#ffd60a", "width": 6, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.4 },
      "keyframes": [{ "t": 18, "points": [[0.75, 0.78], [0.43, 0.57]], "ease": "ease" }]
    },
    {
      "id": "run", "kind": "arrow", "from": 18, "to": 22, "plane": "screen", "text": "run",
      "style": { "color": "#ffd60a", "width": 6, "dash": true, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.4 },
      "keyframes": [{ "t": 18, "points": [[0.17, 0.74], [0.22, 0.55], [0.33, 0.44]], "ease": "ease" }]
    },
    {
      "id": "offside-line", "kind": "line", "from": 18, "to": 22, "plane": "screen",
      "style": { "color": "#ffffff", "width": 3, "dash": true, "fill": null, "fillOpacity": 0.3, "opacity": 0.9, "fade": 0.3 },
      "keyframes": [{ "t": 18, "points": [[0.03, 0.63], [0.6, 0.6]], "ease": "ease" }]
    },
    {
      "id": "dribble", "kind": "pen", "from": 18, "to": 22, "plane": "screen",
      "style": { "color": "#bf5af2", "width": 5, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 },
      "keyframes": [{ "t": 18, "points": [[0.84, 0.9], [0.86, 0.86], [0.83, 0.83], [0.86, 0.79], [0.83, 0.76]], "ease": "ease" }]
    },
    {
      "id": "back-line", "kind": "chain", "from": 18, "to": 22, "plane": "screen", "text": "back line",
      "style": { "color": "#ffffff", "width": 4, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 },
      "keyframes": [{ "t": 18, "points": [[0.055, 0.62], [0.27, 0.6], [0.365, 0.45], [0.555, 0.6]], "ease": "ease" }]
    },
    {
      "id": "press-unit", "kind": "chain", "from": 18, "to": 22, "plane": "screen", "closed": true,
      "style": { "color": "#0a84ff", "width": 3, "dash": false, "fill": "#0a84ff", "fillOpacity": 0.25, "opacity": 1, "fade": 0.3 },
      "keyframes": [{ "t": 18, "points": [[0.38, 0.5], [0.42, 0.57], [0.4, 0.37]], "ease": "ease" }]
    },
    {
      "id": "pair", "kind": "ellipse", "from": 18, "to": 22, "plane": "screen",
      "style": { "color": "#ffffff", "width": 3, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 },
      "keyframes": [{ "t": 18, "points": [[0.33, 0.28], [0.43, 0.42]], "ease": "ease" }]
    },
    {
      "id": "box", "kind": "rect", "from": 18, "to": 22, "plane": "screen",
      "style": { "color": "#30d158", "width": 3, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 },
      "keyframes": [{ "t": 18, "points": [[0.53, 0.22], [0.68, 0.37]], "ease": "ease" }]
    },
    {
      "id": "space", "kind": "zone", "from": 18, "to": 22, "plane": "screen", "text": "space",
      "style": { "color": "#ff453a", "width": 3, "dash": false, "fill": "#ff453a", "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 },
      "keyframes": [{ "t": 18, "points": [[0.45, 0.66], [0.64, 0.66], [0.68, 0.82], [0.42, 0.82]], "ease": "ease" }]
    },
    {
      "id": "callout", "kind": "text", "from": 18, "to": 22, "plane": "screen", "text": "Back line steps up together\nbut leaves the half-space",
      "style": { "color": "#ffd60a", "width": 4, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 },
      "keyframes": [{ "t": 18, "points": [[0.27, 0.12], [0.27, 0.58]], "ease": "ease" }]
    },
    {
      "id": "lens", "kind": "magnifier", "from": 18, "to": 22, "plane": "screen", "radius": 0.08, "zoom": 2.5,
      "style": { "color": "#ffffff", "width": 4, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 },
      "keyframes": [{ "t": 18, "points": [[0.77, 0.75], [0.9, 0.4]], "ease": "ease" }]
    }
  ],
  "notes": [
    { "t": 18, "text": "Mannheim 15 receives unpressed; the Köln back line holds its shape but leaves the half-space behind it.", "tags": ["pressing trigger", "overload left"] }
  ]
}
```
