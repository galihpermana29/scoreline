# Clip 3D scene format (version 1)

A clip's 3D scene tells the story of each 3D moment of its clip edit on a 3D pitch: who is who, what happens, and what the viewer should look at.
It is a JSON document, one per clip, stored next to the clip as `<clip id>.scene3d.json`.
This page is written for the agent that writes it (the "director"): every field, its units, and how each one shows up in the picture.

The types and the validator live in `shared/clip-scene3d.ts` (`Scene3d`, `validateScene3d`).
If this page and that file ever disagree, the file is right and this page needs fixing.

## Where it fits

1. The clip edit (`docs/clip-edit-format.md`) marks a stretch of the clip as a 3D moment: `{"kind": "3d", "from": 19, "to": 22.4}` in its `time` list.
2. The tracking (`docs/clip-tracking-format.md`) measures that stretch: people, skeletons, teams, the ball and the camera.
3. This document says what the moment means: who is who, events, rings, measurements, marks, the camera path and the pacing.
4. The editor's stage, the 3D viewer (`/clips/<id>/3d`) and the edited-video render draw the moment from those three with the same code (`src/scene3d/`), so they cannot disagree.

A 3D moment without an entry here still plays: every tracked person as a solid player in their measured kit colour, the ball with its trail, a still default analysis camera with the moves in and out.
The person's drawings inside the moment are drawn on the 3D grass too, with or without an entry (see "The person's drawings in 3D" below).

## Words in the 3D

The only words a 3D moment shows are the person's own (ticket scl-7rb.18): the notes they set to show on screen on their shapes, and the tag and text shapes they drew.
Nothing written in a scene entry is drawn as words: no name chips (`callouts`), no names or numbers beside the heads, no words on marks (`text`; a `label` mark draws nothing), no measurement `label`, no metric `label`, no event log, no pacing `label`, and no `title` or `header` of the entry's own (the strip shows its default "3D REPLAY · SAME MOMENT" and the measured stats).
What still shows is measured, not written: a `distance` or `speed` measurement's live number ("7.3 m", "24 km/h"), a metric's number on the info card when `panel` is on, and the shirt number on a solid player's back (part of the kit).
A mark that replaces one of the person's drawings (`drawing`) carries that drawing's own words and its on-screen note, so the person's words survive the refinement.
The fields stay valid in a saved document and keep their meaning as data (the editor picks players by their identity `label`; the edited video's notes list events with their labels), so older entries load and render unchanged except for their words.
The director agent writes none of them: `PUT .../scene3d/moment` (its save) refuses an entry with a `title`, a `header`, any `callouts`, a `label` mark, a mark's `text`, or a `label` on a measurement, a metric or a pace, naming each by path ("must be left out; the 3D carries no words from the agent ...").
Identity and event labels stay allowed there: they are data, never drawn.

## The HTTP API

| Request | Answer |
|---|---|
| `GET /api/clips/<id>/scene3d` | The document. A clip without one answers an empty document (`moments: []`) with the header `x-scene3d: empty`; a saved one carries `x-scene3d: saved`. 404 when the clip does not exist. |
| `PUT /api/clips/<id>/scene3d` | Saves the document. 200 with the saved document, or 422 with `{message, problems: [{path, message}]}` naming every problem (`moments[0].rings[2].track`: "must be a track id"). Nothing is saved while any problem remains. With `if-match: <the etag of the GET>` it saves only over that version, and answers 412 when someone saved in between. |
| `PUT /api/clips/<id>/scene3d/moment` | Saves ONE moment entry (the body is the entry itself): every saved entry overlapping it is replaced, the others are kept. 200 with the whole saved document; 422 with problems whose paths name fields of the entry (`rings[2].track`). The director agent writes through this. |
| `POST /api/clips/<id>/direct` | Asks the director agent to write the entry of one 3D moment: the body `{from, to}` must match a 3D moment of the saved clip edit (422 otherwise). It tracks the moment first when `GET /api/clips/<id>/plan` says Tracking is needed, and fails with the reason when the moment needs a pitch calibration. 202 with the status; 409 while a run is going (one at a time); 503 with `{message}` when the agent command cannot be run on this server. |
| `GET /api/clips/<id>/direct` | `{available, unavailable, job}`: whether the agent command runs here (and why not), and the clip's last run: `idle`, `running` (`phase` tracking or directing, `stage` in plain words, `progress` 0..1 while tracking, `steps`), `done` (`seconds`, `costUsd`, `turns`, `summary` - the agent's closing words, `workspace`) or `failed` (`message`). |
| `GET /api/clips/<id>/frame?t=<s>&w=<px>&tracks=1` | The source frame with the tracking drawn on it: every person's box in the team colour with their track id and role, the ball as a red circle. How the agent (or a person) ties a figure to a track id. |

Saving makes a finished edited video stale (its render status says so), exactly like saving the clip edit.
Deleting the clip deletes this document too.

## The director agent

"Ask the agent" on a 3D moment in the editor (or `npm run clip:direct -- <id> <moment from>` against the running adapter) runs Claude Code headless (`claude -p`) with the committed prompt `docs/clip-3d-director.md`.
The notes inside the moment are its brief; notes within 3 s of it are context.
It works in its own folder outside the Clip library (`SCORELINE_DIRECTOR_DIR`, default `<tmp>/scoreline-director/<clip id>/<from>-<to>-<time>/`): `brief.md`, `tracking-summary.json` (every person and the ball every 0.2 s), copies of this format and the tracking format, the frames and stills it fetched, and its full transcript `transcript.jsonl` (stream-json) with `stderr.log` and `result.json`.
It has only `curl` (against this server, one plain command at a time), Read, Write and Edit; no MCP servers, plugins or user settings (`--safe-mode`); a time limit (`SCORELINE_DIRECTOR_MINUTES`, default 20) and a spending cap (`SCORELINE_DIRECTOR_BUDGET_USD`, default 5).
The command is `SCORELINE_CLAUDE` (default `claude`) and the model `SCORELINE_DIRECTOR_MODEL` (default `opus`); when the command cannot be run the editor shows the agent as unavailable and the scene can still be written by hand.
A run fails unless the agent actually saved an entry for its moment.
When it succeeds, the server keeps the agent's closing words in that entry as `summary` (below), so they travel with the edited video's notes (`docs/clip-edited-notes-format.md`).
It also keeps what the run was given as `directed` (below), so a later change to the notes or drawings can be seen.
Deleting the clip stops its run and deletes its workspaces.

## Units

- Times are SOURCE seconds of the clip, the same clock as the clip edit and the tracking.
  Every time inside an entry must lie inside that entry's `from`..`to`.
- Pitch points are metres on a 105 x 68 pitch: `x` from the left goal line, `y` from the far touchline (the same as the clip edit's pitch and the tracking's `pitch` positions).
- Track ids are the `id`s of the clip's tracking (`tracks[].id`).
  Read the tracking first: `GET /api/clips/<id>/tracking?from=<from>&to=<to>` answers only that stretch (plus two seconds before and one after).
  Tracking a moment again keeps the ids of everyone it can match (`docs/clip-tracking-format.md`, "Tracking a stretch again").
  A player it could not match is reported as missing (see "Missing players").

## Missing players

