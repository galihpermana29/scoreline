import * as THREE from "three";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { HALF_WIDTH, pitchToWorld, type Vec3 } from "../../shared/clip-camera3d";
import { parseHex, type GrassLook } from "../../shared/clip-grass";
import { pitchMarkings, PITCH_LENGTH, PITCH_WIDTH, type Vec2 } from "../../shared/clip-pitch";

/**
 * The daylight worlds of a 3D moment: the real grass (ticket scl-7rb.2)
 * and the dark-grey analysis pitch (scl-7rb.4, below). The real-grass world: the pitch in the
 * clip's own grass colours with its mowing stripes (shared/clip-grass.ts),
 * the painted markings as 12 cm white ribbons on the ground (true width, so
 * they thin out with distance exactly like the broadcast's), goals with
 * round posts lit by a soft warm key light, and plain dark stands round the
 * pitch under a neutral sky. The ground is unlit on purpose: its colours
 * are the footage's, so the cross-fade at the broadcast camera reads as
 * the same pitch.
 */

const GOAL_WIDTH = 7.32;
const GOAL_HEIGHT = 2.44;
const GOAL_DEPTH = 2;
/** A painted line is 12 cm wide (the Laws allow up to 12). */
const LINE_WIDTH = 0.12;
/** Grass round the lines before the stands: beside the touchlines and behind the goal lines. */
const SIDE_RUNOFF = 9;
const END_RUNOFF = 11;
export const GRASS_SKY = "#262c33";

/**
 * The dark-grey analysis pitch (`look: "grey"`, the default since ticket
 * scl-7rb.4): the same world as the grass with every colour neutral - an
 * even grey ground without mowing stripes, white lines, stands and sky in
 * lighter greys (no dark band round the pitch), and a white key light, so
 * the cut from the broadcast clearly reads as entering the analysis and
 * red, white, black and yellow kits all stand out.
 */
export const GREY_GROUND = "#6e7072";
export const GREY_SKY = "#9a9c9e";

/** The two daylight worlds: the grass in the clip's colours, and the dark-grey analysis pitch. */
export type DaylightStyle = "grass" | "grey";

type Palette = {
  line: string;
  mottle: number;
  /** The stands' foot wall, their lowest tier and their top tier. */
  stands: [string, string, string];
  hemisphere: [string, string, number];
  sun: [string, number];
};

const PALETTES: Record<DaylightStyle, Palette> = {
  grass: { line: "#eef1ea", mottle: 0.06, stands: ["#2b3035", "#1e2226", "#363b41"], hemisphere: ["#f3eee4", "#3a5a32", 1.6], sun: ["#fff0d8", 2.2] },
  grey: { line: "#f4f4f4", mottle: 0.025, stands: ["#5e6062", "#727476", "#8a8c8e"], hemisphere: ["#f4f4f4", "#5a5c5e", 1.7], sun: ["#ffffff", 2.1] },
};

/** The grey ground: one tone, no stripes. */
const GREY_GRASS: GrassLook = { base: GREY_GROUND, stripe: GREY_GROUND, axis: "none", width: 10, phase: 0, measured: false };
/** The direction the key light comes from (world, towards the light), shared with the 2D shadows. */
export const LIGHT_FROM: Vec3 = [0.55, 0.75, 0.37];

const vertexShader = /* glsl */ `
varying vec2 vPitch;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vPitch = vec2(world.x + ${(PITCH_LENGTH / 2).toFixed(3)}, world.z + ${(PITCH_WIDTH / 2).toFixed(3)});
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;

const fragmentShader = /* glsl */ `
uniform vec3 uBase;
uniform vec3 uStripe;
uniform float uAxis;
uniform float uWidth;
uniform float uPhase;
uniform float uMottle;
varying vec2 vPitch;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
// The integral of the light-stripe indicator (light where mod(x, 2w) < w) from 0 to x.
float lightUpTo(float x, float w) { return floor(x / (2.0 * w)) * w + min(mod(x, 2.0 * w), w); }

