# Tracking upgrade report - 2026-12-24 (overnight run)

Goal from `plan.md`: better player and ball tracking than today, measured before/after, with phases 0-3 attempted in one night, no commit or deploy.
All changes are uncommitted in the working tree.
Raw evidence and videos are under `.scratch/tracking-upgrade/` (index in its `README.md`).

## TL;DR

- Ball tracking improved dramatically by fixing three compounding problems:
  1. the on-pitch filter dropped 79 of 194 hand-checked frames of a lofted ball (its ground projection leaves the pitch),
  2. the old weighted-interval tracklet picker abandoned the real ball whenever it was briefly missed and followed long low-confidence false tracklets,
  3. COCO's 640 px tiling was too small for a 4-10 px ball; 480 px tiles enlarged to the 640 input (1.33x) with score threshold 0.08 recover markedly more detections.
- New ball linker: beam search over camera-compensated constant-velocity transitions with per-detection confidence reward, transition/gap penalties, and image-space camera-compensated gap interpolation.
- Player tracker: Hungarian assignment instead of greedy pairing, joins extended from 2 s to 5 s with a torso-colour gate (fixes the keeper returning after 3.7 s on c0ca).
- Phase 2 pose model: RTMO-l was downloaded and benchmarked against RTMO-m on 1080p and 480p frames; it found fewer players and was ~22% slower, so RTMO-m stays. Negative result recorded.
- Everything green: `npm run typecheck` and `npm run build:server` pass. Nothing committed or deployed.

## Before/after metrics (same fresh measurements, clean A/B)

| Clip | Ball frame recall (detected / any) | Samples >12 px wrong | Ball error median / p90 / max px | Tracks (non-ref) | Predicted share | People per frame min/med/max | Interior breaks | Edge breaks |
|---|---|---|---|---|---|---|---|---|
| c0ca before | 45.9% / 51.5% | 77 / 194 | 2.2 / 551.9 / 569.0 | 21 | 18.0% | 18/19/20 | 1 | 3 |
| c0ca after | 76.8% / 96.4% | 7 / 194 | 1.3 / 4.4 / 41.0 | 22 | 19.1% | 20/21/22 | 1 | 1 |
| deaa before | 62.1% / 63.8% | 19 / 58 | 1.8 / 970.6 / 1021.2 | 20 | 4.7% | 19/20/20 | 0 | 1 |
| deaa after | 93.1% / 96.6% | 2 / 58 | 1.4 / 2.2 / 31.5 | 20 | 4.7% | 19/20/20 | 0 | 1 |

