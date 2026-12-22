# The ball pass (`<id>.ballpass.json`)

The ball pass (ticket scl-7rb.21) runs the ball detector alone over the whole clip, so a cropped edited video's frame can follow the ball everywhere, not only inside 3D moments (`docs/clip-edit-format.md`, "Format").
It sits beside the clip in the Clip library, is re-runnable, and is deleted with the clip.

## Running it

| Request | Answer |
|---|---|
| `POST /api/clips/<id>/ballpass` with `{"where": "server"}` or `{"where": "mac"}` | Starts the pass (202 with its status). `mac` runs it on the connected Mac track worker (`npm run track:worker`, the README's "Track on the Mac"), which downloads the clip, measures it and uploads the document; `server` runs it in a low-priority job process here. One ball pass runs at a time across the library (409 otherwise); a missing Mac worker answers 409. |
| `GET /api/clips/<id>/ballpass` | Its status: `idle`, `running` (`progress`, `stage`, `startedAt`, `where`), `done` (`passedAt`, `sizeBytes`, and `seconds`, `frames`, `detected` when it ran since the server started) or `failed` (`message`, `finishedAt`, `where`), plus `mac: {connected, name}`. |
| `DELETE /api/clips/<id>/ballpass` | Stops a running pass (on the Mac at its next heartbeat). Nothing is written. |
| `GET /api/clips/<id>/ballpass.json` | The document, or 404 when the clip has none yet. |

The document is written as a hidden part file and renamed into place, so a reader never sees half of one.
The editor's Format section runs it ("Find the ball", Server or Mac), and the edited video's render reads it whenever the frame follows the ball.
A render whose frame follows the ball reads as out of date after a later ball pass.

## The document

```json
{
  "version": 1,
  "clipId": "20261220-163742-ae4420507-c0ca",
  "createdAt": "2026-12-21T10:00:00.000Z",
  "source": { "width": 1920, "height": 1080, "fps": 50, "durationSeconds": 43.42 },
  "analysis": { "fps": 25, "frames": 1086, "seconds": 61.2, "framesPerSecond": 17.7, "model": "yolov10s" },
  "cuts": [12.4],
  "samples": [{ "f": 0, "image": [0.512, 0.633], "score": 0.71, "source": "detected" }]
}
```

| Field | Meaning |
|---|---|
| `source` | The clip as measured. |
| `analysis` | The analysed frame rate (25 per second), how many frames, how long it took, and the detector. |
| `cuts` | Source seconds where the broadcast cuts to another shot (the ball is never carried across one). |
| `samples` | One per analysed frame with a ball: `f` the analysed frame (time `f / analysis.fps`), `image` the ball's centre in frame units (0..1 of the picture), `score` the detector's confidence, `source` `detected` (seen in that frame) or `interpolated` (filled in between sightings by the same linker Track uses). |

The pass uses the same ball detector and linker as Track (`server/tracking/`), without the pose model and without a pitch camera, so it measures where the ball is in the picture, not on the pitch.
