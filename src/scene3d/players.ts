import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { clone as cloneRig } from "three/examples/jsm/utils/SkeletonUtils.js";
import { PERSON_HEIGHT, type Figure } from "../../shared/clip-scene3d-state";
import { kickLegAt, kickUpperAt, type Leg } from "../../shared/clip-players";
import { CLIP_FONT_FAMILY } from "../../shared/clip-scene";
import type { Vec3 } from "../../shared/clip-camera3d";
import { LIGHT_FROM } from "./grass-world";

/**
 * The solid players of the 3D replay (ticket scl-7rb.3): one rigged
 * mannequin per tracked person, in their kit, standing where the tracking
 * puts them, turned the way they move, legs in the gait their speed calls
 * for, a kick when the scene says they pass or shoot. Everything they do
 * comes from the scene state's `Figure.body` (shared/clip-players.ts); this
 * file only poses and draws.
 *
 * The rig is Quaternius's Universal Animation Library mannequin (CC0 1.0,
 * public/scene3d/LICENSE.md), packed with its idle, walk, jog, sprint and
 * crouch-idle / crouch-forward loops by scripts/player-model/pack.mjs. The
 * kit is painted by a MeshStandardMaterial whose fragment shader reads
 * per-vertex region weights (skin, hair, shirt, shorts, socks, boots)
 * computed once from the bind pose, and layers trim collars, sleeve cuffs,
 * shorts side stripes, sock hoops, a woven shirt texture and shaded skin,
 * hair and soles; appearance (skin, hair, boots, height) is deterministic
 * from the scene's shirt number + kit when identified, else the track id.
 * The shirt number is a small textured card on the upper back, riding the
 * chest bone. The ball of a solid-player frame is a 3D sphere with a panel
 * texture, depth-tested with the players instead of a 2D disc.
 *
 * Poses are set, never stepped: every loop's time is written from the
 * state, so a frame drawn twice is the same frame. The view adds the
 * procedural layers on top of the mixed gait: the root leans into speed
 * and acceleration and banks through turns; the upper spine, neck and head
 * turn toward the ball; the kick is keyed by hand (the pack has no kick
 * loop), the striking thigh, shin and foot turned to absolute angles in the
 * body's frame while the spine twists/leans and the arms counter-swing; and
 * the procedural bones are put back to their gait pose before the next mix
 * (the mixer only rewrites a bone whose animated value changed, so a
 * standing player's kick would otherwise pile onto the last frame's).
 */

export const PLAYER_MODEL_URL = "/scene3d/player.glb";

/** The rig's height in the bind pose (metres), measured. */
const RIG_HEIGHT = 1.83;

const SKIN_TONES = ["#c98d68", "#8d5a3c", "#e0ac8a", "#5e3b28", "#b47b58", "#d7a07f", "#6d4530"];
const HAIR = ["#22180f", "#3b2618", "#0f0d0c", "#6b4a2b", "#a67b52", "#4b4038"];
const BOOTS = ["#141414", "#141414", "#f2f2f2", "#141414", "#f2f2f2", "#d7a928", "#3a63d8", "#d83a4a"];

/** One player's colours for the kit shader. */
type KitPalette = { shirt: string; shorts: string; socks: string; trim: string; skin: string; hair: string; boots: string };