A story can name a track the tracking does not have: a player who could not be matched when the moment was tracked again, or an id typed wrong.
The server checks every use of a track in the saved entry against the saved tracking (`shared/clip-scene3d-tracks.ts`): identities, events (`by`, `to`), callouts, rings, measurements, marks, shot targets, and the corrections `merge`, `hide`, `ballWith` and a touch key's `by`.
The track must exist and have pitch positions for at least half of the time the entry uses it (an identity without times and a pass's receiver: at any time in the moment).
Times outside the moment, or without a measured pitch camera, are not checked: nothing is drawn there whoever is named.

`GET /api/clips/<id>/plan` lists them per moment as `missing: [{track, from, name, lost, extra}]`: `from` is null for a player who is missing altogether, else the source second from which they go by another number because tracking again split them off (`renumbered` in `docs/clip-tracking-format.md`; a player who only leaves the picture is not listed), `name` is the entry's label or shirt number (or null), `lost` what will not show, and `extra` what a `hide` or `merge` without its track may cause.
A merged track that is gone is fine while the person it was joined to is there for the whole moment.
Nothing is stored, so the list is empty again as soon as the scene or the tracking is put right.
The editor shows it above the stage, in the moment's panel and in the render dialog. It never stops a render.

## The document

```json
{
  "version": 1,
  "clipId": "20261218-184450-ae4435388-e7d7",
  "moments": [ { "from": 19, "to": 22.4, "...": "one entry per 3D moment" } ]
}
```

Each entry belongs to the 3D moment of the clip edit it overlaps most, so moving a moment's edges a little in the editor keeps its story.
Entries must not overlap each other.

## A moment entry

| Field | Type | Meaning |
|---|---|---|
| `from`, `to` | source s | The stretch this entry tells, at least 0.5 s. Normally the same as the 3D moment's. |
| `title` | text | Not drawn (see "Words in the 3D"): the caption top right is always "3D REPLAY · SAME MOMENT". Kept valid for older entries; the agent may not write it. |
| `header` | up to 6 texts | Not drawn: the stats top left are always `["<n> TRACKED", "<fps> FPS", "1 CLIP"]`. Kept valid for older entries; the agent may not write it. |
| `teams` | `{"team-a": {name, colour, shorts, socks, number}, "team-b": {...}}` | Names and kits of the two teams (below). |
| `identities` | list | Who the tracked people are (below). A track may carry timed identities (`from`/`to`) to switch team, kit, number, label and focus part way through the moment (a tracker id swap). |
| `corrections` | object | Fixes to the tracking for this moment (below). |
| `events` | list | The players' kicks, the ball's trail (when `overlays.ballTrail` is on) and the timeline ticks on the info card (below). |
| `callouts` | list | Not drawn (see "Words in the 3D"); kept valid for older entries; the agent may not write any. |
| `rings` | list | Rings on the grass around players (below). |
| `measurements` | list | Distances, speeds and runs (below). |
| `metrics` | list | The big headline number on the info card, number only (below). |
| `shots` | list | The camera as named shots: push-in, tactical-high, behind-goal and so on (below). Preferred. |
| `camera` | list | The camera as raw keys (below); an entry has `shots` or `camera`, not both. |
| `shotsBy` | `"person"` | A person set the `shots` in the editor (its Camera POV lane, see "Camera POVs"): the director agent keeps them unless a note inside the moment asks it to redo the camera. Written by the editor; left out otherwise. |
| `ballBy` | `"person"` | A person corrected the ball in the editor (its Ball mode, see "Ball mode"): the director agent keeps `corrections.ball`, `ballWith` and `ballAir` unless a note inside the moment asks it to redo the ball. Written by the editor; left out otherwise. |
| `pacing` | list | Slow motion, freezes and replays inside the 3D play (below). |
| `marks` | list | Arrows, lines, zones and circles on the grass, without words (below). |
| `hideDrawings` | list of ids | Clip-edit drawings (their item `id`) not to draw inside this moment (below). |
| `overlays` | object | Optional 3D overlays switched on for this moment: `{"ballTrail": true, "playerTrails": true, "annotations": true}`. Each is off when left out (or false). `ballTrail` draws the ball's tracked trail, `playerTrails` the dashed run lines of tracked players (`run` measurements), `annotations` the scene's rings, marks and other measurements. Written by the editor's 3D overlays switches; the person's own drawings always show. |
| `inset` | true or false | The original footage as a small picture-in-picture bottom left. Default true. |
| `panel` | true or false | The info card at the bottom: the clock with its timeline and speed, and the headline number. Default false: hidden, a clean 3D picture. `true` brings it back exactly as it was. There is no editor control; the director agent turns it on only when a note inside the moment asks for it. `events` and `metrics` are written either way: events still drive the kicks and the ball's trail. |
| `look` | `"grey"`, `"grass"` or `"studio"` | The 3D world (below). Default `"grey"`: a dark-grey analysis pitch. `"grass"`: the pitch in the clip's own grass. `"studio"`: the earlier dark-navy dashboard world. The editor's Look picker on each 3D moment writes it. |
| `players` | `"solid"` or `"stick"` | How the players are drawn (below). Default `"solid"`: rigged 3D footballers in their kits. `"stick"`: the earlier stick figures from the tracked skeletons. The editor's Players picker on each 3D moment writes it. |
| `grass` | `{base, stripe, axis, width, phase}` | Overrides of the grass measured from the footage (below); any field, the rest stays measured. Only the `"grass"` look draws it. Leave it out unless the measured grass is wrong. |
| `summary` | string (at most 8000 characters) | The director agent's closing words for this entry: what it did and decided, and its answers to the person's notes. Written by the server when an agent run finishes, never by the agent (the brief leaves it out of the entry it shows); the next run replaces it. Nothing draws it; the edited video's notes carry it. |
| `directed` | `{from, to, brief}` | What the last finished agent run was given: the moment it directed, and a fingerprint of the notes and drawings inside it. Written by the server only; an entry saved through `/scene3d/moment` keeps the one already there, whatever it says itself. It is not part of the story: it only tells whether the notes or drawings changed since, and whether the story still covers the moment. |
| `transition` | `{fade, fly, out}` | `fade`: seconds of the cross-fade (0.1 to 2, default 0.5). `fly`: seconds of the moves from and back to the broadcast camera (0.3 to 5; default by the move, see Camera). `out`: how the camera returns to the broadcast camera (`fly`, `whip`, `zoom-blur`, `cut`, `dissolve`; default `whip` from behind a goal, else `fly`). |

### Teams

```json
"teams": {
  "team-a": { "name": "MIL", "colour": "#c8102e", "shorts": "#ffffff", "socks": "#111111" },
  "team-b": { "name": "COM", "colour": "#f2f2f2", "shorts": "#f2f2f2", "socks": "#f2f2f2" }
}
```

| Field | Meaning |
|---|---|
| `name` | The club's short name as the broadcast shows it. |
| `colour` | The shirt, and the colour of that team's stick figures. Default shirt: the tracking's measured shirt colour of that team (`teams` in the tracking); default stick figures: yellow for team-a and light blue for team-b, which read on both worlds. |
| `shorts` | The shorts of the solid players. Default: the shirt a shade darker. |
| `socks` | The socks. Default: the shirt. |
| `number` | The colour of the shirt number on the back. Default: black or white, whichever reads on the shirt. |

A striped or hooped shirt is one colour here: pick the colour that reads as the team from a distance (Milan's red and black stripes: the red).
Referees and goalkeepers are not in `teams`: each wears their own measured shirt colour (a referee with dark shorts and socks), so they stand apart from both teams the way they do in the footage.

### Identities

```json
{ "track": 12, "team": "team-a", "number": "15", "label": "Mannheim 15", "focus": true }
```

| Field | Meaning |
|---|---|
| `track` | A track id. Each track has one untimed identity and/or any number of non-overlapping timed identities. |
| `team` | Overrides the tracking's team vote: `team-a`, `team-b`, `referee`, `keeper` or `unknown`. |
| `number` | The jersey number as read in the frames, as a string ("15"). Drawn on the solid player's back; never beside the head. |
| `label` | Who they are, as data: the editor's target pickers and the edited video's notes use it; never drawn. Never invent a player's name: use what can be read or a neutral label like "Köln 4". |
| `focus` | The player the moment is about: a solid player keeps their kit and stands in a cyan ring; a stick figure is drawn in cyan. |
| `from`, `to` | Optional source seconds for this identity's window: `from` inclusive, `to` exclusive; touching windows are allowed. Both left out: an untimed identity applying all times. |

A timed identity lets one track change team, kit, number, label and focus part way through a moment, for a tracker that swaps two ids at a collision: for example track 55 is Man Utd 2 before 40.45 s and a Forest runner after, while track 56 is the reverse. A timed window takes precedence over the track's untimed identity; it replaces it completely, so fields left out of the timed identity are empty during that window. The active identity is chosen at the scene's clock at every frame; the figure's kit, colour, number and focus follow it, and marks, rings, ball stretches and events still name the track id.
In the editor, each 3D moment's panel has a **Player identities** section: choose a track, set a split time (the playhead by default, or type an exact second) and click Split, then edit the team/role, shirt number, label and Focus of each window, remove a window, or clear the track's identities. Each change writes into the moment's scene entry at once and marks the edited video out of date.
People without an identity are drawn in their tracked team's kit.

### Corrections

```json
{ "merge": [[12, 31]], "hide": [44], "ball": [{ "t": 19.2, "at": [61.5, 40.2] }, { "t": 20.1, "at": [70.0, 31.0] }] }
```

| Field | Meaning |
|---|---|
| `merge` | Pairs `[keep, other]`: the two tracks are one person (the tracker lost and re-found them). `other` takes `keep`'s identity and fills its gaps. |
| `hide` | Track ids that are not players (a false detection, a ball kid, a coach). |
| `ball` | Ball keys `{t, at}` in increasing time order: the ball's spot on the ground (`at`, pitch metres) at `t`. Between the first and the last key they replace the tracked ball, glided linearly; outside them the tracked ball stays, easing into the first key over the 0.2 s before it and out of the last over the 0.2 s after, so the ball never jumps where the keys take over. A key a person clicked in the editor's Ball mode also has `image`: the picture point they clicked (frame units). Its `at` is then solved from `image` again whenever the moment is drawn, through the camera of that frame (a pitch calibration set on that frame, else the tracking's measured camera, else the clip's calibration: the same rule as the person's drawings), so it always lands on the ball the footage shows; the stored `at` is what it solved to when saved. A key with `"air": true` is a ball the person clicked in flight (see "In-air keys" below); it always has `image`. A key with `"touch": true` (it always has `image`) is a player touching the ball in the air there, a header, a chest or a volley: its flight ends at it and a new one starts from that point. A touch key may name who touched the ball, `"by": <track id>` (only a touch key has it): the ball is then placed on that player there (see "Touches on a player" below). |
| `ballWith` | Stretches `{from, to, with}` the ball sits at the feet of track `with` (a carry, a dribble, a duel): 0.4 m in front of the player's middle, the way they face. They win over keys and the tracked ball inside them, and ease from and back to the ball around them over the 0.2 s either side. |
| `ballAir` | Stretches `{from, to, peak}` the ball flies an arc instead of rolling: its height rises from the ground at `from` to `peak` metres half way and back to the ground at `to` (a parabola), while its spot on the ground glides as without it. `peak` left out: automatic, g T² / 8 for a stretch T seconds long (what a ball in the air that long reaches), at most half the ground it covers and at least 0.5 m. Inside a stretch without clicked keys, each tracked sample is not the ground under its picture point: the ball sits where that point's camera ray reaches the arc's height at that instant, and `at` is the ground below it (where the ray runs nearly level, where it meets the arc's vertical plane through its two ends). A stretch with clicked keys inside it is a solved flight instead (see "In-air keys" below; `peak` is ignored there). The 3D draws the ball at its height with its trail along the arc and a soft round shadow on the grass below it. |

`ballWith` and `ballAir` stretches are each at least 0.04 s long, in time order, and never overlap each other (of either kind).

#### In-air keys

A ball in the air is not on the grass under the point the camera sees it at: a long ball high in the air shows over the crowd in the broadcast picture, and its picture point projects onto the ground far beyond the pitch.
So a key the person clicks on a ball in flight carries `"air": true` (the editor sets it by itself when the clicked point's spot on the grass lies more than 5 m off the pitch, or when the click lands inside an air stretch, and the person can switch it).

- Its flight runs between two ends on the ground: the last thing before it that puts the ball on the ground (a key without `air`, or the end of a `ballWith` stretch: the kick) and the first after it (a key without `air`, or the start of a `ballWith` stretch: the landing or the first touch).
  Keys inside an air stretch place nothing on the ground.
  The editor writes the air stretch between those two ends as soon as both exist (cutting back whatever stretch lay there and dropping a set `peak`); the ends may lie up to 2 s before the moment's start, so a long ball kicked just before the 3D bar can be keyed at the kick.
- A stretch with clicked keys inside it (with or without `air`) is a solved flight (ticket scl-7rb.19): a ball's flight under gravity, worked out from the clicks rather than threaded through them.
  - The kick: the person's clicked ground key at the stretch's start (or at the kick of a `pass` or `shot` event within 0.4 s, from 0.1 s before it to 0.05 s after it) gives the spot and the time; else that event's kicker's feet (`by`) at the event; else a `ballWith` stretch ending at the start (the person's "who kicked it") or the ground ball there.
    With three or more clicks the moment the ball leaves the foot is solved too: up to 0.06 s either side of a clicked kick, up to 0.24 s after an event's.
  - The launch velocity is solved by least squares over every click's camera ray (through the camera of its frame, the same rule as above): each click is two constraints, weighted by the ball's distance from the camera so the fit weighs picture error, and re-weighted robustly so one wrong click cannot swing the flight.
    With four or more clicks an air drag (proportional to speed, 0 to 0.6 per second) is fitted as well, kept only when it fits the clicks better (measured: it brought the Milan lofted pass from a 31 px to a 4 px median miss on its clicks, and changed nothing on the Arsenal cross).
    A flight that comes down before the last click is not the ball's and is never chosen.
  - The rays leave the ball's distance from the camera loose.
    When the stretch's end is a ground key the person clicked or the start of a `ballWith` stretch (within 0.05 s), that spot is where the flight comes down, unless that puts the flight more than 8 px further from the clicks (median) or 20 px from them at all: then the clicks win and that ground key is flagged as passed over (below).
  - When no flight meets the clicks within 20 px (median), it is solved from the clicks together with its aim (the next item) at the clicks' combined weight, and marked so (`fit: "disagree"` in the model, a sentence in the editor).
    The broadcast camera's own error can be that large on a high ball far from it (measured on the Arsenal long ball: about 145 px).
  - With fewer than two clicks the flight is aimed: at the player of the touch that ends it, else at the stretch's end (the person's ground key or feet stretch there), else at the receiver (`to`) of the pass event that starts it, at the stretch's end, else at the ground ball there; the editor says which.
  - The flight ends at the first of: where it meets the ground; a touch, which is a key with `"touch": true` or an event of a player touching the ball (`pass`, `shot`, `carry`, `dribble`, `tackle`, `interception`, with `by`) at least 0.15 s after the flight starts and no later than 0.15 s after it would come down, after which a new flight starts from where the ball is at the touch (on the touch key's camera ray when it has one) and is solved from its own clicks the same way; a `ballWith` stretch starting inside it; a ground key outside the stretch that the flight is under 1 m high at.
  - The drawing bends off the physical flight to meet each click in the picture: at each click, the offset from the flight to the nearest point on the click's ray, linear between clicks and zero at the flight's launch and end, so the landing, the direction and the peak stay the physics' while the ball lines up with the footage.
  - Touches on a player (ticket scl-7rb.22): one click gives the camera ray to the ball, never how far along it the ball is, so a touch key is placed on the player who touched it.
    The ball's spot on the ground there is the player's spot as the 3D draws them (their smoothed tracked path), and its height is where the key's camera ray passes above that spot, held between 0 and 3 m.
    The player is the key's `by`; without it, the player the ray passes closest over (along the ground) at a volley's to a header's height, 0.3 to 2.8 m, within 1.5 m is suggested and used (the player of a touch event within 0.15 s first, when they are that close too), until the person names someone.
    With nobody that close, or the named player not tracked on that frame, the touch is not placed on anyone: it is solved as described above and the editor flags it ("no player near this touch - pick who touched it").
    A touch placed on a player is a fixed point of the flight, like the kick spot: the piece before it ends exactly there (its velocity follows from the kick spot, the touch and the kick time and air drag, which are fitted to that piece's clicks) and the next starts there; the drawing does not bend off it, so the ball sits on the player, and the click's own pixel distance shows instead as how far its ray passes from them.
    The editor names the player and the height on the key ("Gabriel · 1.7 m", a "?" after a suggestion), and flags a click that passes more than 0.75 m from its named player or whose height was held.
    Measured on the Arsenal long ball's copy (scl-7rb.22): Gabriel's header at 33.52 s sat 4.1 m behind him along the ray (2.3 m up) before, and sits on him 1.74 m up after; the broadcast projection over the moment stayed at a 6.4 px median.
    A kick needs nothing extra: the kick spot is already the clicked ground key, or the kicker's feet.
  - Keys after the flight ends are ground keys again: the ball glides on the ground from where it comes down.
  - The editor shows each flight's landing spot and peak on the footage and in the stretch's panel, each clicked key's residual (how far the physical flight passes from the click, in pixels of a 1080-line picture, flagged above 20 px), and each ground key a flight passes over more than 1 m high, flagged as really mid-air.
  - Old flights (written by scl-7rb.15 and scl-7rb.17) carry nothing extra: they are solved this way whenever they are drawn.
  Stretches without clicked keys fly as described in the table above, unchanged.
- Deleting a ground key that ends a keyed flight takes that flight with it, and the flight is written again between the ground keys left around its in-air keys: a misplaced landing is replaced by deleting it and marking where the ball really touched down.
- An in-air key with no air stretch around it yet is pending: it is kept (its `at` is a placeholder, the clicked point's spot on the grass clamped to the pitch's surround) but places and draws nothing until its flight's ends exist.
- A click whose camera ray, at the point nearest its solved flight, would put the ball more than 50 m up or behind the camera cannot be the ball there: the editor refuses it and says why.

The entry's `ballBy: "person"` says a person set the ball in the editor (below): the director agent keeps `ball`, `ballWith` and `ballAir` exactly unless a note inside the moment asks it to redo the ball.

### Events

```json
{ "t": 19.6, "kind": "pass", "by": 12, "to": 7, "label": "Pass into the box", "tone": "normal" }
```

| Field | Meaning |
|---|---|
| `t` | When it happens. |
| `kind` | `pass`, `carry`, `dribble`, `shot`, `goal`, `tackle`, `interception`, `run` or `mistake`. |
| `by` | The track id of who did it, or `null` for a team event. |
| `to` | The receiver of a pass or the opponent of a tackle (optional). |
| `label` | What happened, in words, as data (the edited video's notes carry it); never drawn. |
| `tone` | `normal` (green) or `mistake` (red). Default `mistake` for kind `mistake`, else `normal`. |
| `foot` | A `pass` or `shot` only: `left` or `right`, the foot the footage shows striking the ball (optional). Default: the foot on the side the ball lies as the player comes onto it. |

With `panel: true`, each event is a tick on the info card's timeline bar; the card has no event log (its words would be the agent's, see "Words in the 3D").
The ball's trail (its last 1.2 s) is drawn dashed from a `pass` or `shot` event until the next event, and solid otherwise (a carry); with no event before it, the ball's pace decides (faster than 9 m/s is a pass).

### Callouts

```json
{ "from": 19.4, "to": 20.6, "track": 12, "text": "Mannheim 15", "action": "RECEIVES", "tone": "normal" }
```

Not drawn since ticket scl-7rb.18 (see "Words in the 3D"): an older entry's callouts stay valid and are ignored; the director agent may not write any.

### Rings

```json
{ "from": 19.4, "to": 21, "track": 12, "tone": "attack" }
```

A ring on the grass under the player: `attack` (green, default), `mistake` (red) or `focus` (cyan). Rings are agent annotations and show only when `overlays.annotations` is true.

### Measurements

```json
{ "kind": "distance", "from": 19.4, "to": 20.4, "a": { "track": 12 }, "b": { "track": 9 }, "tone": "normal" }
{ "kind": "speed", "from": 20.4, "to": 21.6, "track": 12 }
{ "kind": "run", "from": 19.8, "to": 22.0, "track": 7 }
```

| Kind | Drawn as |
|---|---|
| `distance` | A dashed line on the grass between `a` and `b` (each a place, see "Places" below) with a box reading the live distance ("7.3 m"). |
| `speed` | A box at the player's feet with their measured speed ("24 km/h", from the tracked pitch positions over 0.6 s). |
| `run` | The player's path from `from` to `to` as a dashed line on the grass. |

`overlays.playerTrails` draws `run` measurements (the tracked player's path as a dashed line); `overlays.annotations` draws the other measurements (`distance`, `speed`). Both are off by default.

`label` is not drawn (see "Words in the 3D"): a box shows its measured number only.
`tone: "mistake"` draws a measurement red; default green.
Speeds and distances are only as good as the tracking's pitch positions (see "Reading it well" in the tracking format).

### Places

Measurements and marks name places on the pitch in one of three ways:

| Place | Meaning |
|---|---|
| `{"track": 12}` | Wherever track 12 is at the current scene time: the place follows the player. |
| `{"track": 12, "at": 19.6}` | Where track 12 was at 19.6 s (inside the moment): a fixed place, like the start of a run. |
| `{"point": [61.5, 40.2]}` | A fixed pitch point in metres. |

### Marks

```json
{ "kind": "arrow", "from": 19.6, "to": 21.4, "points": [{ "track": 12, "at": 19.6 }, { "point": [70, 30] }], "tone": "normal", "drawing": "a1b2c3" }
{ "kind": "zone", "from": 19.4, "to": 22.4, "points": [{ "point": [60, 25] }, { "point": [72, 25] }, { "point": [72, 40] }, { "point": [60, 40] }], "tone": "focus" }
{ "kind": "line", "from": 20, "to": 21, "points": [{ "track": 4 }, { "track": 7 }, { "track": 9 }], "dashed": true }
{ "kind": "circle", "from": 20, "to": 21.5, "at": { "track": 12 }, "radius": 3, "tone": "mistake" }
```

Shapes lying on the grass under the players, the 3D form of what a person draws in the editor:

| Kind | Takes | Drawn as |
|---|---|---|
| `arrow` | `points`: 2 places (tail, tip) or 3 (tail, a bend point the curve passes through, tip) | A line on the grass with a head at the tip. |
| `line` | `points`: 2 to 64 places | A line through them. |
| `zone` | `points`: 3 to 64 places, the outline | A translucent area with its outline. |
| `circle` | `at`: one place, `radius` in metres (0.3 to 30) | A translucent circle on the grass. |
| `label` | `at`: one place, `text` (required) | Older entries only: draws nothing (it is only words), unless it replaces a person's tag or text drawing, which then keeps its own words. |

`text` stays valid on any mark but is not drawn (see "Words in the 3D"). Marks are agent annotations and show only when `overlays.annotations` is true.

Every mark shows while the scene clock is between its `from` and `to`.
`tone` colours it: `normal` (green, default), `mistake` (red) or `focus` (cyan); `colour` (`"#ffd60a"`) overrides the tone.
`dashed: true` dashes its line.
A place that follows a track moves the mark with the player; a mark whose track is not seen at that time is not drawn.
`drawing` names the clip-edit drawing (its item `id`, listed in the director's `drawings.json`) a mark relates to; it no longer hides the person's drawing, so the person's own shape always shows and the mark is an optional extra when `overlays.annotations` is on.

### The person's drawings in 3D

Every drawing of the clip edit that is on screen inside the 3D moment's stretch is drawn on the 3D grass at the same place and for the same times, without any entry:

- its picture points are carried onto the pitch through the camera of the frame each keyframe was drawn on, whatever its plane (each keyframe at its own time, clamped into the drawing's span, so a camera pan never moves it on the grass): a calibration set on that very frame, else the tracking's measured camera of that frame (the camera the 3D players stand through), else - only where the tracking has no camera for that time - the clip edit's calibration in force then, which is true only near the frame it was set on, so a shape drawn on a frame the camera has panned to since lands off its players; track the moment to fix it;
- arrows keep their bend and get a head (a screen-plane curved arrow is sampled in the picture's own space and every sample carried to the pitch, so its curve matches the footage; a pitch-plane curve keeps its ground-space quadratic), an arrow in the air (`air`, `docs/clip-edit-format.md` "An arrow in the air") rises between its two ends on the grass, over the players and with its shadow under it, lines and pen strokes stay lines, chains keep their markers (a closed chain is an area), zones, rectangles and ellipses become translucent areas, spotlights become circles of the same size on the ground, tags and text become chips at the point they point at, each in its own colour, width, dash and opacity;
- a drawing of a single moment (attached to a freeze in the clip edit, or zero-length) shows while the 3D play holds that moment - a `pacing` freeze, or a clip-edit freeze inside the moment - or, with nothing holding it, for one second of the play from it;
- a drawing attached to a clip-edit freeze exactly at the moment's `from` ("freeze into 3D") stays on the grass at full opacity through the fade in and the fly in (the scene clock is held at that frozen instant), and leaves as the play starts running;
- each drawing fades in and out over its own `style.fade` (0 = it pops), in the scene's seconds, except where it begins or ends on a 3D freeze or at the moment's edges, where the whole 3D fades;
- magnifiers are left out (they enlarge the footage, which the 3D replaces), and so is a drawing with a point off the grass (above the touchline, in the stands) or drawn on a picture with no pitch calibration.
- a drawing whose `note` is shown on screen (`noteOnScreen`, `docs/clip-edit-format.md` "Notes on a shape") carries it as a chip beside its label point, with the drawing's opacity and fade; `hideDrawings` hides it (and any related mark hides too when annotations are on).

`hideDrawings` lists drawings not to draw inside this moment, by their item `id`: for when the footage disagrees with one. An agent mark's `drawing` field does not hide the drawing.

### Metrics

```json
{ "from": 19.4, "to": 22.4, "value": "8.5", "unit": "m", "label": "Space to receive", "tone": "normal" }
```

The headline on the info card (only with `panel: true`): a big number with its unit, green or red; `label` is not drawn (see "Words in the 3D") and may be left out.
When several overlap, the last one in the list shows.

### Camera

The camera works like a broadcast analysis: it holds still, moves in short decisive moves (a push-in decelerates hard, a pull-back eases in and out, 0.6 to 0.8 s), and reaches a far angle such as behind the goal with a whip instead of a slow flight.
It never drifts on its own.

#### Shots (preferred)

```json
{ "t": 19, "shot": "push-in", "target": { "track": 12 } }
{ "t": 20.4, "shot": "behind-goal", "target": { "track": 12 }, "goal": "right" }
{ "t": 21.6, "shot": "pull-back", "transition": "fly", "duration": 0.7 }
{ "t": 22.1, "shot": "behind-player", "target": { "track": 14 }, "transition": "cut" }
{ "t": 23.0, "shot": "orbit", "target": { "ball": true }, "degrees": 120, "duration": 2 }
{ "t": 24.2, "shot": "custom", "view": { "target": [61.4, 30.2], "distance": 11.8, "height": 4.1, "angle": -128.5, "fov": 30 } }
```

A moment changes shot at each beat of its play: usually 3 to 5 shots in a 3 to 5 s moment.

| Field | Meaning |
|---|---|
| `t` | Source seconds inside the moment: when the move to this shot starts. Shots in time order, at least 0.05 s apart. A shot at the moment's `from` is the opening shot: the move in from the broadcast camera goes to it. |
| `shot` | The framing, by name (table below). |
| `target` | What the shot frames: a place (see Places), the ball (`{"ball": true}`), or one of the clip edit's drawings (`{"drawing": "<item id>"}`: the middle of the shape on the grass at that time, held still; the drawing may be hidden in this moment). A tracked person without `at` and the ball are followed (smoothed over 0.8 s), so they stay in the middle of the picture; a pitch point, a person `at` a time and a drawing hold still. A followed target the tracker loses holds where it was when the shot started. Left out: the players' middle at `t`, held still. Not used by `broadcast-hold`. |
| `goal` | `behind-goal` only: `"left"` or `"right"`, the goal the camera stands behind. Default: the goal nearer the target. |
| `transition` | How the camera gets there: `fly` (moves in orbit space, keeping what it looks at in the middle), `whip` (spins there behind a sideways motion blur), `zoom-blur` (punches there behind a radial blur), `cut` (jumps), `dissolve` (cross-fades the two views). Default `whip` to or from `behind-goal` or `reverse` (the far angles), else `fly`. |
| `duration` | Output seconds of the move (0.2 to 5). Default: a fly 0.8 (0.7 to `pull-back` or `broadcast-hold`), a whip, zoom blur or dissolve 0.6, a cut none. For an `orbit`: the seconds of its whole circle (0.5 to 20, default 3); the move onto it takes the circle's first part (a fly 0.8 or an effect 0.6, at most 40% of the circle). |
| `degrees` | `orbit` only: how far it circles the target, in degrees (-720 to 720, not 0; positive turns towards the right goal seen from the near touchline). Default 90. |
| `view` | `custom` only, and required there: the camera a person set by hand (below). |

| Shot | The camera |
|---|---|
| `broadcast-hold` | Exactly the broadcast camera at `t`: what the footage showed. As the opening shot it keeps the 3D lined up on the footage while the overlay comes in. |
| `push-in` | Close and low on the target: 15 m away, 6 m up, 12 degrees round from the broadcast side, a 30 degree lens. |
| `tactical-high` | High above the target looking steeply down at the shape of the teams: 16 m back, 36 m up, from the broadcast side. |
| `behind-goal` | Behind the goal, 14 m past its line and 13 m up, looking at the target with a lens that shows about 32 m across there. Reached with a whip by default. |
| `player-level` | At eye height beside the target: 9 m away, 1.7 m up, 25 degrees round from the broadcast side. |
| `pull-back` | Wide again: 34 m away, 17 m up, 20 degrees round from the broadcast side. |
| `behind-player` | Over the target's shoulder: 7.5 m behind them along the way they face (their running, held when they stop; a ball's travel), 3.2 m up, looking at a point 5 m ahead of them (they sit a little below the middle), a 46 degree lens. Follows them and turns as they turn. Without a heading (a place, a drawing, a still ball) it looks the way the camera before it looked. A strong ease-out like a push-in. |
| `follow` | Keeps the target framed from the side the camera before it was on: 20 m away, 9 m up, a 32 degree lens; it stops when the target stops (no drift). |
| `orbit` | Circles the target by `degrees` over `duration`, starting from the side, distance (14 to 30 m) and height (5 to 16 m) of the camera before it; ease in and out. Meant for a freeze (`pacing` or a clip-edit freeze): the circle runs in output time, so it turns while the play stands still. Later shots wait for the circle to finish. |
| `side-on` | Level with the target across the pitch, square to the touchline: 18 m towards the broadcast camera's touchline (at most 7 m past it), 7 m up, its lens fixed at the start to show about 30 m across at the target. It follows the target along the pitch, so a line across the pitch through the target stays upright: offside lines and back-line shape. |
| `top-down` | Straight above the target, 36 m up, a 40 degree lens, the far touchline at the top of the picture (as on the broadcast); follows it. A tactics-board view. |
| `reverse` | The mirror of the broadcast angle: from the far touchline, opposite the broadcast camera, at the broadcast camera's distance (24 to 40 m) and height (9 to 20 m), a 30 degree lens; follows the target. Reached with a whip by default. |
| `custom` | Exactly the camera in its `view`, held still: an angle a person set by hand in the editor's 3D preview ("Use this angle"). No `target`; it follows nothing and is not raised above the stands (the person chose it). Reached with a fly by default, like the other near angles, so the camera moves smoothly between custom and named shots. |

A `custom` shot's `view` is an orbit, the same shape as a raw key: it looks at `target` (pitch metres, on the grass; -60 to 165 along, -60 to 128 across) from `distance` metres away along the ground (0.5 to 400), `height` metres up (0.3 to 300), from `angle` degrees (0 = from the near touchline side, positive turning towards the right goal; -360 to 360), with a vertical field of view of `fov` degrees (5 to 110).

Every camera that stands beyond the pitch is kept above the stands' tiers, so no shot looks out from inside a stand.

#### Camera POVs (the editor)

In the editor a moment's `shots` are its camera POVs, and they live on the timeline: under the 3D row, a Camera POV lane exists only beneath each 3D bar, and each shot is a marker on it (a custom angle in yellow, the others in teal).
The lane's + (or "Add a POV" in the 3D moment's panel) adds a POV at the playhead; dragging a marker moves its time inside the moment (never closer than 0.06 s to another POV); clicking it selects it and puts the playhead where its camera has arrived; Delete removes it.
An entry with raw `camera` keys and no shots shows those keys as faint ticks; the first POV a person adds replaces them.
Every change is written into the moment's latest saved entry at once (created when the moment has none, holding only `from`, `to`, `shots` and `shotsBy`), with `"shotsBy": "person"`, raw `camera` keys dropped, and the entry's `from`/`to` widened when a shot lies outside them; the preview, `/clips/<id>/3d` and the render follow it.
Like the Look and Players pickers, these writes go to the scene, not the clip edit, so the clip edit's Undo does not step back through them.

The POVs belong to their 3D bar.
Moving the bar (same length) carries them by the same offset; resizing it keeps their times, drops those left outside and clips the one still in effect at the new start onto it; deleting the bar deletes them; the editor says how many went, and Undo of the bar's change brings them back (with their `shotsBy`).
These keep `shotsBy` as it was (moving an agent's camera with its moment does not make it the person's), and an entry holding only the person's styling and POVs follows the bar's range exactly, while an agent's story keeps its range (its times are the footage's) and only widens to hold the POVs.

A selected POV fills the Inspector: on top, pinned there while the rest of the panel scrolls, the POV from above - the 105 x 68 pitch, the players and the ball where they are when its camera has arrived, and the camera as an icon with its view cone (the cone's angle is the lens's horizontal field of view at the clip's aspect).
Dragging the camera moves where it stands, dragging the cross moves what it looks at, dragging the dot on the cone's edge zooms, and the Height slider raises or lowers it from 0.3 m to 120 m; any of these turns the POV into a `custom` shot holding exactly that camera (keeping its time, move and seconds), and the 3D preview follows while dragging.
Below it, the framing grid (live thumbnails of every shot at the POV's time; hovering one draws a dashed cone where that shot would stand), the target (a player by their scene label or track id, the ball, or a drawn shape), the goal, an orbit's degrees, the move and its seconds, and the time.
A POV whose camera never arrives (the moves before it run past the end of the play) says so.

The editor's 3D preview has an Orbit mode for the angle that is hard to name: inside a 3D moment, Orbit hands the 3D camera to the person, starting from what the 3D shows at the playhead.
Drag turns round what the camera looks at, Shift-drag pans across the grass, scroll (or a trackpad pinch) moves closer or further; Alt + arrows turn, Alt + Shift + arrows pan and Alt + - / = zoom from the keyboard; Reset returns to the 3D's own camera at the playhead.
"Use this angle" writes that camera as a `custom` POV at the playhead (a POV already within 0.06 s of the playhead becomes the custom angle, keeping its time, move and seconds; the button reads "Update angle" when that POV is already custom) and selects it.
A custom POV's panel offers "Adjust in preview" (the preview goes to the POV in Orbit mode, starting from its stored angle) and "Update angle" (stores the preview's current camera into it).
Orbit mode only changes the preview; leaving it returns to the scene's camera.

While the playhead is inside a 3D bar, the stage's bar switches between the 3D and the clip's own footage at that instant (playing or paused); each moment remembers the pick, and the default is the 3D once the moment is tracked, else the footage with a "Not tracked yet" hint instead of an empty 3D pitch.
The switch only changes the editor's view: the edited video always plays the 3D.

When the moment's range no longer matches its directed entry (the moment was moved or widened after the agent ran), the editor says so on the moment and offers asking the agent again; meanwhile the shots apply where they lie, and the camera holds the broadcast view before the first one.

A move's timing is in output time, from the first instant the play reaches `t`: a shot at the instant of a freeze moves during the freeze, which is how an analysis moves between beats while the picture stands still.
A shot whose move would start before the previous move ends waits for it; one pushed past the end of the play that way is not taken.
If the first shot is later than `from`, the moment opens on the broadcast camera and holds it until then.

#### Ball mode (the editor)

The automatic ball tracking finds the ball in about half the frames and treats every ball as rolling on the grass, so a person can correct it in the editor.
The Ball tool (B, on the drawing tools rail) works inside a 3D bar, always on the footage (the stage switches to the footage while it is on, playing or paused).
On the footage it draws the ball as the 3D will use it: the 3D ball's path a second either side of the playhead (dashed where it flies) and a white ring where it is now (teal while it sits at a player's feet, with its height while it flies), the tracked samples (teal dots where the detector found the ball, hollow grey where the tracking filled it in) and the person's keys (yellow; the ones of other frames faded), so wrong frames stand out while scrubbing with the arrow keys.
A click on the ball is a key at the playhead (moving the key already on that frame); a key of the frame on screen can be dragged; Delete removes the selected key or stretch.
A click on a ball in the air, over the stands included, is never refused for lying off the pitch: it becomes an in-air key (above), the notice says how high it flies and how far the solved flight passes from the click ("In the air: 14.2 m up, the flight passes 6 px from your click"), or what its flight still needs ("click the ball where it lands", "click the ball where it was kicked, or pick who kicked it").
On the footage an in-air key is a yellow ring with its height and residual ("1.8 m · 6 px"), a pending one a dashed orange ring with "? m"; a key the flight misses by more than 20 px, and a ground key a flight passes over ("flight 2.8 m above"), turn orange; a white cross marks where each solved flight comes down, with its peak ("lands · 5.6 m high").
On the Ball lane they are a ring and a dashed orange dot.
The selected key's Inspector panel shows how it is placed, an "In the air" switch (off on a key inside an air stretch splits the stretch there: the ball touches the grass at that instant, at the clicked point's spot on the grass; of a keyed flight only the pieces still holding in-air keys stay, so marking the landing ends the flight there), a "Touch" switch on a clicked key in the air (a header, chest or volley there: the flight ends at it and a new one starts from that point), on a touch "Who touched it" (the suggestion, or any player of the moment from the list, or "Pick who touched it on the footage": the next click on a player names them) with where that puts the ball, the residual and the flags above in words, and on a pending key without a kick "Pick who kicked it": the next click on a player, on the frame the ball leaves the foot, puts the ball at their feet for the 0.2 s before it, and the flight starts there.
The Ball tool also works in the 2 s before a 3D bar (the stage says "before the 3D bar"), so a long ball kicked just before the bar can be keyed at the kick; the Ball lane then reaches back over those keys.
Track measures those 2 s as well, so a kick keyed there lines up through the same measured cameras as the rest of the flight (a moment tracked before this still has only 1 s measured before it, and a key earlier than that goes through the clip's pitch calibration until the moment is tracked again).
Under the Camera POV lane, the Ball lane (also only beneath each 3D bar) shows the keys (yellow, the agent's grey), the stretches at a player's feet (teal, with the track) and the stretches in the air (purple arcs); clicking one selects it and puts the playhead on it.
Clicking the lane between two keys picks the stretch between them (dragging across the lane picks any stretch); the Inspector then offers "With a player" (pick from the list, or click the player on the footage) and "Mark in the air"; a selected air stretch without clicks sets its height (Auto or a peak from 0.1 to 40 m); one with clicks shows its solved flight instead: who kicks it and when, how it was solved (from the clicks, aimed at a named receiver or the keyed touch-down, or the clicks disagreeing with any flight through this camera), its touches, where and when it comes down, and its peak.
A new stretch cuts back whatever stretch of either kind lay there.
Every change is written into the moment's latest saved entry at once (created when the moment has none, holding only `from`, `to`, `corrections` and `ballBy`), with `"ballBy": "person"`, keys solved from their clicked points, and the entry's `from`/`to` widened to hold every time; the preview, `/clips/<id>/3d` and the render follow it, and the finished render turns stale.
Like the POVs, these writes go to the scene, not the clip edit, so the clip edit's Undo does not step back through them; moving or deleting the 3D bar leaves the ball as it is (its times are the footage's; the entry keeps holding them).

#### Raw keys (older entries)

```json
{ "t": 19, "target": [62, 38], "distance": 30, "height": 17, "angle": 40, "fov": 34, "ease": "ease" }
```

The analysis camera orbits `target` (pitch metres): `distance` metres away along the ground (5 to 150), `height` metres up (1 to 120), seen from `angle` degrees (0 = from the near touchline side, positive turning towards the right goal), with a vertical field of view of `fov` degrees (8 to 70, default 34).
Keys glide into each other with the `ease` of the earlier key (`linear` or `ease`); before the first key and after the last the camera holds.
Without shots or keys the camera looks at the players' centre at the moment's start from 30 m away, 17 m up, 22 degrees round from the broadcast camera's side, and holds still.

#### The moves in and out

The 3D camera always starts exactly where the broadcast camera was (its pose measured from the pitch calibration, so the 3D pitch lines lie on the real ones during the cross-fade).
It moves to the opening shot (or the first raw key) and, at the end, back to the broadcast camera of the moment's last frame (`transition.out`).
A measured broadcast camera that is not a camera a broadcast could have used (a lens wider than 75 degrees, or an optical centre more than 45 degrees off the picture's middle, which an older hand calibration can produce) is not used: the moment then starts and ends on its own camera instead of flattening every player into a streak.

### The players

With `players: "solid"` (the default) every tracked person is a rigged 3D footballer (Quaternius's Universal Animation Library mannequin, CC0, `public/scene3d/`) in their kit: shirt, shorts, socks and black boots, the shirt number on the back when the identity has one.
They stand on their tracked pitch spot (smoothed over about a third of a second against the tracker's jitter), and hold up from every camera, behind the goal included.

- **Facing** follows where they have been running over the last second, faster running counting more; a player who stops keeps the way they were going and slowly turns to the ball.
- **Gait** follows the tracked speed: standing, walking, jogging and sprinting loops blend by speed (the loops always add up to a whole pose, so no rest pose shows through), and the legs turn over at the tracked speed divided by each loop's stride, so the feet keep pace with the ground.
- **Kicks**: a `pass` or `shot` event with `by` makes that player kick the ball.
  The strike lands when the ball leaves the foot: the instant within 0.3 s of the event's `t` where the drawn ball (its track and the `corrections.ball` keys) speeds up the most, or `t` itself when the ball shows no clear jump.
  The kicking leg is the one on the ball's side as the player comes onto it (the left when it lies to their left), or the event's `foot`.
  From about 0.85 s before the strike the player turns to face the way the ball then travels and slides (at most 1.5 m) so the striking foot meets the ball; both ease back to the tracked facing and spot over the follow-through.
  The leg: a wind-up 0.5 s before (thigh behind the hips, knee bent, the foot well below the hip), the strike through the ball at ankle height, a follow-through forward and up to below the hip, and back into the gait 0.55 s after.
- Two players closer than 0.6 m are pushed apart to 0.6 m, so a duel never draws one body through the other.

Their arms and legs come from the gait loops, not from the tracked skeleton: the stick style (`players: "stick"`) is the one that shows each person's measured pose.
Its stick figures always face the camera drawing them, so a figure seen from behind the goal is still a figure, not an edge-on line.

### Pacing

```json
{ "kind": "slow", "from": 19.6, "to": 20.4, "rate": 0.5 }
{ "kind": "freeze", "at": 20.4, "hold": 1.5 }
{ "kind": "replay", "from": 19.4, "to": 20.6, "rate": 0.5 }
```

| Kind | Meaning |
|---|---|
| `slow` | That stretch of the 3D play runs at `rate` (0.5 or 0.25). Slow stretches must not overlap. |
| `freeze` | The 3D play stops at `at` for `hold` output seconds (0.1 to 20). |
| `replay` | After the play reaches `to` of the entry, this stretch plays again at `rate` (1, 0.5 or 0.25). Replays run in list order. |

The speed caption on the timeline bar follows the pacing: "REAL TIME", "0.5× SPEED", "FREEZE" or "REPLAY"; a pace's own `label` is not drawn (see "Words in the 3D").

### The look

With no `look` (or `look: "grey"`) the 3D pitch is a dark-grey analysis pitch: an even `#6e7072` ground with no mowing stripes, white lines, lighter grey stands and sky (no dark band round the pitch), and a neutral white light, so the cut from the broadcast picture clearly reads as entering the analysis and red, white, black and yellow kits all stand out.
Its graphics, shadows and overlay are the grass look's (below), in neutral tones instead of the grass's faint green.
An entry written before the grey look existed and without a `look` now draws grey; one that names `"grass"` or `"studio"` keeps it.

In the editor, each 3D moment's panel has a Look picker (Dark grey, Real grass, Studio) and a Players picker (Solid, Stick).
A pick writes `look` or `players` into that moment's entry, or into a new entry holding only `from`, `to` and the pick when the moment has none; the preview, `/clips/<id>/3d` and the render follow it, and the director agent keeps it.

With `look: "grass"` the 3D pitch is real-looking grass in the clip's own colours, so the cross-fade from the broadcast picture reads as the same pitch.
The colours and the mowing stripes are measured from the footage at the moment's two cross-fades (`shared/clip-grass.ts`, `server/clip-grass.ts`): every grass-coloured pixel inside the calibrated pitch, seen through the broadcast camera the 3D lines up on, is a sample; white lines, kits, crowd and score bug drop out by colour.
A square wave fitted to the samples' brightness along the pitch's length and across it finds the stripes; when it explains too little, the pitch keeps the measured colour with a faint stripe along the length.
`GET /api/clips/<id>/grass?from=&to=` answers what was measured (`{grass: {base, stripe, axis, width, phase, measured}}`, or `{grass: null}` when the frames show too little grass); the editor, `/clips/<id>/3d` and the render all draw from it.

| `grass` field | Value | Meaning |
|---|---|---|
| `base` | `"#rrggbb"` | The darker grass tone. |
| `stripe` | `"#rrggbb"` | The lighter mowing-stripe tone. |
| `axis` | `"length"`, `"width"` or `"none"` | `length`: the stripes' edges run across the pitch, like the halfway line (most pitches); `width`: along it; `none`: no stripes. |
| `width` | metres, 2 to 15 | One stripe's width. |
| `phase` | metres, 0 to 30 | Where a light stripe starts, from the pitch's origin corner along the axis. |

The painted lines are 12 cm white ribbons on the ground (true width), the goals have round posts and nets, and plain dark stands surround the pitch.
Arrows, zones, rings, measurements and the person's labels keep their bright colours and gain a thin dark outline and a soft ground shadow.
The overlay is lighter than the studio's: a shaded strip for the header, and (with `panel: true` only) one translucent card beside the inset for the clock, the timeline and the headline number, so a figure behind it is dimmed instead of running through the words.

## How a 3D moment plays

A 3D moment's output is a sequence of beats (`momentBeats` in `shared/clip-scene3d.ts`), the same in the editor and the render:

1. Fade in: the footage holds on the moment's first frame and the 3D picture, lined up on it, fades in over `transition.fade`.
2. Move in: the camera moves from the broadcast view to the opening shot (see Camera); the overlay (header, inset, and the info card when `panel` is on) fades in.
3. The play: the scene clock runs from `from` to `to` with the pacing's slow stretches and freezes, then any replays. The clip edit's own freezes inside the moment hold the play too; at an instant where both a clip-edit freeze and a `pacing` freeze sit, the clip edit's hold is used, not the sum (`momentFreezes`).
4. Move out: the camera returns to the broadcast view of the last frame; the overlay fades out.
5. Fade out: the 3D picture fades out over the footage held on the last frame, and the footage plays on.

So a moment's length in the edited video is `2 x fade + move in + move out + (to - from)` plus the extra time of its slow stretches, freezes and replays, at most 180 s.
Moves between shots take no extra time: they play over the play or a freeze.
Its sound is silent.

## A full example

```json
{
  "version": 1,
  "clipId": "20261218-184450-ae4435388-e7d7",
  "moments": [
    {
      "from": 19,
      "to": 22.4,
      "teams": { "team-a": { "name": "Köln" }, "team-b": { "name": "Mannheim" } },
      "identities": [
        { "track": 12, "team": "team-b", "number": "15", "label": "Mannheim 15", "focus": true },
        { "track": 55, "team": "team-b", "number": "2", "label": "Man Utd 2", "to": 40.45 },
        { "track": 55, "team": "team-a", "label": "Forest runner", "from": 40.45 }
      ],
      "events": [{ "t": 19.6, "kind": "pass", "by": 9, "to": 12 }],
      "rings": [{ "from": 19.4, "to": 21, "track": 12, "tone": "attack" }],
      "measurements": [{ "kind": "speed", "from": 20.4, "to": 21.6, "track": 12 }],
      "metrics": [{ "from": 19.4, "to": 22.4, "value": "8.5", "unit": "m" }],
      "shots": [
        { "t": 19, "shot": "push-in", "target": { "point": [62, 38] } },
        { "t": 20.4, "shot": "behind-goal", "target": { "track": 12 } },
        { "t": 21.6, "shot": "pull-back", "target": { "track": 12 } }
      ],
      "pacing": [{ "kind": "slow", "from": 19.6, "to": 20.4, "rate": 0.5 }, { "kind": "freeze", "at": 20.4, "hold": 1.5 }],
      "marks": [{ "kind": "arrow", "from": 19.6, "to": 21.4, "points": [{ "track": 12, "at": 19.6 }, { "track": 12, "at": 21.4 }] }]
    }
  ]
}
```
