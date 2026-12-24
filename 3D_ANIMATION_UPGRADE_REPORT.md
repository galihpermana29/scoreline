# 3D animation / motion upgrade - first pass (2026-12-24)

Scope: make the existing solid footballers move more smoothly and alive before replacing the character model.
All changes are uncommitted; raw artifacts and previews are under `.scratch/3d-upgrade/`.

## Before / after videos

- `.scratch/3d-upgrade/out/anim-compare.mp4` - deaa 3D moment, output 3.3-6.0 s, 1280x720, 25 fps, default scene camera, **before (left) | after (right)**.
- `.scratch/3d-upgrade/out/anim-close-compare.mp4` - deaa, output 3.6-4.6 s, fixed close camera, **before (left) | after (right)**.
- Still pairs around the pass (kick) and close play are in `.scratch/3d-upgrade/out/` (`kickold-*` / `kicknew-*`, `old-close2-*` / `new-close3-*`).
- `.scratch/3d-upgrade/preview.mjs` renders stills from the Vite dev page; `render3d.mjs` renders a 3D-only frame range to mp4.

## What changed

| Area | Files | Change |
|---|---|---|
| New animation clips | `scripts/player-model/pack.mjs`, `public/scene3d/player.glb` | Added `Crouch_Idle_Loop` and `Crouch_Fwd_Loop` from the CC0 Quaternius Universal Animation Library pack (6 clips total, 742,732 -> 884,676 bytes). Measured crouch forward stride ~1.5 m per cycle, left leads like walk. |
| Motion smoothing | `shared/clip-players.ts` | Player positions are evaluated with a Catmull-Rom spline between analysis frames instead of linear segments; facing gets a light 3-tap smoothing; velocity, speed and facing feed new acceleration and turn-rate arrays (0.16 s window). |
| Facing / near-ball play | `shared/clip-players.ts` | A player within ~12 m of the ball who is not sprinting leans toward it (defensive side-on orientation); all players keep current movement-direction bias otherwise. |
| Backpedal | `shared/clip-players.ts` | When a player's local forward velocity is negative (< -30% of speed), the integrated gait phase runs backwards, so the existing loops step backward instead of moonwalking forward. |
| Jockey stance | `shared/clip-players.ts`, `shared/clip-scene3d-state.ts` | A side-on/backpedalling player within ~5.5 m of the ball blends a light crouch (max 55% of `Crouch_Fwd_Loop` / `Crouch_Idle_Loop`; suppressed while a kick is swinging). `GaitWeights` now has 6 weights; `loops` carries `crouchFwd`/`crouchIdle`. |
| Lean / bank | `shared/clip-scene3d-state.ts`, `src/scene3d/players.ts` | Root tilts forward with speed and acceleration (clamped -0.11..0.20 rad) and banks into turns (clamped +/-0.22 rad), applied with `YXZ` rotation order at the player root. |
| Look-at-ball | `src/scene3d/players.ts` | Upper spine, neck and head turn toward the ball (yaw max 0.9 rad total, pitch -0.4..0.34 rad, distributed across spine001-003/neck/head). Computed from the ball's world position and the body's facing. |
| Full-body kick | `shared/clip-players.ts`, `src/scene3d/players.ts` | Added `kickUpperAt` keyframes: torso twist/lean and opposite-arm counter-swing layered over the existing thigh/shin/foot kick. All procedural bones (legs, spine, neck, head, arms) are restored to the mixed gait pose before every `mixer.update(0)` so edits never pile up. |
| Docs | `docs/clip-pipeline.md`, `scripts/player-model/README.md`, `AGENTS.md` | Updated model clip list, crouch stride measurement and dated fact. |

## Verification and cost

- `npm run typecheck`, `npm run build:server`, `npm run build` pass.
- Previewed deaa (`4.0-6.4 s`, close views around the 38.22 s pass / kick) and c0ca frames without errors.
- Performance: 69 frames of the deaa 3D moment at 1280x720 rendered in **18.24 s before vs 18.21 s after** on the Mac (headless Chromium + SwiftShader, same machine back-to-back); no measurable render-time cost. The GLB is +142 KB; two extra animation actions exist but zero-weight actions are still evaluated by the mixer.
- Determinism preserved: all new values come from `motionOf` / `motionAt` / `sceneStateAt` data; no clocks are read in the view.

## Known limits / next steps

- Still the same low-poly Quaternius mannequin with flat `MeshLambertMaterial` regions; close-ups expose jagged shirt/shorts/skin boundaries from `splitByRegion` (the next character/model upgrade should replace this and add textured kits/material response).
- No foot IK / planted-foot locking yet; sliding is reduced only via accurate gait cadence and smoothing.
- The pack has no football-specific clips (besides the two crouch loops); headers, jumps, tackles, keeper dives and throw-ins would need either extra animation assets or procedural keys.
- Jockey is deliberately capped at 55% because the pack's crouch is a deep squat; tune visually before raising it.
- `TRACKING_UPGRADE_REPORT.md` covers the earlier tracking pass; this report covers only the 3D animation/motion pass.