/** Smooth 0..1 ramp with a soft S curve. */
const ramp = (from: number, to: number, value: number): number => {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/**
 * Per-vertex region weights in the bind pose (0..1 each, summing to 1) for a
 * vertex owned by `bone` at bind position (x, y, z): shirt, shorts, socks,
 * skin, hair, boots. Smooth ramps at the sleeve, waist, shorts, knee and
 * sock edges let the fragment shader blend seams instead of cutting whole
 * triangles into ragged steps.
 */
const regionWeights = (bone: string, x: number, y: number, z: number): [number, number, number, number, number, number] => {
  const ax = Math.abs(x);
  const shirt = (weight = 1) => [weight, 0, 0, 1 - weight, 0, 0] as [number, number, number, number, number, number];
  const shorts = (weight = 1) => [0, weight, 0, 1 - weight, 0, 0] as [number, number, number, number, number, number];
  const socks = (weight = 1) => [0, 0, weight, 1 - weight, 0, 0] as [number, number, number, number, number, number];
  if (bone.startsWith("DEF-head")) {
    const top = ramp(1.715, 1.755, y);
    const back = (1 - ramp(-0.055, -0.015, z)) * ramp(1.615, 1.665, y);
    const hair = Math.min(1, Math.max(top, back));
    return [0, 0, 0, 1 - hair, hair, 0];
  }
  if (bone.startsWith("DEF-neck")) return shirt(ramp(1.495, 1.535, y));
  if (/DEF-(forearm|hand|thumb|f_)/.test(bone)) return [0, 0, 0, 1, 0, 0];
  if (bone.startsWith("DEF-upper_arm")) return shirt(1 - ramp(0.285, 0.335, ax));
  if (bone.startsWith("DEF-shoulder") || bone.startsWith("DEF-spine")) return [1, 0, 0, 0, 0, 0];
  if (bone.startsWith("DEF-hips")) return shirt(ramp(0.94, 0.985, y));
  if (bone.startsWith("DEF-thigh")) return shorts(ramp(0.555, 0.605, y));
  if (bone.startsWith("DEF-shin")) return socks(1 - ramp(0.445, 0.495, y));
  if (bone.startsWith("DEF-foot") || bone.startsWith("DEF-toe")) return [0, 0, 0, 0, 0, 1];
  return shirt(ramp(0.94, 0.985, y));
};

/** Adds the kit region attributes to a skinned mesh's geometry (once, in the template). */
const paintRegions = (mesh: THREE.SkinnedMesh): void => {
  const geometry = mesh.geometry;
  geometry.clearGroups();
  const position = geometry.attributes["position"] as THREE.BufferAttribute;
  const skinIndex = geometry.attributes["skinIndex"] as THREE.BufferAttribute;
  const skinWeight = geometry.attributes["skinWeight"] as THREE.BufferAttribute;
  const count = position.count;
  const regionA = new Float32Array(count * 4);
  const regionB = new Float32Array(count * 2);
  for (let index = 0; index < count; index += 1) {
    let bone = 0;
    let weight = -1;
    for (let k = 0; k < 4; k += 1) {
      const w = skinWeight.getComponent(index, k);
      if (w > weight) {
        weight = w;
        bone = skinIndex.getComponent(index, k);
      }
    }
    const name = mesh.skeleton.bones[bone]?.name ?? "";
    const [shirt, shorts, socks, skin, hair, boots] = regionWeights(name, position.getX(index), position.getY(index), position.getZ(index));
    const sum = shirt + shorts + socks + skin + hair + boots || 1;
    regionA[index * 4] = shirt / sum;
    regionA[index * 4 + 1] = shorts / sum;
    regionA[index * 4 + 2] = socks / sum;
    regionA[index * 4 + 3] = skin / sum;
    regionB[index * 2] = hair / sum;
    regionB[index * 2 + 1] = boots / sum;
  }
  geometry.setAttribute("aRegionA", new THREE.BufferAttribute(regionA, 4));
  geometry.setAttribute("aRegionB", new THREE.BufferAttribute(regionB, 2));
};

/** Fragment logic injected after #include <color_fragment>; all colours arrive linear from THREE.Color uniforms. */
const KIT_FRAGMENT = /* glsl */ `
  vec3 kitColour = vec3(0.0);
  // Skin: a little lighter on limbs and face, darker in creases of the bind shading.
  vec3 kitSkin = uSkin * (0.92 + 0.08 * smoothstep(-0.1, 0.45, vBindPos.y));
  // Hair: darker at the back/lower hairline, slightly lighter on top.
  vec3 kitHair = uHair * (0.84 + 0.16 * smoothstep(1.62, 1.82, vBindPos.y));
  // Shirt: base, darker side panels, subtle woven pinstripe, trim collar and sleeve cuffs.
  vec3 kitShirt = uShirt;
  float sidePanel = smoothstep(0.09, 0.16, abs(vBindPos.x)) * smoothstep(0.97, 1.01, vBindPos.y) * (1.0 - smoothstep(1.36, 1.42, vBindPos.y));
  kitShirt *= 1.0 - 0.11 * sidePanel;
  kitShirt *= 1.0 + 0.025 * sin(vBindPos.x * 150.0) * sin(vBindPos.y * 150.0);
  float collar = (1.0 - smoothstep(0.055, 0.095, abs(vBindPos.x))) * smoothstep(1.43, 1.46, vBindPos.y) * (1.0 - smoothstep(1.49, 1.53, vBindPos.y));
  kitShirt = mix(kitShirt, uTrim, 0.88 * collar);
  float cuff = smoothstep(0.235, 0.262, abs(vBindPos.x)) * (1.0 - smoothstep(0.295, 0.325, abs(vBindPos.x))) * smoothstep(1.33, 1.39, vBindPos.y);
  kitShirt = mix(kitShirt, uTrim, 0.88 * cuff);
  // Shorts: base with an outer side stripe in the trim colour.
  vec3 kitShorts = uShorts;
  float shortStripe = smoothstep(0.118, 0.138, abs(vBindPos.x)) * (1.0 - smoothstep(0.158, 0.178, abs(vBindPos.x)));
  kitShorts = mix(kitShorts, uTrim, 0.62 * shortStripe);
  // Socks: base with a top hoop in the trim colour.
  vec3 kitSocks = uSocks;
  float sockHoop = smoothstep(0.418, 0.434, vBindPos.y) * (1.0 - smoothstep(0.458, 0.478, vBindPos.y));
  kitSocks = mix(kitSocks, uTrim, 0.9 * sockHoop);
  // Boots: darker sole.
  vec3 kitBoots = uBoots * (1.0 - 0.28 * (1.0 - smoothstep(0.028, 0.05, vBindPos.y)));
  kitColour = kitSkin * vRegionA.w + kitHair * vRegionB.x + kitShirt * vRegionA.x + kitShorts * vRegionA.y + kitSocks * vRegionA.z + kitBoots * vRegionB.y;
  diffuseColor.rgb = kitColour;
`;

type Model = {
  template: THREE.Group;
  clips: {
    idle: THREE.AnimationClip;
    walk: THREE.AnimationClip;
    jog: THREE.AnimationClip;
    sprint: THREE.AnimationClip;
    crouchIdle: THREE.AnimationClip;
    crouchFwd: THREE.AnimationClip;
  };
  /** Where the number card sits, in the chest bone's space. */
  numberMatrix: THREE.Matrix4;
  /** Each leg's thigh, shin and foot in the bind pose (legs hanging straight down), in the rig's own space. */
  legRest: Record<Leg, THREE.Quaternion[]>;
};

/** The kicking leg's bones, hip to ankle. */
const LEG_BONES: Record<Leg, string[]> = { left: ["DEF-thighL", "DEF-shinL", "DEF-footL"], right: ["DEF-thighR", "DEF-shinR", "DEF-footR"] };

/** Bones whose pose the view edits after the gait mixer (restored before every mix, then reposed). */
const PROCEDURAL_BONES = [
  "DEF-thighL",
  "DEF-shinL",
  "DEF-footL",
  "DEF-thighR",
  "DEF-shinR",
  "DEF-footR",
  "DEF-spine001",
  "DEF-spine002",
  "DEF-spine003",
  "DEF-neck",
  "DEF-head",
  "DEF-upper_armL",
  "DEF-forearmL",
  "DEF-upper_armR",
  "DEF-forearmR",
];

let model: Model | null = null;
let loading: Promise<void> | null = null;

const load = async (): Promise<void> => {
  const gltf = await new GLTFLoader().loadAsync(PLAYER_MODEL_URL);
  const clip = (name: string): THREE.AnimationClip => {
    const found = gltf.animations.find((animation) => animation.name === name);
    if (found === undefined) throw new Error(`player model: no ${name} clip`);
    return found;
  };
  const template = gltf.scene;
  let chestBack = -0.16;
  template.traverse((object) => {
    const mesh = object as THREE.SkinnedMesh;
    if (!mesh.isSkinnedMesh) return;
    paintRegions(mesh);
    const position = mesh.geometry.attributes["position"] as THREE.BufferAttribute;
    for (let index = 0; index < position.count; index += 1) {
      if (Math.abs(position.getX(index)) < 0.05 && Math.abs(position.getY(index) - 1.3) < 0.05) chestBack = Math.min(chestBack, position.getZ(index));
    }
  });
  // The number card: centred on the upper back, just off the shirt, facing back; held in the chest bone's space.
  let chest: THREE.Bone | null = null;
  let inverse: THREE.Matrix4 | null = null;
  template.traverse((object) => {
    const mesh = object as THREE.SkinnedMesh;
    if (!mesh.isSkinnedMesh || chest !== null) return;
    const index = mesh.skeleton.bones.findIndex((bone) => bone.name === "DEF-spine003");
    if (index >= 0) {
      chest = mesh.skeleton.bones[index]!;
      inverse = mesh.skeleton.boneInverses[index]!;
    }
  });
  if (chest === null || inverse === null) throw new Error("player model: no chest bone");
  template.updateMatrixWorld(true);
  const rootInverse = template.getWorldQuaternion(new THREE.Quaternion()).invert();
  const rest = (name: string): THREE.Quaternion => {
    const bone = template.getObjectByName(name);
    if (bone === undefined) throw new Error(`player model: no ${name} bone`);
    return rootInverse.clone().multiply(bone.getWorldQuaternion(new THREE.Quaternion()));
  };
  const card = new THREE.Matrix4().compose(new THREE.Vector3(0, 1.29, chestBack - 0.012), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI), new THREE.Vector3(1, 1, 1));
  model = {
    template,
    clips: {
      idle: clip("Idle_Loop"),
      walk: clip("Walk_Loop"),
      jog: clip("Jog_Fwd_Loop"),
      sprint: clip("Sprint_Loop"),
      crouchIdle: clip("Crouch_Idle_Loop"),
      crouchFwd: clip("Crouch_Fwd_Loop"),
    },
    numberMatrix: new THREE.Matrix4().multiplyMatrices(inverse, card),
    legRest: { left: LEG_BONES.left.map(rest), right: LEG_BONES.right.map(rest) },
  };
};

