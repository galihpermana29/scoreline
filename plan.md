# Tracking model upgrade - plan for tonight

> Status 2026-12-24 overnight: executed; see `TRACKING_UPGRADE_REPORT.md` for measured before/after results and side effects.
> Outcome summary: ball detector tiling + beam linker + removed on-pitch filter shipped; RTMO-l pose model benchmarked and rejected (kept RTMO-m); tracker got Hungarian assignment and 5 s colour-gated joins.

Goal: measurably better player and ball tracking than today, with phases 0-3 all attempted in one evening.
Scope is `server/tracking/` (`models.ts`, `detect.ts`, `tracker.ts`, `ball.ts`, `pipeline.ts`), plus shared reading where needed.
The tracking JSON format stays version 1: changes must be additive or invisible to existing readers.

## Guardrails

- No commit or push unless asked; `npm run typecheck` stays green after every step.
- Every claim is measured on the same clips and truth files, before and after; keep the raw runs under `.scratch/tracking-upgrade/<phase>/`.
- Downloaded models are pinned by URL + SHA-256 in `models.ts`, never committed; old models stay selectable as fallback.
- The home server is the real performance constraint (2 cores, ~24 min for a 3.4 s Track today); any model swap must report Mac and home-equivalent timing.

## Baseline facts today

- People: RTMO-m on 640 tiles + 1.8x far band, second-look crops for hidden predictions, greedy ByteTrack-style matcher with camera homography, shirt-colour gate, 2 s lost coast, 2 s joins.
- Ball: YOLOv10s COCO "sports ball" (score >= 0.12) on native tiles only, nearest-neighbour linking with camera compensation, 12-frame straight-line pitch interpolation.
- Measured weak points:
  - Ball detected in 71% of frames on c0ca and 85% on deaa.
  - Known ball projection error: median 5-8 px, max 20-85 px on lofted/long balls; header sequences without keys sit 40-85 px off.
  - Player identity: keeper out 3.7 s returns as a new id (join window is 2 s); earlier Mannheim 15 / Koln 1 swap; colours separate teams, not same-kit individuals.
  - Small/far players missed on 480p.
- Truth available: `.scratch/real-pitch/r/truth-c0ca.json` (195 points), `truth-deaa.json` (59 points), Milan f502 rows in `.scratch/real-pitch/out/scl-7rb.19/`. Only two full clips exist in `clips/`.

## Phase 0 - Benchmark (blocking, do first)

Build one reproducible evaluator (script under `scripts/tracking-eval/` or `.scratch/` during the night, promoted if clean) over the tracked clips and truth files.

Metrics:
- Ball: per-frame detection hit rate at 12 px; median/p90/max px error on detected truth frames; gap coverage across the lie-low/mid-flight stretches; false-positive rate.
- Ball through tracking pipeline: same table computed from `<id>.tracking.json` samples against truth.
- Players: people per frame (min/median), track breaks inside the 3D moments (`breaks.mjs`-style), duplicate/new-id count after gaps > 2 s, wrong-team run count, foot pitch sanity, and 480p downscale recall on the same clips.
- Speed: wall-clock per clip on Mac; home-server estimate from model FLOPs/previous measurements.

Acceptance: `before` numbers printed for c0ca and deaa, and a one-command run that can be repeated for every later phase.

## Phase 1 - Ball (biggest visible gain)

1. Quantify the detector against truth.
2. Try, in order of risk:
   - Upscaled ball-only tile pass (2x, no pose) with temporal confirmation to kill false positives.
   - Better linking: constant-velocity / physics-aware prediction in image space corrected by camera motion instead of ground-plane straight lines; reject candidates that break the motion gate over time.
   - If a suitable pretrained ball/heatmap ONNX model exists, pin it in `models.ts` and swap behind a measured A/B; a from-scratch fine-tune is out of scope unless data and time both allow it.
3. Measure: hit rate, gap coverage, 3D flight accuracy vs truth rows, and check no false ball samples on frames where the truth says none.

Acceptance: ball hit rate clearly above 71%/85%, no regression in false positives or runtime beyond a small ball-only cost.

## Phase 2 - Players pose model

1. Check availability of RTMO-l or a stronger drop-in ONNX pose model; benchmark against RTMO-m on the same truth-driven clip frames (recall of player boxes, keypoint/foot quality at 720p and downscaled 480p).
2. Cost controls: batch tile inference where the runtime supports it; keep far band and second look only where they add recall.
3. Keep RTMO-m as the fallback spec in `models.ts`; pick the winner by accuracy per second on both Mac and the home-server budget.

Acceptance: higher recall / fewer breaks on the benchmark without making Track finish time explode.

## Phase 3 - Identity and association

1. Replace greedy box matching with global assignment (Hungarian) using a motion prediction in pitch space plus shirt colour.
2. Add an appearance descriptor for same-kit players (lightweight ReID embedding on torso crops if a pinned model is available; otherwise richer kit descriptor: torso + shorts + socks Lab histogram and percentile features), used in association and in `joinTracks`.
3. Extend joins beyond 2 s (up to 5-10 s) where motion + appearance agree; test specifically the keeper 3.7 s gap and the known duel/collision stretches.

Acceptance: zero observed wrong-colour swaps on the test moments, keeper re-joined or at least no duplicate within 5 s, fewer track breaks, no new false joins.

## Order of work and timeboxes

1. Phase 0 benchmark numbers (~first 30 min).
2. Phase 1 ball detector/linker improvements and A/B (~next 90 min).
3. Phase 2 pose model benchmark/swap + timing (~next 60 min, likely download-dependent).
4. Phase 3 association/identity upgrade (~last 60-90 min).

Each phase ends with: `npm run typecheck`, a benchmark run pasted into the phase notes, and a short dated entry under `docs/clip-tracking-format.md` or the dated facts in `AGENTS.md` if a fact changed.

## Risks and fallbacks

- Model download or ONNX export unavailable: fall back to tunable code improvements (ball tiling/linking, tracker assignment, appearance descriptors) and record the negative result.
- Larger pose model too slow on the 2-core home server: keep it opt-in via env/model spec or stick with tuned RTMO-m.
- Only two clips is thin evidence: report exact per-clip numbers; do not generalize beyond them without a third clip.

## Open questions

- Which ball/pose candidate models are reachable from this machine is unknown until Phase 2 checks; the plan does not assume any specific new model exists.
- Should the evaluator script live under `scripts/` long-term or stay in `.scratch/`? Default: keep in `.scratch/` tonight, promote once it is known to be stable.