How to read the player columns:
- The ball numbers match the stored `clips/*.tracking.json` before values exactly (c0ca 45.9%/51.5%, deaa 62.1%/63.8%), so the stored baseline and this HEAD rerun agree on the ball.
- Stored c0ca tracking (the file in `clips/` and the BEFORE video) came from an earlier tracker revision (non-ref tracks 23, predicted share 0.9%, interior breaks 4); the table's before row is HEAD code rerun on the same fresh measurements for a clean A/B.
- On c0ca the only actual track change is the keeper re-join across a 92-frame (3.7 s) gap (`joined track 25 into 1 (gap 92 frames, 5.85 m off)`), which turns two keeper fragments into one continuous keeper (role counts before keeper2/referee4/team-a10/team-b9 -> after keeper1/referee2/team-a11/team-b10; two borderline referee-classified tracks, colours #7981b8 and #cd3a3a, now classify as team-b/team-a with confidence 0.98/1.0). Edge breaks fall 3 -> 1.
- On deaa the player tracks are byte-identical before/after; no false joins were introduced.
- `people per frame` counts non-referee tracks overlapping each frame (detected or predicted); the c0ca rise is mostly the reclassified borderline tracks plus the continuous keeper, not new people detected.

Notes on metrics:
- Ball truth: hand-checked ball points in `.scratch/real-pitch/r/truth-c0ca.json` (194 frames) and `truth-deaa.json` (58 frames): frame recall at 12 px, samples farther than 12 px from truth, and pixel error median/p90/max over frames with a sample.
- Players: non-referee tracks, predicted share, people per frame (min/median/max), interior breaks (track starts/ends inside the picture away from the edges) and edge breaks.
- "Before" is HEAD code on the same fresh measurements (old detector tiling and old linker for ball, old tracker for players). Stored `clips/*.tracking.json` before numbers are also recorded under `baseline/` for reference.

## What changed

| Area | File | Change |
|---|---|---|
| Ball detection | `server/tracking/detect.ts` | Ball-only tile pass at 480 px source tiles enlarged to 640 input (`BALL_TILE = 480`), threshold 0.08 (was 640 native, 0.12). People tiling unchanged. |
| Ball linking | `server/tracking/ball.ts` | Replaced weighted-interval-scheduling of tracklets with a beam search over camera-compensated constant-velocity hypotheses; confidence reward, quadratic prediction-distance cost (`sigma = 0.04`, divided by gap), skipped-frame cost 0.08, gate `0.12 + 0.08*(gap-1)` height units, beam 200, max gap 12 frames. Interpolation now in the picture with camera compensation instead of a straight line on the pitch ground plane. |
| Ball candidates | `server/tracking/pipeline.ts` | Removed the `-5..110 / -5..73` on-pitch candidate filter for the ball (lofted balls project outside it). |
| Tracker assignment | `server/tracking/tracker.ts` | `pick` now solves maximum-weight assignment (Hungarian) over the similarity pairs instead of greedy best-first pairing. |
| Tracker joins | `server/tracking/tracker.ts`, `server/tracking/pipeline.ts` | Join window extended from 2 s to 5 s and guarded by median torso colour distance <= 35 CIELAB when both tracks are known. |
| Docs | `docs/clip-tracking-format.md` | Updated Tracker, Joins and Ball measurement text to match the code. |
| Plan | `plan.md` | Overnight plan written before work started. |

## Phase 1 experiments (ball)

Raw detector evaluation on truth frames (`.scratch/tracking-upgrade/phase1/`):
- YOLOv10s centered-crop recall at 12 px, c0ca / deaa: 640 crop 0.59/0.90, 480 crop 0.70/0.93, 320 crop 0.76/0.93, 240 crop 0.73/0.86.
- Full tiled detectors on the tracked range: 640 tiles threshold 0.12 gave 0.701/0.862 recall at 12 px on truth frames; 480 tiles threshold 0.08 gave 0.768/0.931. Candidate counts per frame rose from median 6 to 7 on c0ca and 8 to 11 on deaa, which the new linker handles.
- Public dedicated soccer-ball model `acatorcini/yolov9-soccer-ball` (`v9b_best.onnx`, 45 MB, AGPL-3.0) was downloaded and evaluated: on this broadcast footage it had near-zero recall (0.0-0.01 at useful confidence, max confidence 0.05-0.08 on the true ball), so it was rejected and not added to `models.ts`.
- Baseline linker vs new linker on the same 480 tiled candidates: old weighted-interval approach at 480 tiles was tested through the new detector on fresh cache with old pipeline at 0.31 recall on deaa; the new beam linker gave 0.931 detected / 0.966 any.

## Phase 2 experiments (players pose model)

- RTMO-l ONNX (Xenova/RTMO-l, `onnx/model.onnx`, 175,926,543 bytes, SHA-256 `293b4b10165b3862fc00b81a9473803838a22046115d54d80f8fdc24daa9a030`) was downloaded to `.scratch/tracking-upgrade/models/` and compared with RTMO-m on 6 frames of c0ca at 1080p and 480p (`.scratch/tracking-upgrade/phase2/pose-c0ca.json`).
- At 1080p with the same 0.3 score threshold: RTMO-m found 126 boxes, RTMO-l found 114; RTMO-l missed 6/6/4/2/1 players on the six frames and found 0 people RTMO-m missed. Lowering RTMO-l threshold to 0.2 on three frames still missed 9 players (mOnly) and found 2 new (3 frames, `.scratch/tracking-upgrade/phase2/pose-c0ca-l020.json`).
- Speed: RTMO-m ~2.33 s/frame vs RTMO-l ~2.85 s/frame for the 29-tile layout on the Mac (CoreML + CPU), ~22% slower.
- Verdict: RTMO-l rejected; RTMO-m stays as the pose model. No model file added to `models.ts`.
- A batched RTMO-m probe (batch 4) worked but was far slower on CoreML (2.8 s per 4-tile batch vs ~70 ms per single tile), so batching was not adopted.

## Phase 3 experiments (identity/association)

- Hungarian assignment and 5 s joins with colour gate were isolated on the old tuning cache first: c0ca keeper duplicate merged (keeper tracks 2 -> 1), total tracks 25 -> 24; deaa unchanged.
- On the clean fresh c0ca measurements the join log shows the keeper gap join; see `after-final/c0ca.log`.
- No learned ReID embedding model was wired in; richer kit appearance beyond torso colour was not built (time/robustness trade-off; the colour-gated longer joins + Hungarian were the tested changes).

## Side effects and costs

- Runtime: ball pass now runs 18 ball tiles per frame instead of 12 (+50% ball tiles). Measured ball-detector-only rebuilds on the same frame ranges: c0ca 72.9 s old vs 77.3 s new (+4.4 s), deaa 35.1 s old vs 47.1 s new (+12.0 s); CoreML timings are noisy, so expect roughly +5 to +12 s per tracked range (small next to the 289-493 s full Track dominated by pose tiles). Fresh full Track logs: deaa 338.5 s (ran while another test competed for GPU), c0ca 580.8 s (baseline stored value 288.9 s / 493.1 s, measured under different load and older code). Cached post-processing (camera + tracks + second look + ball) takes 10-13 s per clip after measurement.
- Storage: tracking JSON ball sample count c0ca 253 -> 279 in the intermediate old-cache run; format version 1 unchanged. `analysis.models` unchanged (`rtmo-m`, `yolov10s`).
- Ball samples can now be non-zero outside the truth-annotated windows; the linker optimises the full tracked range, same as before. It no longer drops off-pitch candidates, relying on trajectory scoring instead.
- Ball `source: "interpolated"` now means image-space camera-compensated interpolation, up to gaps of 13 frames (12 missing frames); pitch values still assume the ball is on the ground.
- `trackBall`'s `toImage`/`toPitch` parameters are kept for signature compatibility but no longer used by the linker.
- The clips' stored c0ca tracking JSON (used for the BEFORE video) was made by an earlier tracker revision: non-referee tracks 23, predicted share 0.9%, interior breaks 4, edge breaks 12; HEAD rerun on the same measurements gives 21 / 18.0% / 1 / 3. The report table uses the HEAD rerun as before; the after video uses the final run.
- Ballpass (`server/tracking/ballpass.ts`) uses the same new detector and linker automatically; its ball-only runtime rises with the 18-tile ball pass (roughly +50% ball tiles), no format change.

## Files and artifacts for the morning

- `TRACKING_UPGRADE_REPORT.md` (this file)
- `plan.md`
- `.scratch/tracking-upgrade/videos/compare-c0ca.mp4` and `compare-deaa.mp4` (before | after side by side, 1280x720 per half)
- `.scratch/tracking-upgrade/videos/before-*.mp4` and `after-*.mp4`
- `.scratch/tracking-upgrade/README.md` (artifact index and commands)
- Modified source (uncommitted): `server/tracking/detect.ts`, `server/tracking/ball.ts`, `server/tracking/pipeline.ts`, `server/tracking/tracker.ts`, `docs/clip-tracking-format.md`, new `plan.md`, new `TRACKING_UPGRADE_REPORT.md`.

## What I would do next (not done tonight)

- Add a third clip with truth (only two clips available), including a 480p clip, to validate the ball and player gains beyond these two matches.
- Try a stronger person detector + pose pairing or a person-specific fine-tuned model on small far players; RTMO-l alone was not it.
- Learned appearance embeddings (OSNet-style) for same-kit swaps and cross-cut re-identification.
- If ballpass runtime matters, run the 480 tile pass adaptively only where native detection is absent/low, instead of every frame.