/** Loads the rig once per page; resolves when solid players can be drawn (rejects when the model cannot be loaded). */
export const ensurePlayerModel = (): Promise<void> => {
  if (loading === null) {
    loading = load().catch((error: unknown) => {
      loading = null;
      throw error;
    });
  }
  return loading;
};

export const playerModelReady = (): boolean => model !== null;

// ---------- one player ----------

type Instance = {
  root: THREE.Group;
  rig: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  actions: {
    idle: THREE.AnimationAction;
    walk: THREE.AnimationAction;
    jog: THREE.AnimationAction;
    sprint: THREE.AnimationAction;
    crouchIdle: THREE.AnimationAction;
    crouchFwd: THREE.AnimationAction;
  };
  meshes: THREE.SkinnedMesh[];
  bones: Map<string, THREE.Bone>;
  legs: Record<Leg, THREE.Bone[]>;
  /** The bones the view edits procedurally, and their gait pose as the mixer last wrote it. */
  procedural: THREE.Bone[];
  gaitPose: THREE.Quaternion[];
  card: THREE.Mesh;
  dress: string;
  /** PERSON_HEIGHT / RIG_HEIGHT; the pose multiplies this by the player's own build factor. */
  baseScale: number;
};

const scratch = { rig: new THREE.Quaternion(), parent: new THREE.Quaternion(), target: new THREE.Quaternion(), turn: new THREE.Quaternion(), axis: new THREE.Vector3(1, 0, 0) };
const rigScratch = {
  rigInv: new THREE.Quaternion(),
  parent: new THREE.Quaternion(),
  parentRig: new THREE.Quaternion(),
  parentRigInv: new THREE.Quaternion(),
  delta: new THREE.Quaternion(),
  local: new THREE.Quaternion(),
};
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);

