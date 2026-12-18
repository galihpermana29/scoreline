# Clip edit format (version 1)

A clip edit is the drawings, zoom, freezes, slow motion, trim and notes laid over one clip of the Clip library.
It is a JSON document, one per clip, stored next to the clip as `<clip id>.edit.json`.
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
| `GET /api/clips/<id>/frame?t=<seconds>&w=<pixels>` | A PNG of the clip's own picture at source time `t`, `w` pixels wide (64 to 1920, height follows the aspect ratio; leave `w` out for the clip's own size). No drawings. Use it to see where players are before placing drawings. (`&edit=1`, the frame with the drawings and camera applied, arrives with the render and answers 501 until then.) |
| `DELETE /api/clips/<id>` | Deletes the clip, its description and its clip edit. |

A good agent loop: list the clips, fetch frames at a few times, write the document, PUT it, read any 422 problems and fix exactly those paths, PUT again.

```bash
B=http://192.168.1.32:5188
ID=20261218-184450-ae4435388-e7d7
curl -s "$B/api/clips/$ID/edit"                                   # starter or saved document
curl -s -o frame-18.png "$B/api/clips/$ID/frame?t=18&w=1280"      # what the picture shows at 18 s
curl -s -X PUT -H 'content-type: application/json' --data-binary @edit.json "$B/api/clips/$ID/edit"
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

No other top-level field is allowed.
`pitch` is reserved for a later version (drawings lying flat on the pitch in perspective) and must be left out.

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

Effects outside the trim are ignored; a slow stretch crossing a trim edge is cut at that edge.

### Notes

```json
{ "t": 18, "text": "Mannheim 15 receives unpressed.", "tags": ["pressing trigger", "overload left"] }
```

| Field | Meaning |
|---|---|
| `t` | Source seconds. |
| `text` | Free text, up to 4000 characters. |
| `tags` | Up to 20 short labels (each 1 to 60 characters), for example `"pressing trigger"`, `"overload left"`. |

## Drawings (`items`)

Every drawing has these fields:

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Unique within the document: 1 to 40 letters, digits, `-` or `_`. |
| `kind` | string | One of the kinds below. |
| `from`, `to` | source seconds | When the drawing is on screen (`to` not before `from`). |
| `style` | object | See "Style". All seven fields are required. |
| `plane` | `"screen"` | Drawn flat on the picture. (`"pitch"` is reserved for a later version and rejected for now.) |
| `keyframes` | list | Where the drawing's points are over time. At least one; see "Keyframes". |
| `text` | string, optional | The words of a `tag` or `text` (required there), an optional short label on every other kind. Up to 500 characters. |

Some kinds take extra fields, listed with the kind.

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
| `arrow` | 2: start, end. Or 3: start, bend, end | An arrow with a head at the end. With 3 points it is curved and passes through the bend point. Convention: solid = pass or ball, dashed = player run. | |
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
{ "color": "#ffd60a", "width": 6, "dash": false, "fill": null, "fillOpacity": 0.3, "opacity": 1, "fade": 0.3 }
```

| Field | Meaning |
|---|---|
| `color` | The stroke (and label) colour, `#rrggbb`. |
| `width` | Line width, 1 to 40 pixels of a 720-high output. |
| `dash` | `true` for a dashed line (a run), `false` for solid (a pass). |
| `fill` | Fill colour `#rrggbb` for ellipses, rectangles, zones, closed chains and spotlight rings, or `null` for none. Zones and closed chains fill with `color` when `fill` is null; a spotlight ring with `fill` null gets a faint wash of `color`. |
| `fillOpacity` | Opacity of the fill alone, 0 to 1. Around 0.3 reads well on grass. |
| `opacity` | Opacity of the whole drawing, 0 to 1. |
| `fade` | Seconds of fade in after `from` and fade out before `to`, 0 to 5, measured in the edited video's own time. |

Football telestration habits that read well: yellow or white for the attacking team, red for threats and spaces, dashed for runs, solid for passes, fills around 30%.

## The output timeline

The edited video is built from the document by one rule set, the same in the editor's Preview and in the render (`shared/clip-timeline.ts`):

1. Only `trim.start` to `trim.end` plays.
2. Inside it, slow stretches play at their rate and freezes insert their hold.
3. The edited video's length is therefore `trim.end - trim.start`, plus every hold, plus the extra time of every slow stretch.

A drawing is on screen while the source time is between its `from` and `to`.
Its fades run in edited-video time, so:

- a drawing whose `from` equals a freeze's `at` fades in during that freeze, on the frozen picture;
- a drawing whose `to` equals a freeze's `at` stays through the whole freeze and fades out at its end.

That is how to show drawings "during a freeze": put the freeze at the moment, and start the drawings exactly there.

## How the picture is put together

For every frame of the edited video: the clip's picture cropped to the camera rectangle and scaled to the output size, then each magnifier's enlarged spot, then every drawing in document order.
The editor and the render use the same drawing code (`shared/clip-scene.ts`), so what the Preview shows is what the edited video shows.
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
