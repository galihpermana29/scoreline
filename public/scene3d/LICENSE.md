# player.glb

The 3D replay's footballers are the mannequin and the idle, walk, jog and sprint loops of the **Universal Animation Library** (free Standard version) by Quaternius ([quaternius.com](https://quaternius.com), [itch.io](https://quaternius.itch.io/universal-animation-library)).

Licence: **CC0 1.0 Universal** (public domain dedication), as stated in the pack's own licence file.
No attribution is required; it is given here anyway.

`player.glb` was packed from the pack's glTF copy at https://github.com/J-Ponzo/gltf-universal-animation-library (the itch.io download of 2025-06-10, unchanged) by `scripts/player-model/pack.mjs`, which keeps the mesh, the skin and the four loops the replay plays and drops the rest.
The kit colours, the shirt numbers and the kick are added at draw time by `src/scene3d/players.ts`; the file itself is unchanged apart from the dropped clips and the unused second UV set.