/** Rotates one bone (and its children) by `angle` about an axis of the rig's own frame, on top of its current pose. */
const rotateRig = (instance: Instance, bone: THREE.Bone, axis: THREE.Vector3, angle: number): void => {
  if (Math.abs(angle) < 1e-5 || bone.parent === null) return;
  bone.parent.updateWorldMatrix(true, false);
  instance.rig.getWorldQuaternion(rigScratch.rigInv).invert();
  bone.parent.getWorldQuaternion(rigScratch.parent);
  rigScratch.parentRig.copy(rigScratch.parent).premultiply(rigScratch.rigInv);
  rigScratch.parentRigInv.copy(rigScratch.parentRig).invert();
  rigScratch.delta.setFromAxisAngle(axis, angle);
  // qLocal' = parentRig^-1 * delta * parentRig * qLocal
  rigScratch.local.copy(rigScratch.parentRigInv).multiply(rigScratch.delta).multiply(rigScratch.parentRig).multiply(bone.quaternion);
  bone.quaternion.copy(rigScratch.local);
  bone.updateMatrixWorld(true);
};

/**
 * Lays the kick's striking leg over the gait pose: thigh, shin and foot
 * turned about the body's sideways axis (the rig's x; a positive turn
 * swings a hanging limb back) to the kick's angles from their bind pose,
 * blended in by the kick's weight; the torso twists and leans with the
 * strike and the arms counter-swing (kickUpperAt, shared/clip-players.ts).
 */
