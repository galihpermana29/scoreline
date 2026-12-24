# 3D model / kit upgrade - 2026-12-24

Second 3D pass, after the animation/motion pass. This pass attacks the flat mannequin look: ragged colour boundaries, flat untextured kits, identical body sizes, and the 2D ball disc.
All changes are uncommitted on top of the animation commit `42638c2`; artifacts are in `.scratch/3d-upgrade/`.

## Before / after videos

- `.scratch/3d-upgrade/out/kit-compare.mp4` - deaa 3D moment output 3.3-6.0 s, default camera, 1280x720, 25 fps, **before (left) | after (right)**.
- `.scratch/3d-upgrade/out/kit-close-compare.mp4` - deaa 3.6-4.6 s, fixed close camera, **before (left) | after (right)**.
- Stills: `kit1-deaa-4.30.png`, `kit1-deaa-4.90.png` (new close), `closekit-deaa-4.78.png` (very close seams/kit), `grasskit2-c0ca-5.00.png` (grass look), `kit-wide-cmp.png` / `kit-close-cmp.png` contact frames of the comparison videos.

## What changed

| Area | File | Change |
|---|---|---|
| Smooth kit regions | `src/scene3d/players.ts` | Removed the 6-way triangle bucket split (`splitByRegion`, which caused jagged shirt/shorts/skin seams). `paintRegions` now stores per-vertex bind-pose region weights (shirt, shorts, socks, skin, hair, boots) using smooth ramps at sleeve, waist, shorts, knee and sock edges; the fragment shader blends them across triangles. |
| Kit shader | `src/scene3d/players.ts` | Every player is drawn with one `MeshStandardMaterial` whose `onBeforeCompile` shader (`KIT_FRAGMENT`) paints: skin/hair tonal variation, woven shirt hint, darker side panels, trim collar + sleeve cuffs, shorts side stripe, sock top hoop, boot sole shading. One material per distinct palette; zero per-frame JS cost for colour logic. |
| Appearance consistency | `src/scene3d/players.ts` | Look is derived from shirt number + kit colours when the scene identifies a player (`lookOf` / `textSeed`), else the track id; skin/hair/boots palette now has more tones (including boots colour) and each player gets a body height factor 0.965..1.035 via rig scale. Number card switched to `MeshStandardMaterial`. |
| 3D ball | `src/scene3d/players.ts`, `src/scene3d/view.ts` | In solid-player frames the ball is now a 0.11 m sphere with a canvas pentagon-panel texture rendered in the same depth-tested WebGL pass as the players (rolls deterministically from its position). `Overlay.above` skips the old 2D white disc when solid players are active; stick figures keep the 2D disc. |
| Docs | `src/scene3d/players.ts` comments, `AGENTS.md` | Updated the player rendering description and dated fact. |

## Verification and cost

- `npm run typecheck`, `npm run build:server`, `npm run build` pass.
- Previews rendered on deaa and c0ca at the default grey look and `look: "grass"`; no shader or runtime errors.
- 69-frame 1280x720 SwiftShader 3D render took **15.33 s after vs 18.24 s before** in adjacent runs (the earlier 18.24 s run included browser startup variance; in any case no regression from the Standard material/shader or the extra sphere).
- Determinism unchanged: appearance, height, ball roll and kit colours are pure functions of scene state; no clocks or accumulated rotation.

## Known limits / next steps

- Still the low-poly Quaternius mannequin silhouette and faceless oval head; swapping the rig/mesh is the remaining big visual win (needs a permissively licensed football rig and animation set).
- Kit patterns are generic trim/details derived from the scene's existing `colour/shorts/socks/number` fields; real stripes/hoops/sashes need new optional `teams` style data (format change) or inference from footage.
- The ball texture is an approximate equirectangular pentagon pattern, not a precise truncated-icosahedron UV map; good at broadcast distance and close-ups up to a few metres.
- Players still lack real cast shadows (2D contact/blob shadows remain) and the renders still split world/overlay WebGL passes (unifying them remains the next rendering-architecture task).
- `3D_ANIMATION_UPGRADE_REPORT.md` / commit `42638c2` covers the motion pass; this report covers the model/kit pass only.
