# The Clip package

A Clip package is a pair of files in the Clip library: `<id>.mp4` (the video) and `<id>.json` (its description).
The recorder writes recorded clips (`server/recorder.ts`), and the import job writes imported ones (`server/clip-import-job.ts`).
The library lists a package only when both files exist and the `.json` parses.
Both are written as hidden part files and renamed into place, the `.json` last, so a half-written package is never listed.

Other files can sit next to a package (`<id>.edit.json`, `<id>.tracking.json`, `<id>.scene3d.json`, `<id>.edited.mp4`, `<id>.edited.json`, `<id>.draft.mp4`, `<id>.draft.json`, `<id>.ballpass.json`); each has its own format doc.

## The id

`YYYYMMDD-HHMMSS-<tag>-<4 hex>`, in UTC at the moment the package was made.
The tag is `ae<matchId>` for a recorded clip and `import` for an imported one.
The id and the file names never change, not even when the clip is renamed.

## The description

```json
{
  "id": "20261222-025327-import-13ad",
  "createdAt": "2026-12-22T02:53:27.059Z",
  "video": "20261222-025327-import-13ad.mp4",
  "title": "iPhone HEVC rotated test",
  "match": {
    "id": "import", "sport": "Football", "sportId": 1,
    "home": "AC Milan", "away": "Como", "titleOnly": false,
    "competition": { "id": "", "name": "" },
    "status": null, "minute": null, "score": null,
    "date": null
  },
  "import": {
    "originalName": "b-iphone-hevc-rotated.mov",
    "originalCodec": "hevc",
    "transcoded": true,
    "reasons": ["HEVC video", "rotated -90°"],
    "createdFromFile": true,
    "hdr": null
  },
  "channel": { "source": "import", "label": "b-iphone-hevc-rotated.mov", "streamId": null, "streamIdentity": "import" },
  "quality": { "width": 1280, "height": 720, "fps": 30, "videoCodec": "h264", "audioCodec": "aac" },
  "clip": { "startAt": "2026-12-20T15:04:05.000Z", "endAt": "2026-12-20T15:04:25.000Z", "durationSeconds": 20 },
  "sizeBytes": 10176431
}
```

- `title`: the person's own name for the clip, absent until they give one.
  It is cleaned (control characters removed, spaces collapsed, trimmed) and cut to 120 characters (`cleanClipTitle` in `shared/clip-package.ts`).
  `PATCH /api/clips/<id>` with `{"title": "..."}` sets it; an empty title removes the key, and the clip falls back to its match line ("Home v Away").
  The Clips screen shows the title first and the match line under it, the editor's header shows it, the download names use it (`<title>.mp4`, `<title> edited.mp4`, `<title> edited.zip`), and the edited-video notes carry it as `clip.title`.
- `match`: the feed's match at the press for a recorded clip.
  For an import it is what the person typed: `home`, `away` (empty with `titleOnly: true` when only one name was given), `competition.name`, `sport` (default Football, `sportId` from the feed's sport ids when known, else 0) and `date` (`YYYY-MM-DD` or null).
  `match.id` is `"import"` for every import.
- `import`: present only on an imported clip.
  `originalName` is the file's name, `originalCodec` its video codec, `transcoded` whether the server re-encoded it, `reasons` why (empty when copied), `createdFromFile` whether `clip.startAt` came from the file's own creation time (else the upload time), and `hdr` the HLG/PQ transfer of an HDR source with whether it was tone-mapped.
- `channel`: `source` is `source` or `tim` for a recorded clip and `import` for an import, whose `label` is the original file name.
- `quality`: read with ffprobe from the stored `.mp4`.
- `clip`: `startAt`, `endAt` and `durationSeconds` always; a recorded clip also carries the recorder's own fields (`requestedSeconds`, `endRule`, `playheadLagSeconds`, `firstSequence`, `lastSequence`, `segments`), which an import does not have.

## Importing a video

The Clips screen's Import button (and drag-and-drop on desktop) sends a video from the person's device to the self-hosted adapter.
Accepted: `.mp4`, `.mov`, `.m4v`, `.mkv`, `.webm`, up to 20 minutes and 4 GB (`shared/clip-package.ts`).
Import is hidden in TV Mode.

The upload is chunked and resumable (`server/clip-import.ts`):

- `POST /api/imports` `{name, size, lastModified, info}` creates an upload, after checking the name, the size and the free space (the file twice over plus `SCORELINE_CLIP_MIN_FREE_MB`, 507 when short).
- `PUT /api/imports/<id>?offset=<n>` sends the next 8 MB chunk; `offset` must equal the bytes the server holds (409 with the real count otherwise), and a chunk is only kept when it arrived whole.
- `GET /api/imports/<id>` and `GET /api/imports` report state: `uploading`, `queued`, `converting` (with progress), `done` (with the package id) or `failed` (with the reason).
- `DELETE /api/imports/<id>` cancels an upload or a running conversion.

Uploads live in `<library>/.imports/<upload>/`, which the library never lists.
An upload untouched for 6 hours is deleted, a finished one is forgotten after 30 minutes, and the whole folder is emptied at start-up.
After a reload, the Clips screen shows a paused upload; choosing the same file again (name, size, modification time) continues from the last whole chunk.

The conversion runs in its own job process under `nice`, one at a time, and can be cancelled.
The file is copied as it is (stream copy, `+faststart`) when it is H.264 4:2:0 limited range, SDR BT.709, upright, constant frame rate, with AAC or no audio.
Anything else is converted: libx264 crf 18 at its own size, rotation applied, a variable frame rate made constant at its nominal rate, colour converted and tagged BT.709 (BT.601 under 720 lines), HLG/PQ tone-mapped when ffmpeg has `zscale`, audio AAC.
A file with no readable video, or longer than 20 minutes, is refused with the reason.