const poseKick = (instance: Instance, leg: Leg, s: number): void => {
  if (model === null) return;
  const { thigh, knee, toes, weight } = kickLegAt(s);
  if (weight <= 0) return;
  // Swing forward of straight down: thigh, then the shin bent back from it at the knee, then the toes pointed.
  const angles = [-thigh, knee - thigh, knee - thigh + toes];
  instance.rig.getWorldQuaternion(scratch.rig).invert();
  instance.legs[leg].forEach((bone, index) => {
    if (bone.parent === null) return;
    scratch.target.setFromAxisAngle(scratch.axis, angles[index]!).multiply(model!.legRest[leg][index]!);
    // The parent's turn in the rig's space; the bone's local turn reaching the target from it.
    scratch.parent.copy(scratch.rig).multiply(bone.parent.getWorldQuaternion(scratch.turn));
    scratch.target.premultiply(scratch.parent.invert());
    // The knee and ankle lead the thigh into and out of the kick, so the swing lifts the foot clear of the grass.
    bone.quaternion.slerp(scratch.target, index === 0 ? weight : 1 - (1 - weight) ** 2);
    bone.updateMatrixWorld(true);
  });
  const upper = kickUpperAt(s);
  // The torso turns and leans into the strike, distributed up the spine.
  const twist = (leg === "right" ? 1 : -1) * upper.twist;
  const spine: [string, number][] = [
    ["DEF-spine001", 0.22],
    ["DEF-spine002", 0.34],
    ["DEF-spine003", 0.44],
  ];
  for (const [name, share] of spine) {
    const bone = instance.bones.get(name);
    if (bone === undefined) continue;
    rotateRig(instance, bone, AXIS_Y, twist * share);
    rotateRig(instance, bone, AXIS_X, upper.lean * share);
  }
  // Arms counter-swing: the arm opposite the striking leg comes forward, the same-side arm goes back.
  const forwardArm = instance.bones.get(leg === "right" ? "DEF-upper_armL" : "DEF-upper_armR");
  const backArm = instance.bones.get(leg === "right" ? "DEF-upper_armR" : "DEF-upper_armL");
  if (forwardArm !== undefined) rotateRig(instance, forwardArm, AXIS_X, -upper.arm);
  if (backArm !== undefined) rotateRig(instance, backArm, AXIS_X, upper.arm * 0.68);
};

/** Turns the upper spine, neck and head toward the ball, keeping the body's own direction. */
const poseLook = (instance: Instance, body: Figure["body"], ball: Vec3 | null): void => {
  if (ball === null) return;
  const dx = ball[0] - body.at[0];
  const dy = ball[1] - (body.at[1] + 1.52);
  const dz = ball[2] - body.at[2];
  const f = body.facing;
  const lx = dx * Math.cos(f) - dz * Math.sin(f);
  const lz = dx * Math.sin(f) + dz * Math.cos(f);
  const horizontal = Math.hypot(lx, lz);
  if (horizontal < 0.25 && Math.abs(dy) < 0.2) return;
  const yaw = Math.max(-0.9, Math.min(0.9, Math.atan2(lx, lz)));
  const pitch = Math.max(-0.4, Math.min(0.34, -Math.atan2(dy, Math.max(0.3, horizontal))));
  const yawShare: [string, number][] = [
    ["DEF-spine001", 0.12],
    ["DEF-spine002", 0.16],
    ["DEF-spine003", 0.2],
    ["DEF-neck", 0.2],
    ["DEF-head", 0.32],
  ];
  for (const [name, share] of yawShare) {
    const bone = instance.bones.get(name);
    if (bone !== undefined) rotateRig(instance, bone, AXIS_Y, yaw * share);
  }
  const pitchShare: [string, number][] = [
    ["DEF-spine002", 0.1],
    ["DEF-spine003", 0.18],
    ["DEF-neck", 0.28],
    ["DEF-head", 0.44],
  ];
  for (const [name, share] of pitchShare) {
    const bone = instance.bones.get(name);
    if (bone !== undefined) rotateRig(instance, bone, AXIS_X, pitch * share);
  }
};

