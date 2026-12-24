# The 3D replay's player model

`public/scene3d/player.glb` is Quaternius's Universal Animation Library mannequin (CC0 1.0, see `public/scene3d/LICENSE.md`) with only the loops the replay plays: `Idle_Loop`, `Walk_Loop`, `Jog_Fwd_Loop`, `Sprint_Loop`, `Crouch_Idle_Loop`, `Crouch_Fwd_Loop`.

To rebuild it:

```bash
curl -LO https://raw.githubusercontent.com/J-Ponzo/gltf-universal-animation-library/HEAD/glTF/AnimationLibrary_Godot_Standard.gltf
curl -LO https://raw.githubusercontent.com/J-Ponzo/gltf-universal-animation-library/HEAD/glTF/AnimationLibrary_Godot_Standard.bin
node scripts/player-model/pack.mjs AnimationLibrary_Godot_Standard.gltf public/scene3d/player.glb
```

## Measured from the rig (2026-12-20)

These numbers live in code; re-measure them if the model changes.

- Height 1.83 m in the bind pose, facing +z, T-pose (`RIG_HEIGHT` in `src/scene3d/players.ts`).
- Metres per gait cycle, from the planted foot's travel: walk about 1.2, jog about 2.8, sprint about 2.6-3.3 (the sprint's feet spend more time in the air, so its planted travel under-reads), crouch forward about 1.5 (left leads, like walk); `GAITS` in `shared/clip-players.ts` uses 1.25, 2.8, 3.3 and 1.5.
- Where in each loop the left foot leads: walk 0, jog 0, sprint 0.875 (`GAITS[...].lead`), so blended gaits keep their feet in step.
- The sprint loop's feet dip about 4.5 cm below the floor and the jog's about 1 cm; the players are lifted by that share of the gait.
- The bind pose's body regions by height (shirt above 0.96 m, shorts to 0.58 m, knee skin to 0.47 m, socks to the ankle, sleeves to 0.33 m from the middle) are in `regionOf` in `src/scene3d/players.ts`.
- The kick (2026-12-20): the pack has no kick loop, so `poseKick` in `src/scene3d/players.ts` turns the striking thigh, shin and foot to the angles of `kickLegAt` (`shared/clip-players.ts`) from their bind pose. At the strike pose the ankle sits about 0.24 m ahead of the hips and 0.16 m up, the toe 0.37 m ahead, the leg 0.09 m to its side; the ball's centre meets it about 0.4 m ahead (`KICK_REACH`). Wind-up ankle about 0.3 m below the hip, follow-through ankle about 0.5 m below it, measured over the idle, walk, jog and sprint poses.