void main() {
  vec3 colour = uBase;
  // The mown area: the stripes stop a few metres past the lines.
  vec2 inside = step(vec2(-3.0), vPitch) * step(vPitch, vec2(${(PITCH_LENGTH + 3).toFixed(1)}, ${(PITCH_WIDTH + 3).toFixed(1)}));
  float mown = inside.x * inside.y;
  if (uAxis > 0.5 && mown > 0.5) {
    float c = (uAxis < 1.5 ? vPitch.x : vPitch.y) - uPhase + 400.0 * uWidth;
    // Box-filtered over the pixel's footprint (and a soft 0.3 m mowing edge), so the stripes never shimmer far away.
    float h = max(fwidth(c) * 0.5, 0.15);
    float light = (lightUpTo(c + h, uWidth) - lightUpTo(c - h, uWidth)) / (2.0 * h);
    colour = mix(uBase, uStripe, light);
  } else if (mown < 0.5) {
    colour = uBase * 0.96;
  }
  // Mottled grass: broad patches plus a fine grain that fades out before it can alias.
  float fine = 1.0 - smoothstep(0.04, 0.16, fwidth(vPitch.x));
  float n = noise(vPitch * 0.31) * 0.5 + noise(vPitch * 1.3) * 0.3 + noise(vPitch * 7.0) * 0.2 * fine + 0.1 * (1.0 - fine);
  colour *= 1.0 - uMottle * 0.5 + uMottle * n;
  gl_FragColor = vec4(colour, 1.0);
}
`;

const srgb = (hex: string): THREE.Vector3 => {
  const [r, g, b] = parseHex(hex);
  return new THREE.Vector3(r / 255, g / 255, b / 255);
};

/** A ribbon of `width` metres on the ground along a polyline (a quad per segment, joined by a disc at every bend). */
const ribbon = (points: Vec2[], width: number, positions: number[]): void => {
  const half = width / 2;
  for (let index = 1; index < points.length; index += 1) {
    const [ax, ay] = points[index - 1]!;
    const [bx, by] = points[index]!;
    const length = Math.hypot(bx - ax, by - ay);
    if (length < 1e-6) continue;
    const nx = (-(by - ay) / length) * half;
    const ny = ((bx - ax) / length) * half;
    const a1 = pitchToWorld([ax + nx, ay + ny]);
    const a2 = pitchToWorld([ax - nx, ay - ny]);
    const b1 = pitchToWorld([bx + nx, by + ny]);
    const b2 = pitchToWorld([bx - nx, by - ny]);
    positions.push(...a1, ...a2, ...b1, ...b1, ...a2, ...b2);
  }
};

export class GrassWorld {
  readonly group = new THREE.Group();
  private readonly ground: THREE.ShaderMaterial;
  private key = "";
  private style: DaylightStyle = "grass";
  private readonly lineMaterial: THREE.MeshBasicMaterial;
  private readonly stands: Record<DaylightStyle, THREE.Mesh>;
  private readonly hemisphere: THREE.HemisphereLight;
  private readonly sun: THREE.DirectionalLight;

  constructor(private readonly materials: LineMaterial[], width: number, height: number) {
    this.ground = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      uniforms: {
        uBase: { value: srgb("#3d7a34") },
        uStripe: { value: srgb("#468a3c") },
        uAxis: { value: 1 },
        uWidth: { value: PITCH_LENGTH / 18 },
        uPhase: { value: 0 },
        uMottle: { value: PALETTES.grass.mottle },
      },
      // The ground's colours are the footage's sRGB values: no tone mapping, no fog, no conversion.
      toneMapped: false,
      fog: false,
    });
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(PITCH_LENGTH + 2 * (END_RUNOFF + 4), PITCH_WIDTH + 2 * (SIDE_RUNOFF + 4)), this.ground);
    plane.rotation.x = -Math.PI / 2;
    this.group.add(plane);
    this.lineMaterial = this.buildLines();
    this.buildGoals(width, height);
    this.stands = { grass: this.buildStands(PALETTES.grass.stands), grey: this.buildStands(PALETTES.grey.stands) };
    this.stands.grey.visible = false;
    this.hemisphere = new THREE.HemisphereLight(...PALETTES.grass.hemisphere);
    this.group.add(this.hemisphere);
    this.sun = new THREE.DirectionalLight(...PALETTES.grass.sun);
    this.sun.position.set(LIGHT_FROM[0] * 100, LIGHT_FROM[1] * 100, LIGHT_FROM[2] * 100);
    this.group.add(this.sun);
  }

  /** Shows a daylight world: the grass in the moment's own colours, or the dark-grey pitch (cheap when unchanged). */
  setLook(style: DaylightStyle, grass: GrassLook): void {
    if (style !== this.style) {
      this.style = style;
      const palette = PALETTES[style];
      this.lineMaterial.color.set(palette.line);
      this.ground.uniforms["uMottle"]!.value = palette.mottle;
      this.stands.grass.visible = style === "grass";
      this.stands.grey.visible = style === "grey";
      this.hemisphere.color.set(palette.hemisphere[0]);
      this.hemisphere.groundColor.set(palette.hemisphere[1]);
      this.hemisphere.intensity = palette.hemisphere[2];
      this.sun.color.set(palette.sun[0]);
      this.sun.intensity = palette.sun[1];
    }
    this.setGrass(style === "grey" ? GREY_GRASS : grass);
  }

  /** Puts a ground colouring on the pitch (cheap when unchanged). */
  private setGrass(grass: GrassLook): void {
    const key = JSON.stringify(grass);
    if (key === this.key) return;
    this.key = key;
    const u = this.ground.uniforms;
    u["uBase"]!.value = srgb(grass.base);
    u["uStripe"]!.value = srgb(grass.stripe);
    u["uAxis"]!.value = grass.axis === "none" ? 0 : grass.axis === "length" ? 1 : 2;
    u["uWidth"]!.value = Math.max(1, grass.width);
    u["uPhase"]!.value = grass.phase;
  }

  private buildLines(): THREE.MeshBasicMaterial {
    const positions: number[] = [];
    for (const line of pitchMarkings()) ribbon(line, LINE_WIDTH, positions);
    // Ribbon ends and bends get a disc so the corners and arcs stay closed.
    const discs: Vec2[] = [];
    for (const line of pitchMarkings()) if (line.length <= 6) discs.push(...line);
    // The centre spot and the penalty spots: 0.22 m discs.
    const spots: Vec2[] = [[11, HALF_WIDTH], [PITCH_LENGTH / 2, HALF_WIDTH], [PITCH_LENGTH - 11, HALF_WIDTH]];
    const geometry = new THREE.BufferGeometry();
    const disc = (centre: Vec2, radius: number) => {
      const steps = 12;
      for (let index = 0; index < steps; index += 1) {
        const a = (index / steps) * Math.PI * 2;
        const b = ((index + 1) / steps) * Math.PI * 2;
        positions.push(
          ...pitchToWorld(centre),
          ...pitchToWorld([centre[0] + Math.cos(b) * radius, centre[1] + Math.sin(b) * radius]),
          ...pitchToWorld([centre[0] + Math.cos(a) * radius, centre[1] + Math.sin(a) * radius]),
        );
      }
    };
    for (const point of discs) disc(point, LINE_WIDTH / 2);
    for (const point of spots) disc(point, 0.11);
    for (let index = 1; index < positions.length; index += 3) positions[index] = 0.004;
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    const material = new THREE.MeshBasicMaterial({ color: PALETTES.grass.line, side: THREE.DoubleSide, toneMapped: false, fog: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
    this.group.add(new THREE.Mesh(geometry, material));
    return material;
  }

  private buildGoals(width: number, height: number): void {
    const post = new THREE.MeshLambertMaterial({ color: "#f4f4f0" });
    const radius = 0.06;
    for (const side of [0, 1]) {
      const x = side === 0 ? 0 : PITCH_LENGTH;
      const back = side === 0 ? -GOAL_DEPTH : PITCH_LENGTH + GOAL_DEPTH;
      const left = HALF_WIDTH - GOAL_WIDTH / 2;
      const right = HALF_WIDTH + GOAL_WIDTH / 2;
      for (const y of [left, right]) {
        const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, GOAL_HEIGHT, 12), post);
        mesh.position.set(...pitchToWorld([x, y], GOAL_HEIGHT / 2));
        this.group.add(mesh);
      }
      const bar = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, GOAL_WIDTH + 2 * radius, 12), post);
      bar.rotation.x = Math.PI / 2;
      bar.position.set(...pitchToWorld([x, HALF_WIDTH], GOAL_HEIGHT));
      this.group.add(bar);
      const net: number[] = [];
      const seg = (a: Vec3, b: Vec3) => net.push(...a, ...b);
      for (let k = 0; k <= 10; k += 1) {
        const y = left + (GOAL_WIDTH * k) / 10;
        seg(pitchToWorld([x, y], GOAL_HEIGHT), pitchToWorld([back, y], GOAL_HEIGHT * 0.8));
        seg(pitchToWorld([back, y], GOAL_HEIGHT * 0.8), pitchToWorld([back, y], 0));
      }
      for (let k = 1; k <= 5; k += 1) {
        const h = (GOAL_HEIGHT * 0.8 * k) / 5;
        seg(pitchToWorld([back, left], h), pitchToWorld([back, right], h));
      }
      for (let k = 1; k <= 3; k += 1) {
        const d = (GOAL_DEPTH * k) / 4;
        const bx = side === 0 ? -d : PITCH_LENGTH + d;
        seg(pitchToWorld([bx, left], GOAL_HEIGHT - (GOAL_HEIGHT * 0.2 * k) / 4), pitchToWorld([bx, right], GOAL_HEIGHT - (GOAL_HEIGHT * 0.2 * k) / 4));
      }
      for (const y of [left, right]) {
        seg(pitchToWorld([back, y], 0), pitchToWorld([x, y], 0));
        for (let k = 1; k <= 3; k += 1) {
          const d = (GOAL_DEPTH * k) / 4;
          const bx = side === 0 ? -d : PITCH_LENGTH + d;
          seg(pitchToWorld([bx, y], 0), pitchToWorld([bx, y], GOAL_HEIGHT - (GOAL_HEIGHT * 0.2 * k) / 4));
        }
      }
      const geometry = new LineSegmentsGeometry();
      geometry.setPositions(net);
      const material = new LineMaterial({ color: 0xffffff, linewidth: 1, transparent: true, opacity: 0.4, worldUnits: false });
      material.resolution.set(width, height);
      this.materials.push(material);
      const mesh = new LineSegments2(geometry, material);
      mesh.computeLineDistances();
      this.group.add(mesh);
    }
  }

  /**
   * Plain stands round the pitch: a low dark wall at the foot of each, then
   * the tiers rising away from the pitch, darker at the bottom. No crowd, no
   * boards: they only frame the pitch.
   */
  private buildStands([wallTone, bottomTone, topTone]: [string, string, string]): THREE.Mesh {
    const positions: number[] = [];
    const colours: number[] = [];
    const bottom = new THREE.Color(bottomTone);
    const wall = new THREE.Color(wallTone);
    const top = new THREE.Color(topTone);
    // One-sided, facing the pitch: a broadcast camera sits in or behind the near stand and must see through it.
    const quad = (corners: Vec3[], tones: THREE.Color[]) => {
      const [a, b, c] = [corners[0]!, corners[1]!, corners[2]!];
      const u: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const v: Vec3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const nx = u[1] * v[2] - u[2] * v[1];
      const nz = u[0] * v[1] - u[1] * v[0];
      // Facing the pitch: the normal points back towards the centre (the world origin).
      const facing = -(nx * (a[0] + b[0]) + nz * (a[2] + b[2])) > 0;
      for (const index of facing ? [0, 1, 2, 2, 1, 3] : [0, 2, 1, 2, 3, 1]) {
        positions.push(...corners[index]!);
        colours.push(tones[index]!.r, tones[index]!.g, tones[index]!.b);
      }
    };
    const halfL = PITCH_LENGTH / 2;
    const halfW = PITCH_WIDTH / 2;
    const depth = 40;
    const rise = 24;
    // [inner distance from the pitch's centre, half the stand's length, axis]: two along the touchlines, two behind the goals.
    for (const [inner, along, axis, sign] of [
      [halfW + SIDE_RUNOFF, halfL + END_RUNOFF + depth, "z", 1],
      [halfW + SIDE_RUNOFF, halfL + END_RUNOFF + depth, "z", -1],
      [halfL + END_RUNOFF, halfW + SIDE_RUNOFF + depth, "x", 1],
      [halfL + END_RUNOFF, halfW + SIDE_RUNOFF + depth, "x", -1],
    ] as const) {
      const at = (d: number, s: number, h: number): Vec3 => (axis === "z" ? [s, h, sign * d] : [sign * d, h, s]);
      // The wall: ground to 1.2 m, facing the pitch.
      quad([at(inner, -along, 0), at(inner, along, 0), at(inner, -along, 1.2), at(inner, along, 1.2)], [wall, wall, wall, wall]);
      // The tiers: from the top of the wall up and away.
      quad([at(inner, -along, 1.2), at(inner, along, 1.2), at(inner + depth, -along, rise), at(inner + depth, along, rise)], [bottom, bottom, top, top]);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colours, 3));
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.FrontSide, fog: false }));
    this.group.add(mesh);
    return mesh;
  }
}
