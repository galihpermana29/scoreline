// Packs the 3D replay's player model (public/scene3d/player.glb) from
// Quaternius's Universal Animation Library (CC0 1.0, see LICENSE.md next to
// the output): the mannequin, its skin and only the clips the replay plays,
// as one binary glTF. Run once when the model changes:
//
//   node scripts/player-model/pack.mjs <AnimationLibrary_Godot_Standard.gltf> public/scene3d/player.glb
//
// The source is the glTF copy of the free "Standard" pack at
// https://github.com/J-Ponzo/gltf-universal-animation-library (glTF/), which
// is the itch.io download of 2025-06-10 unchanged.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const KEEP = ["Idle_Loop", "Walk_Loop", "Jog_Fwd_Loop", "Sprint_Loop", "Crouch_Idle_Loop", "Crouch_Fwd_Loop"];
const [input, output] = process.argv.slice(2);
if (input === undefined || output === undefined) {
  console.error("usage: node pack.mjs <source.gltf> <out.glb>");
  process.exit(2);
}
const doc = JSON.parse(readFileSync(input, "utf8"));
const bin = readFileSync(join(dirname(input), doc.buffers[0].uri));

doc.animations = doc.animations.filter((animation) => KEEP.includes(animation.name));
if (doc.animations.length !== KEEP.length) throw new Error(`missing clips: ${KEEP.filter((name) => !doc.animations.some((a) => a.name === name))}`);
// The second UV set is unused (no textures).
for (const mesh of doc.meshes) for (const primitive of mesh.primitives) delete primitive.attributes.TEXCOORD_1;

// Every accessor still referenced, renumbered; their buffer views copied into one new buffer.
const used = new Set();
const mark = (index) => index !== undefined && used.add(index);
for (const mesh of doc.meshes)
  for (const primitive of mesh.primitives) {
    Object.values(primitive.attributes).forEach(mark);
    mark(primitive.indices);
  }
for (const skin of doc.skins) mark(skin.inverseBindMatrices);
for (const animation of doc.animations)
  for (const sampler of animation.samplers) {
    mark(sampler.input);
    mark(sampler.output);
  }
const order = [...used].sort((a, b) => a - b);
const accessorIndex = new Map(order.map((old, index) => [old, index]));
const chunks = [];
let offset = 0;
const views = [];
const accessors = order.map((old) => {
  const accessor = { ...doc.accessors[old] };
  const view = doc.bufferViews[accessor.bufferView];
  const bytes = bin.subarray((view.byteOffset ?? 0), (view.byteOffset ?? 0) + view.byteLength);
  const pad = (4 - (offset % 4)) % 4;
  if (pad > 0) chunks.push(Buffer.alloc(pad));
  offset += pad;
  views.push({ buffer: 0, byteOffset: offset, byteLength: view.byteLength, ...(view.byteStride !== undefined ? { byteStride: view.byteStride } : {}), ...(view.target !== undefined ? { target: view.target } : {}) });
  chunks.push(bytes);
  offset += view.byteLength;
  accessor.bufferView = views.length - 1;
  return accessor;
});
const remap = (index) => (index === undefined ? undefined : accessorIndex.get(index));
for (const mesh of doc.meshes)
  for (const primitive of mesh.primitives) {
    for (const key of Object.keys(primitive.attributes)) primitive.attributes[key] = remap(primitive.attributes[key]);
    if (primitive.indices !== undefined) primitive.indices = remap(primitive.indices);
  }
for (const skin of doc.skins) if (skin.inverseBindMatrices !== undefined) skin.inverseBindMatrices = remap(skin.inverseBindMatrices);
for (const animation of doc.animations)
  for (const sampler of animation.samplers) {
    sampler.input = remap(sampler.input);
    sampler.output = remap(sampler.output);
  }
doc.accessors = accessors;
doc.bufferViews = views;
let body = Buffer.concat(chunks);
body = Buffer.concat([body, Buffer.alloc((4 - (body.length % 4)) % 4)]);
doc.buffers = [{ byteLength: body.length }];
doc.asset = { ...doc.asset, copyright: "Universal Animation Library by Quaternius (quaternius.com), CC0 1.0" };

let json = Buffer.from(JSON.stringify(doc));
json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + json.length + 8 + body.length, 8);
const chunk = (type, data) => {
  const head = Buffer.alloc(8);
  head.writeUInt32LE(data.length, 0);
  head.writeUInt32LE(type, 4);
  return Buffer.concat([head, data]);
};
writeFileSync(output, Buffer.concat([header, chunk(0x4e4f534a, json), chunk(0x004e4942, body)]));
console.log(`${output}: ${12 + 16 + json.length + body.length} bytes, clips ${KEEP.join(", ")}`);