/** Whether the house font is loaded (the shirt numbers are drawn in it). */
const fontReady = (): boolean => {
  if (typeof document === "undefined" || document.fonts === undefined) return true;
  // ensureSceneFont adds the face only once it has loaded.
  for (const face of document.fonts) if (face.family.replace(/["']/g, "") === CLIP_FONT_FAMILY && face.status === "loaded") return true;
  return false;
};

const hash = (id: number, salt: number): number => {
  const x = Math.sin(id * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
};

/** A stable numeric seed from a shirt number + kit key, so an identified player keeps their look across tracks and cuts. */
const textSeed = (text: string): number => {
  let value = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 16777619);
  }
  return Math.abs(value);
};

/**
 * The look of a figure: deterministic from their shirt number + kit when the
 * scene identifies them, else from the tracking id. Returns the kit palette
 * plus a height factor (0.965..1.035, all players are no longer 1.80 m tall).
 */
const lookOf = (figure: Figure): { palette: KitPalette; height: number; key: string } => {
  const { kit, number } = figure.body;
  const seed = number !== null ? textSeed(`${kit.shirt}|${kit.shorts}|${kit.socks}|${number}`) : figure.id * 7919 + textSeed(`${kit.shirt}|${kit.shorts}`);
  const skin = SKIN_TONES[Math.floor(hash(seed, 1) * SKIN_TONES.length)]!;
  const hair = HAIR[Math.floor(hash(seed, 2) * HAIR.length)]!;
  const boots = BOOTS[Math.floor(hash(seed, 3) * BOOTS.length)]!;
  const height = 0.965 + 0.07 * hash(seed, 4);
  const palette: KitPalette = { shirt: kit.shirt, shorts: kit.shorts, socks: kit.socks, trim: kit.number, skin, hair, boots };
  return { palette, height, key: `${palette.shirt}|${palette.shorts}|${palette.socks}|${palette.trim}|${skin}|${hair}|${boots}|${height.toFixed(3)}` };
};

// ---------- the crowd ----------

/**
 * Every player of a frame, drawn into its own transparent canvas so the
 * view can lay it between the graphics on the grass (under the players)
 * and the labels (over them), together with the 3D ball.
 */
export class PlayerCrowd {
  readonly canvas: HTMLCanvasElement;
  private readonly gl: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly instances = new Map<number, Instance>();
  private readonly materials = new Map<string, THREE.MeshStandardMaterial>();
  private readonly cards = new Map<string, THREE.MeshStandardMaterial>();
  private readonly cardGeometry = new THREE.PlaneGeometry(0.2, 0.24);
  private readonly ballMesh: THREE.Mesh;
  private readonly ballGeometry = new THREE.SphereGeometry(0.11, 24, 16);

  constructor(width: number, height: number) {
    this.canvas = document.createElement("canvas");
    this.gl = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true, powerPreference: "high-performance" });
    this.gl.setPixelRatio(1);
    this.gl.setSize(width, height, false);
    this.gl.setClearColor(0x000000, 0);
    this.gl.outputColorSpace = THREE.SRGBColorSpace;
    // The world's daylight, brighter on the players so a kit's measured colour reads as itself.
    this.scene.add(this.hemisphere);
    this.sun.position.set(LIGHT_FROM[0] * 100, LIGHT_FROM[1] * 100, LIGHT_FROM[2] * 100);
    this.scene.add(this.sun);
    this.ballMesh = new THREE.Mesh(this.ballGeometry, this.ballMaterial());
    this.ballMesh.visible = false;
    this.scene.add(this.ballMesh);
  }

  /** The ball: a white sphere mapped with dark panel patches (equirectangular canvas texture). */
  private ballMaterial(): THREE.MeshStandardMaterial {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 128;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#f3f3ee";
    ctx.fillRect(0, 0, 256, 128);
    const patch = (cx: number, cy: number, radius: number, sides = 5, spin = 0) => {
      ctx.beginPath();
      for (let i = 0; i < sides; i += 1) {
        const a = spin + (i / sides) * Math.PI * 2;
        const x = cx + Math.cos(a) * radius;
        const y = cy + Math.sin(a) * radius;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = "#181818";
      ctx.fill();
    };
    // Rows of pentagons, staggered; each row wraps horizontally so the sphere's seam has no gap.
    for (let row = 0; row < 4; row += 1) {
      const y = 18 + row * 31;
      const offset = row % 2 === 0 ? 0 : 32;
      for (let col = 0; col < 5; col += 1) {
        const x = offset + col * 64;
        for (const wrap of [-256, 0, 256]) patch(x + wrap, y, 11, 5, row * 0.4 + col * 0.3);
      }
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    return new THREE.MeshStandardMaterial({ map: texture, roughness: 0.55, metalness: 0 });
  }

  /** One kit material per distinct palette, painted by the bind-position fragment shader. */
  private kitMaterial(palette: KitPalette, key: string): THREE.MeshStandardMaterial {
    let material = this.materials.get(key);
    if (material === undefined) {
      material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82, metalness: 0 });
      material.onBeforeCompile = (shader) => {
        const colors: [string, string][] = [
          ["uShirt", palette.shirt],
          ["uShorts", palette.shorts],
          ["uSocks", palette.socks],
          ["uTrim", palette.trim],
          ["uSkin", palette.skin],
          ["uHair", palette.hair],
          ["uBoots", palette.boots],
        ];
        for (const [uniform, value] of colors) shader.uniforms[uniform] = { value: new THREE.Color(value) };
        shader.vertexShader = shader.vertexShader
          .replace(
            "#include <common>",
            "#include <common>\nattribute vec4 aRegionA;\nattribute vec2 aRegionB;\nvarying vec4 vRegionA;\nvarying vec2 vRegionB;\nvarying vec3 vBindPos;",
          )
          .replace("#include <begin_vertex>", "#include <begin_vertex>\nvRegionA = aRegionA;\nvRegionB = aRegionB;\nvBindPos = position;");
        shader.fragmentShader = shader.fragmentShader
          .replace(
            "#include <common>",
            "#include <common>\nvarying vec4 vRegionA;\nvarying vec2 vRegionB;\nvarying vec3 vBindPos;\nuniform vec3 uShirt;\nuniform vec3 uShorts;\nuniform vec3 uSocks;\nuniform vec3 uTrim;\nuniform vec3 uSkin;\nuniform vec3 uHair;\nuniform vec3 uBoots;",
          )
          .replace("#include <color_fragment>", `#include <color_fragment>\n${KIT_FRAGMENT}`);
      };
      material.customProgramCacheKey = () => "scoreline-kit-v1";
      this.materials.set(key, material);
    }
    return material;
  }

  private readonly hemisphere = new THREE.HemisphereLight("#f3eee4", "#4a6a40", 2.3);
  private readonly sun = new THREE.DirectionalLight("#fff0d8", 2.5);

  /**
   * The light the players stand in: on the dark-grey pitch a neutral white
   * light with a grey bounce from below, so no green tint creeps into the
   * kits; elsewhere the warm grass daylight with its green bounce.
   */
  setLight(neutral: boolean): void {
    this.hemisphere.color.set(neutral ? "#f6f6f6" : "#f3eee4");
    this.hemisphere.groundColor.set(neutral ? "#606264" : "#4a6a40");
    this.sun.color.set(neutral ? "#ffffff" : "#fff0d8");
  }

  resize(width: number, height: number): void {
    this.gl.setSize(width, height, false);
  }

  dispose(): void {
    for (const instance of this.instances.values()) instance.mixer.stopAllAction();
    for (const material of this.materials.values()) material.dispose();
    for (const material of this.cards.values()) {
      material.map?.dispose();
      material.dispose();
    }
    this.cardGeometry.dispose();
    (this.ballMesh.material as THREE.Material).dispose();
    this.ballGeometry.dispose();
    this.gl.dispose();
  }

  /** The number on the back: the kit's number colour on a transparent card, a thin outline in the shirt's colour. */
  private cardMaterial(number: string, colour: string, shirt: string): THREE.MeshStandardMaterial {
    // A card drawn before the font arrived is redrawn once it has (the key changes).
    const key = `${number}|${colour}|${shirt}|${fontReady()}`;
    let material = this.cards.get(key);
    if (material === undefined) {
      const canvas = document.createElement("canvas");
      canvas.width = 100;
      canvas.height = 120;
      const ctx = canvas.getContext("2d")!;
      ctx.font = `600 ${number.length > 2 ? 62 : 96}px ${CLIP_FONT_FAMILY}, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineWidth = 6;
      ctx.lineJoin = "round";
      ctx.strokeStyle = shirt;
      ctx.strokeText(number, 50, 64);
      ctx.fillStyle = colour;
      ctx.fillText(number, 50, 64);
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      material = new THREE.MeshStandardMaterial({ map: texture, transparent: true, alphaTest: 0.4, roughness: 0.8, metalness: 0, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
      this.cards.set(key, material);
    }
    return material;
  }

  private instance(id: number): Instance | null {
    const found = this.instances.get(id);
    if (found !== undefined) return found;
    if (model === null) return null;
    const rig = cloneRig(model.template);
    const root = new THREE.Group();
    root.add(rig);
    const scale = PERSON_HEIGHT / RIG_HEIGHT;
    rig.scale.setScalar(scale);
    const mixer = new THREE.AnimationMixer(rig);
    const action = (clip: THREE.AnimationClip) => {
      const made = mixer.clipAction(clip);
      made.play();
      return made;
    };
    const actions = {
      idle: action(model.clips.idle),
      walk: action(model.clips.walk),
      jog: action(model.clips.jog),
      sprint: action(model.clips.sprint),
      crouchIdle: action(model.clips.crouchIdle),
      crouchFwd: action(model.clips.crouchFwd),
    };
    const meshes: THREE.SkinnedMesh[] = [];
    const bones = new Map<string, THREE.Bone>();
    rig.traverse((object) => {
      const mesh = object as THREE.SkinnedMesh;
      if (mesh.isSkinnedMesh) {
        meshes.push(mesh);
        // A generous fixed bound (the rig in any pose), so culling never asks for the skinned bounds.
        mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0.9, 0), 1.4);
      }
      if ((object as THREE.Bone).isBone) bones.set(object.name, object as THREE.Bone);
    });
    const chest = bones.get("DEF-spine003");
    const leg = (names: string[]): THREE.Bone[] =>
      names.map((name) => {
        const bone = bones.get(name);
        if (bone === undefined) throw new Error(`player model: missing ${name}`);
        return bone;
      });
    const legs = { left: leg(LEG_BONES.left), right: leg(LEG_BONES.right) };
    const procedural = PROCEDURAL_BONES.map((name) => {
      const bone = bones.get(name);
      if (bone === undefined) throw new Error(`player model: missing ${name}`);
      return bone;
    });
    if (chest === undefined) throw new Error("player model: missing bones");
    const card = new THREE.Mesh(this.cardGeometry);
    card.matrixAutoUpdate = false;
    card.matrix.copy(model.numberMatrix);
    card.visible = false;
    chest.add(card);
    const gaitPose = procedural.map((bone) => bone.quaternion.clone());
    root.rotation.order = "YXZ";
    const made: Instance = { root, rig, mixer, actions, meshes, bones, legs, procedural, gaitPose, card, dress: "", baseScale: scale };
    this.scene.add(root);
    this.instances.set(id, made);
    return made;
  }

  /** Poses every figure (hiding players not in this frame) and draws them through `camera`. */
  render(figures: readonly Figure[], camera: THREE.Camera, ball: Vec3 | null = null): void {
    const shown = new Set<number>();
    if (model !== null) {
      for (const figure of figures) {
        const instance = this.instance(figure.id);
        if (instance === null) continue;
        shown.add(figure.id);
        this.pose(instance, figure, ball);
      }
    }
    for (const [id, instance] of this.instances) instance.root.visible = shown.has(id);
    if (ball === null) this.ballMesh.visible = false;
    else {
      this.ballMesh.visible = true;
      this.ballMesh.position.set(ball[0], ball[1], ball[2]);
      // Roll the panels as the ball travels (a deterministic function of its position, no accumulated state).
      this.ballMesh.rotation.set(ball[2] * 3.1, ball[0] * 2.4, 0.2);
    }
    this.gl.clear();
    this.gl.render(this.scene, camera);
  }

  private pose(instance: Instance, figure: Figure, ball: Vec3 | null): void {
    const { body } = figure;
    const { root, actions, mixer } = instance;
    // Feet on the grass: a sprint's loop dips a few centimetres below its own floor.
    root.position.set(body.at[0], body.gait.sprint * 0.045 + body.gait.jog * 0.01, body.at[2]);
    root.rotation.set(body.lean, body.facing, body.bank);
    root.visible = true;

    const set = (action: THREE.AnimationAction, weight: number, time: number) => {
      action.enabled = true;
      action.setEffectiveTimeScale(0);
      action.setEffectiveWeight(weight);
      action.time = time;
    };
    set(actions.idle, body.gait.idle, body.loops.idle % actions.idle.getClip().duration);
    set(actions.walk, body.gait.walk, body.loops.walk * actions.walk.getClip().duration);
    set(actions.jog, body.gait.jog, body.loops.jog * actions.jog.getClip().duration);
    set(actions.sprint, body.gait.sprint, body.loops.sprint * actions.sprint.getClip().duration);
    set(actions.crouchIdle, body.gait.crouchIdle, (body.loops.crouchIdle % 1) * actions.crouchIdle.getClip().duration);
    set(actions.crouchFwd, body.gait.crouchFwd, body.loops.crouchFwd * actions.crouchFwd.getClip().duration);
    // The procedural bones back to the gait pose the mixer last wrote: it skips a bone whose animated value did not change.
    instance.procedural.forEach((bone, index) => bone.quaternion.copy(instance.gaitPose[index]!));
    mixer.update(0);
    instance.procedural.forEach((bone, index) => instance.gaitPose[index]!.copy(bone.quaternion));
    root.updateMatrixWorld(true);

    if (body.kick !== null) poseKick(instance, body.kick.leg, body.kick.s);
    poseLook(instance, body, ball);

    const look = lookOf(figure);
    instance.rig.scale.setScalar(instance.baseScale * look.height);
    const kit = body.kit;
    const dress = `${look.key}|${body.number ?? ""}|${fontReady()}`;
    if (dress !== instance.dress) {
      const material = this.kitMaterial(look.palette, look.key);
      for (const mesh of instance.meshes) mesh.material = material;
      if (body.number !== null) {
        instance.card.material = this.cardMaterial(body.number, kit.number, kit.shirt);
        instance.card.visible = true;
      } else instance.card.visible = false;
      instance.dress = dress;
    }
  }
}
