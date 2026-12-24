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
 * kit is painted by cutting the mesh into skin, hair, shirt, shorts, socks
 * and boots by bone and height in the bind pose (the rig's one material is a
 * plain colour), so each region takes a plain material; the shirt number is
 * a small textured card on the upper back, riding the chest bone.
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

const REGIONS = ["skin", "hair", "shirt", "shorts", "socks", "boots"] as const;
type Region = (typeof REGIONS)[number];

const SKIN_TONES = ["#c98d68", "#8d5a3c", "#e0ac8a", "#5e3b28", "#b47b58"];
const HAIR = ["#22180f", "#3b2618", "#0f0d0c", "#6b4a2b"];
const BOOTS = "#141414";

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

/** Which region a vertex of the bind pose belongs to (rig facing +z, 1.83 m tall, T-pose). */
const regionOf = (bone: string, x: number, y: number, z: number): Region => {
  const ax = Math.abs(x);
  if (bone.startsWith("DEF-head")) return y > 1.74 || (y > 1.63 && z < -0.03) ? "hair" : "skin";
  if (bone.startsWith("DEF-neck")) return y > 1.52 ? "skin" : "shirt";
  if (/DEF-(forearm|hand|thumb|f_)/.test(bone)) return "skin";
  if (bone.startsWith("DEF-upper_arm")) return ax < 0.33 ? "shirt" : "skin";
  if (bone.startsWith("DEF-shoulder") || bone.startsWith("DEF-spine")) return "shirt";
  if (bone.startsWith("DEF-hips")) return y > 0.96 ? "shirt" : "shorts";
  if (bone.startsWith("DEF-thigh")) return y > 0.58 ? "shorts" : "skin";
  if (bone.startsWith("DEF-shin")) return y > 0.47 ? "skin" : "socks";
  if (bone.startsWith("DEF-foot") || bone.startsWith("DEF-toe")) return "boots";
  return y > 0.96 ? "shirt" : "shorts";
};

/** The mesh's triangles regrouped by region (one draw group per region, in REGIONS order). */
const splitByRegion = (mesh: THREE.SkinnedMesh): void => {
  const geometry = mesh.geometry.clone();
  const position = geometry.attributes["position"] as THREE.BufferAttribute;
  const skinIndex = geometry.attributes["skinIndex"] as THREE.BufferAttribute;
  const skinWeight = geometry.attributes["skinWeight"] as THREE.BufferAttribute;
  const region = new Uint8Array(position.count);
  for (let index = 0; index < position.count; index += 1) {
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
    region[index] = REGIONS.indexOf(regionOf(name, position.getX(index), position.getY(index), position.getZ(index)));
  }
  const source = geometry.index;
  const corners = source === null ? Array.from({ length: position.count }, (_, index) => index) : Array.from(source.array as ArrayLike<number>);
  const buckets: number[][] = REGIONS.map(() => []);
  for (let index = 0; index + 2 < corners.length; index += 3) {
    const a = corners[index]!;
    const b = corners[index + 1]!;
    const c = corners[index + 2]!;
    // The triangle goes where two of its corners are (else its first corner's region).
    const ra = region[a]!;
    const rb = region[b]!;
    const rc = region[c]!;
    const r = rb === rc ? rb : ra;
    buckets[r]!.push(a, b, c);
  }
  const indices: number[] = [];
  geometry.clearGroups();
  buckets.forEach((bucket, index) => {
    if (bucket.length > 0) geometry.addGroup(indices.length, bucket.length, index);
    for (const corner of bucket) indices.push(corner);
  });
  geometry.setIndex(indices);
  mesh.geometry = geometry;
};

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
    splitByRegion(mesh);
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

// ---------- the crowd ----------

/**
 * Every player of a frame, drawn into its own transparent canvas so the
 * view can lay it between the graphics on the grass (under the players)
 * and the labels (over them).
 */
export class PlayerCrowd {
  readonly canvas: HTMLCanvasElement;
  private readonly gl: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly instances = new Map<number, Instance>();
  private readonly materials = new Map<string, THREE.MeshLambertMaterial>();
  private readonly cards = new Map<string, THREE.MeshLambertMaterial>();
  private readonly cardGeometry = new THREE.PlaneGeometry(0.2, 0.24);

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
    this.gl.dispose();
  }

  private material(colour: string): THREE.MeshLambertMaterial {
    let material = this.materials.get(colour);
    if (material === undefined) {
      material = new THREE.MeshLambertMaterial({ color: new THREE.Color(colour) });
      this.materials.set(colour, material);
    }
    return material;
  }

  /** The number on the back: the kit's number colour on a transparent card, a thin outline in the shirt's colour. */
  private cardMaterial(number: string, colour: string, shirt: string): THREE.MeshLambertMaterial {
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
      material = new THREE.MeshLambertMaterial({ map: texture, transparent: true, alphaTest: 0.4, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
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
    const made: Instance = { root, rig, mixer, actions, meshes, bones, legs, procedural, gaitPose, card, dress: "" };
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

    const kit = body.kit;
    const skin = SKIN_TONES[Math.floor(hash(figure.id, 1) * SKIN_TONES.length)]!;
    const hair = HAIR[Math.floor(hash(figure.id, 2) * HAIR.length)]!;
    const dress = `${kit.shirt}|${kit.shorts}|${kit.socks}|${kit.number}|${body.number ?? ""}|${fontReady()}`;
    if (dress !== instance.dress) {
      const colours: Record<Region, string> = { skin, hair, shirt: kit.shirt, shorts: kit.shorts, socks: kit.socks, boots: BOOTS };
      const materials = REGIONS.map((region) => this.material(colours[region]));
      for (const mesh of instance.meshes) mesh.material = materials;
      if (body.number !== null) {
        instance.card.material = this.cardMaterial(body.number, kit.number, kit.shirt);
        instance.card.visible = true;
      } else instance.card.visible = false;
      instance.dress = dress;
    }
  }
}
