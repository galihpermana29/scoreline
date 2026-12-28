import * as THREE from "three";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { HALF_LENGTH, HALF_WIDTH, pitchToWorld, projectPoint, worldToPitch, type CameraPose, type Vec3 } from "../../shared/clip-camera3d";
import { inkArrow, inkDisc, inkFrame, inkStroke, type InkPolygon, type InkWidth } from "../../shared/clip-ink";
import { pitchMarkings, PITCH_LENGTH, PITCH_WIDTH, type Vec2 } from "../../shared/clip-pitch";
import { leaderEnd, leaderStart, NOTE_MAX_WIDTH, NOTE_SIZE, placeNote, wrapNote } from "../../shared/clip-note";
import { CLIP_FONT_FAMILY, CLIP_FONT_FILE } from "../../shared/clip-scene";
import type { SceneLook } from "../../shared/clip-scene3d";
import { insetRect, STYLE, type DrawnMark, type Figure, type PitchLook, type SceneState } from "../../shared/clip-scene3d-state";
import { GRASS_SKY, GREY_SKY, GrassWorld, LIGHT_FROM } from "./grass-world";
import { ensurePlayerModel, PlayerCrowd, playerModelReady } from "./players";

/**
 * The 3D view of a 3D moment (ticket scl-99s.2): draws one SceneState
 * (shared/clip-scene3d-state.ts) into a canvas. three.js renders the pitch
 * - the dark stripes, the painted markings as constant-width lines, the
 * goals with their nets - through the state's camera; a 2D layer on top
 * draws, through the SAME camera projection, everything that must stay
 * crisp at any distance: shadows, rings, the ball and its trail,
 * measurements, the stick figures and their labels, callout chips, and the
 * flat overlay (header, headline metric, timeline, event log, the inset's
 * frame). Nothing here reads a clock: the same state always draws the same
 * picture, which is what lets the server render step through it frame by
 * frame and the editor preview play it live.
 */

const GOAL_WIDTH = 7.32;
const GOAL_HEIGHT = 2.44;
const GOAL_DEPTH = 2;

let fontReady: Promise<void> | null = null;

/** Loads the clip font (Barlow SemiBold) once; the overlay waits for it so its text never falls back. */
export const ensureSceneFont = (): Promise<void> => {
  fontReady ??= (async () => {
    if (typeof FontFace === "undefined") return;
    const face = new FontFace(CLIP_FONT_FAMILY, `url(${CLIP_FONT_FILE})`, { weight: "600" });
    await face.load();
    document.fonts.add(face);
  })().catch(() => undefined);
  return fontReady;
};

const lineSegments = (lines: Vec3[][]): number[] => {
  const out: number[] = [];
  for (const line of lines) for (let index = 1; index < line.length; index += 1) out.push(...line[index - 1]!, ...line[index]!);
  return out;
};

/** Where the 3D picture drew an on-screen note chip, as a fraction of its width and height (the editor drags these). */
export type NoteHit = { id: string; x: number; y: number; w: number; h: number };

export class Scene3dView {
  readonly canvas: HTMLCanvasElement;
  /** The person's note chips drawn in the last frame, for the editor's stage hit testing. */
  noteBoxes: NoteHit[] = [];
  private readonly gl: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(30, 16 / 9, 0.3, 3000);
  private readonly materials: LineMaterial[] = [];
  /** The earlier dark-navy dashboard world (`look: "studio"`). */
  private readonly studio = new THREE.Group();
  /** The daylight world: the dark-grey analysis pitch (the default look) or the real grass. */
  private readonly grass: GrassWorld;
  /** The solid players, drawn in their own pass between the grass graphics and the labels. */
  private readonly crowd: PlayerCrowd;
  private width: number;
  private height: number;

  constructor(width: number, height: number, canvas?: HTMLCanvasElement) {
    this.width = width;
    this.height = height;
    this.canvas = canvas ?? document.createElement("canvas");
    this.canvas.width = width;
    this.canvas.height = height;
    const glCanvas = document.createElement("canvas");
    this.gl = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: true, preserveDrawingBuffer: true, alpha: false, powerPreference: "high-performance" });
    this.gl.setPixelRatio(1);
    this.gl.setSize(width, height, false);
    this.gl.outputColorSpace = THREE.SRGBColorSpace;
    this.scene.background = new THREE.Color(STYLE.background);
    this.buildPitch();
    this.scene.add(this.studio);
    this.grass = new GrassWorld(this.materials, width, height);
    this.scene.add(this.grass.group);
    this.crowd = new PlayerCrowd(width, height);
    // Stick figures stand in until the rig has loaded (the render waits for it: render-page.ts).
    ensurePlayerModel().catch((error: unknown) => console.error("3D players: the player model did not load", error));
  }

  /** Shows the world of a look: the dark-grey analysis pitch, the grass in the moment's own colours, or the studio. */
  private applyLook(look: PitchLook): void {
    const daylight = look.style !== "studio";
    this.studio.visible = !daylight;
    this.grass.group.visible = daylight;
    if (look.style !== "studio") this.grass.setLook(look.style, look.grass);
    (this.scene.background as THREE.Color).set(look.style === "grey" ? GREY_SKY : look.style === "grass" ? GRASS_SKY : STYLE.background);
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.canvas.width = width;
    this.canvas.height = height;
    this.gl.setSize(width, height, false);
    this.crowd.resize(width, height);
    for (const material of this.materials) material.resolution.set(width, height);
  }

  dispose(): void {
    this.crowd.dispose();
    this.gl.dispose();
    this.scene.traverse((object) => {
      const mesh = object as THREE.Mesh;
      mesh.geometry?.dispose();
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(material)) material.forEach((item) => item.dispose());
      else material?.dispose();
    });
  }

  private lines(segments: number[], colour: string, width: number, opacity = 1): void {
    const geometry = new LineSegmentsGeometry();
    geometry.setPositions(segments);
    const material = new LineMaterial({ color: new THREE.Color(colour).getHex(), linewidth: width, transparent: opacity < 1, opacity, worldUnits: false });
    material.resolution.set(this.width, this.height);
    this.materials.push(material);
    const mesh = new LineSegments2(geometry, material);
    mesh.computeLineDistances();
    this.studio.add(mesh);
  }

  private buildPitch(): void {
    // The ground round the pitch, then the pitch in mowing stripes, a hair above it.
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(PITCH_LENGTH + 120, PITCH_WIDTH + 90), new THREE.MeshBasicMaterial({ color: STYLE.background }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.02;
    this.studio.add(ground);
    const stripes = 14;
    const stripe = PITCH_LENGTH / stripes;
    for (let index = 0; index < stripes; index += 1) {
      const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(stripe, PITCH_WIDTH + 6),
        new THREE.MeshBasicMaterial({ color: index % 2 === 0 ? STYLE.pitch : STYLE.stripe }),
      );
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(-HALF_LENGTH + stripe * (index + 0.5), -0.01, 0);
      this.studio.add(mesh);
    }
    const end = new THREE.MeshBasicMaterial({ color: STYLE.pitch });
    for (const side of [-1, 1]) {
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(4, PITCH_WIDTH + 6), end);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(side * (HALF_LENGTH + 2), -0.01, 0);
      this.studio.add(mesh);
    }

    const markings = pitchMarkings().map((line) => {
      // Straight lines get intermediate points so near-camera clipping stays clean.
      const dense: Vec2[] = [];
      line.forEach((point, index) => {
        const next = line[index + 1];
        dense.push(point);
        if (next === undefined || line.length > 6) return;
        const steps = Math.ceil(Math.hypot(next[0] - point[0], next[1] - point[1]) / 4);
        for (let step = 1; step < steps; step += 1) dense.push([point[0] + ((next[0] - point[0]) * step) / steps, point[1] + ((next[1] - point[1]) * step) / steps]);
      });
      return dense.map((point) => pitchToWorld(point, 0.005));
    });
    this.lines(lineSegments(markings), STYLE.line, 1.6, 0.92);
    // Penalty spots and the centre spot as tiny crosses.
    const spots: Vec3[][] = [];
    for (const x of [11, PITCH_LENGTH / 2, PITCH_LENGTH - 11]) {
      spots.push([pitchToWorld([x - 0.2, HALF_WIDTH], 0.005), pitchToWorld([x + 0.2, HALF_WIDTH], 0.005)]);
      spots.push([pitchToWorld([x, HALF_WIDTH - 0.2], 0.005), pitchToWorld([x, HALF_WIDTH + 0.2], 0.005)]);
    }
    this.lines(lineSegments(spots), STYLE.line, 2, 0.9);

    // Goals: posts and bar bright, the net a faint mesh behind.
    for (const side of [0, 1]) {
      const x = side === 0 ? 0 : PITCH_LENGTH;
      const back = side === 0 ? -GOAL_DEPTH : PITCH_LENGTH + GOAL_DEPTH;
      const left = HALF_WIDTH - GOAL_WIDTH / 2;
      const right = HALF_WIDTH + GOAL_WIDTH / 2;
      const frame: Vec3[][] = [[pitchToWorld([x, left], 0), pitchToWorld([x, left], GOAL_HEIGHT), pitchToWorld([x, right], GOAL_HEIGHT), pitchToWorld([x, right], 0)]];
      this.lines(lineSegments(frame), "#ffffff", 3, 1);
      const net: Vec3[][] = [];
      for (let k = 0; k <= 8; k += 1) {
        const y = left + (GOAL_WIDTH * k) / 8;
        net.push([pitchToWorld([x, y], GOAL_HEIGHT), pitchToWorld([back, y], GOAL_HEIGHT * 0.8), pitchToWorld([back, y], 0)]);
      }
      for (let k = 1; k <= 4; k += 1) {
        const h = (GOAL_HEIGHT * 0.8 * k) / 4;
        net.push([pitchToWorld([back, left], h), pitchToWorld([back, right], h)]);
      }
      for (const y of [left, right]) net.push([pitchToWorld([x, y], GOAL_HEIGHT), pitchToWorld([back, y], GOAL_HEIGHT * 0.8), pitchToWorld([back, y], 0), pitchToWorld([x, y], 0)]);
      for (let k = 1; k <= 3; k += 1) {
        const d = (GOAL_DEPTH * k) / 4;
        const bx = side === 0 ? -d : PITCH_LENGTH + d;
        const h = GOAL_HEIGHT - (GOAL_HEIGHT * 0.2 * k) / 4;
        net.push([pitchToWorld([bx, left], h), pitchToWorld([bx, right], h)]);
      }
      this.lines(lineSegments(net), "#c8d3dc", 1, 0.35);
    }
  }

  private place(pose: CameraPose): void {
    const camera = this.camera;
    camera.fov = pose.fov;
    camera.aspect = this.width / this.height;
    camera.position.set(...pose.position);
    camera.quaternion.set(...pose.quaternion);
    camera.updateProjectionMatrix();
    // The optical centre off the middle (a fitted broadcast camera): shift the projection.
    const [ox, oy] = pose.offset ?? [0, 0];
    camera.projectionMatrix.elements[8] = (-2 * ox) / camera.aspect;
    camera.projectionMatrix.elements[9] = 2 * oy;
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
    camera.updateMatrixWorld(true);
  }

  /**
   * Draws a state. `inset`: the footage for the inset (the editor's video);
   * null leaves the inset black for the server render to paste the frame in.
   */
  render(state: SceneState, inset: CanvasImageSource | null = null): void {
    const ctx = this.canvas.getContext("2d");
    if (ctx === null) return;
    ctx.save();
    const effect = state.effect;
    if (effect?.kind === "dissolve") {
      // The view being left, kept aside, then the view arrived at with the old one fading off it.
      this.world(ctx, state, effect.from);
      const scratch = this.scratchCanvas();
      scratch.getContext("2d")!.drawImage(this.canvas, 0, 0);
      this.world(ctx, state, state.pose);
      ctx.globalAlpha = 1 - effect.p;
      ctx.drawImage(scratch, 0, 0);
      ctx.globalAlpha = 1;
    } else this.world(ctx, state, state.pose);
    if (effect?.kind === "whip" || effect?.kind === "zoom-blur") this.blur(ctx, effect);
    const draw = new Overlay(ctx, this.width, this.height, state.pose, state.look.style);
    ctx.globalAlpha = state.hud;
    if (state.hud > 0.001) draw.hud(state, inset);
    ctx.restore();
  }

  private scratch: HTMLCanvasElement | null = null;

  private scratchCanvas(): HTMLCanvasElement {
    if (this.scratch === null) this.scratch = document.createElement("canvas");
    if (this.scratch.width !== this.width || this.scratch.height !== this.height) {
      this.scratch.width = this.width;
      this.scratch.height = this.height;
    }
    return this.scratch;
  }

  /** The 3D picture and the world's 2D layer through one camera. */
  private world(ctx: CanvasRenderingContext2D, state: SceneState, pose: CameraPose): void {
    this.place(pose);
    this.applyLook(state.look);
    this.gl.render(this.scene, this.camera);
    ctx.globalAlpha = 1;
    ctx.drawImage(this.gl.domElement, 0, 0, this.width, this.height);
    const solid = state.players === "solid" && playerModelReady();
    const draw = new Overlay(ctx, this.width, this.height, pose, state.look.style, solid);
    // The studio darkens its edges; the grass and the grey stay even.
    if (state.look.style === "studio") draw.vignette();
    // The grass graphics, the players standing on them, then what is written over the players.
    draw.ground(state);
    if (solid) {
      this.crowd.setLight(state.look.style === "grey");
      this.crowd.render(state.figures, this.camera, state.ball);
      ctx.globalAlpha = 1;
      ctx.drawImage(this.crowd.canvas, 0, 0, this.width, this.height);
    }
    draw.above(state);
    this.noteBoxes = draw.noteBoxes.map(({ id, box }) => ({ id, x: box.x / this.width, y: box.y / this.height, w: box.w / this.width, h: box.h / this.height }));
  }

  /**
   * The whip's sideways motion blur or the zoom blur's radial one over the
   * world picture (the overlay stays sharp): the picture averaged with
   * copies of itself spread along the motion - at most a quarter of the
   * width (a whip) or 30% larger (a zoom) at full strength. Two passes, the
   * second spreading one step of the first, so 8 x 8 copies read as one
   * smooth smear instead of a row of ghosts.
   */
  private blur(ctx: CanvasRenderingContext2D, effect: { kind: "whip"; strength: number; direction: 1 | -1 } | { kind: "zoom-blur"; strength: number }): void {
    const span = effect.kind === "whip" ? effect.strength * 0.25 * this.width : effect.strength * 0.3;
    const samples = 8;
    this.blurPass(ctx, effect.kind, span, samples, effect.kind === "whip" ? effect.direction : 1);
    this.blurPass(ctx, effect.kind, span / (samples - 1), samples, effect.kind === "whip" ? effect.direction : 1);
  }

  /** One blur pass: `samples` copies spread over `span` (pixels sideways for a whip, a scale step for a zoom), averaged. */
  private blurPass(ctx: CanvasRenderingContext2D, kind: "whip" | "zoom-blur", span: number, samples: number, direction: 1 | -1): void {
    const scratch = this.scratchCanvas();
    const sctx = scratch.getContext("2d")!;
    sctx.globalAlpha = 1;
    sctx.drawImage(this.canvas, 0, 0);
    for (let index = 0; index < samples; index += 1) {
      const u = index / (samples - 1);
      // A running average: the k-th copy weighs 1/k of what is drawn so far.
      ctx.globalAlpha = 1 / (index + 1);
      if (kind === "whip") ctx.drawImage(scratch, (u - 0.5) * span * direction, 0);
      else {
        const grow = 1 + u * span;
        const w = this.width * grow;
        const h = this.height * grow;
        ctx.drawImage(scratch, (this.width - w) / 2, (this.height - h) / 2, w, h);
      }
    }
    ctx.globalAlpha = 1;
  }
}

type Px = [number, number];
type Box = { x: number; y: number; w: number; h: number };

const intersects = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Black or white text on a coloured chip, whichever reads (the 2D overlay's rule). */
const inkOn = (hex: string): string => {
  const value = Number.parseInt(hex.slice(1, 7), 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 150 ? "#111111" : "#ffffff";
};

const withAlpha = (hex: string, alpha: number): string => {
  const value = Number.parseInt(hex.slice(1, 7), 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${Math.max(0, Math.min(1, alpha))})`;
};

type CalloutLayout = { callout: SceneState["callouts"][number]; anchor: Px; box: Box; colour: string; nameW: number; action: string; numberBox: number };

/**
 * The tints of the daylight overlay (the grass and dark-grey looks), as
 * "r, g, b": the outline round graphics, the soft ground shadows, the HUD
 * card, the header strip and the light text. Grass keeps its faint green;
 * the dark-grey analysis pitch gets the same values without the tint.
 */
const DAYLIGHT_TONES = {
  grass: { ink: "8, 14, 8", shade: "4, 10, 4", card: "10, 16, 12", strip: "4, 8, 6", paper: "236, 241, 236" },
  grey: { ink: "10, 11, 12", shade: "6, 7, 8", card: "14, 15, 16", strip: "8, 9, 10", paper: "240, 241, 242" },
} as const;

/** The 2D layer: the world's crisp parts through the camera, then the flat overlay. */
class Overlay {
  /** The note chips this layer drew and the drawing each belongs to (for the editor's drag hit test). */
  readonly noteBoxes: { id: string; box: Box }[] = [];
  private readonly k: number;
  private readonly aspect: number;
  /** The grass and dark-grey looks share the lighter daylight overlay; the studio keeps its dashboard. */
  private readonly daylight: boolean;
  private readonly tone: (typeof DAYLIGHT_TONES)[keyof typeof DAYLIGHT_TONES];
  constructor(
    private readonly ctx: CanvasRenderingContext2D,
    private readonly width: number,
    private readonly height: number,
    private readonly pose: CameraPose,
    look: SceneLook = "grey",
    /** Solid players are drawn by the 3D pass: the overlay draws only their shadows and labels. */
    private readonly solid = false,
  ) {
    // A landscape output's height, a portrait one's width (a cropped format).
    this.k = Math.min(width, height) / 720;
    this.aspect = width / height;
    this.daylight = look !== "studio";
    this.tone = DAYLIGHT_TONES[look === "grass" ? "grass" : "grey"];
  }

  private px(point: Vec3): Px | null {
    const at = projectPoint(this.pose, this.aspect, point);
    return at === null ? null : [at[0] * this.width, at[1] * this.height];
  }

  private font(size: number): string {
    return `600 ${Math.round(size * this.k * 10) / 10}px ${CLIP_FONT_FAMILY}, sans-serif`;
  }

  private spaced(text: string, x: number, y: number, size: number, spacing: number, align: "left" | "right" = "left"): void {
    const ctx = this.ctx;
    ctx.font = this.font(size);
    const letter = spacing * this.k;
    const widths = [...text].map((char) => ctx.measureText(char).width + letter);
    const total = widths.reduce((sum, value) => sum + value, 0) - letter;
    let at = align === "left" ? x : x - total;
    [...text].forEach((char, index) => {
      ctx.fillText(char, at, y);
      at += widths[index]!;
    });
  }

  private polyline(points: Vec3[]): Px[][] {
    const runs: Px[][] = [];
    let run: Px[] = [];
    for (const point of points) {
      const p = this.px(point);
      if (p === null) {
        if (run.length > 1) runs.push(run);
        run = [];
        continue;
      }
      run.push(p);
    }
    if (run.length > 1) runs.push(run);
    return runs;
  }

  /**
   * A run cut to the picture (plus a margin), each piece with its distance
   * along the run so a dash pattern carries on where it would have been.
   * A ground point close to the camera's plane projects thousands of screens
   * away, and dashing that whole off-screen length cost tens of seconds a frame.
   */
  private onScreen(run: Px[]): { run: Px[]; offset: number }[] {
    const margin = 64 * this.k;
    const lo = [-margin, -margin];
    const hi = [this.width + margin, this.height + margin];
    const out: { run: Px[]; offset: number }[] = [];
    let piece: Px[] = [];
    let offset = 0;
    let along = 0;
    const close = () => {
      if (piece.length > 1) out.push({ run: piece, offset });
      piece = [];
    };
    for (let index = 1; index < run.length; index += 1) {
      const a = run[index - 1]!;
      const b = run[index]!;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const length = Math.hypot(dx, dy);
      // Liang-Barsky: the part of the segment inside the rectangle, as [t0, t1].
      let t0 = 0;
      let t1 = 1;
      for (const [p, q] of [
        [-dx, a[0] - lo[0]!],
        [dx, hi[0]! - a[0]],
        [-dy, a[1] - lo[1]!],
        [dy, hi[1]! - a[1]],
      ] as const) {
        if (p === 0) {
          if (q < 0) t1 = -1;
        } else if (p < 0) t0 = Math.max(t0, q / p);
        else t1 = Math.min(t1, q / p);
      }
      if (t0 > t1) {
        close();
      } else {
        const start: Px = [a[0] + dx * t0, a[1] + dy * t0];
        const end: Px = [a[0] + dx * t1, a[1] + dy * t1];
        if (piece.length === 0 || t0 > 0) {
          close();
          piece = [start];
          offset = along + length * t0;
        }
        piece.push(end);
        if (t1 < 1) close();
      }
      along += length;
    }
    close();
    return out;
  }

  /** Strokes runs, cut to the picture, keeping a dash pattern's phase. */
  private strokeClipped(runs: Px[][], dashed: boolean): void {
    const ctx = this.ctx;
    for (const whole of runs) {
      for (const { run, offset } of this.onScreen(whole)) {
        if (dashed) ctx.lineDashOffset = offset;
        ctx.beginPath();
        run.forEach(([x, y], index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.stroke();
      }
    }
  }

  /** On grass: a soft dark shadow under what is drawn next (cleared by the caller's restore). */
  private shadow(strength = 1): void {
    if (!this.daylight) return;
    const ctx = this.ctx;
    ctx.shadowColor = `rgba(0, 0, 0, ${0.42 * strength})`;
    ctx.shadowBlur = 5 * this.k;
    ctx.shadowOffsetX = 1 * this.k;
    ctx.shadowOffsetY = 2 * this.k;
  }

  private stroke(points: Vec3[], colour: string, width: number, dash: number[] = []): void {
    const ctx = this.ctx;
    if (this.daylight) {
      // A thin dark outline with a soft ground shadow under the colour, so it reads on green.
      ctx.save();
      this.shadow();
      this.strokeRuns(points, `rgba(${this.tone.ink}, 0.6)`, width + 2.4, dash);
      ctx.restore();
    }
    this.strokeRuns(points, colour, width, dash);
  }

  private strokeRuns(points: Vec3[], colour: string, width: number, dash: number[]): void {
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = colour;
    ctx.lineWidth = width * this.k;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.setLineDash(dash.map((value) => value * this.k));
    this.strokeClipped(this.polyline(points), dash.length > 0);
    ctx.restore();
  }

  private groundCircle(centre: Vec3, radius: number, segments = 48): Vec3[] {
    const out: Vec3[] = [];
    for (let index = 0; index <= segments; index += 1) {
      const a = (index / segments) * Math.PI * 2;
      out.push([centre[0] + Math.cos(a) * radius, centre[1], centre[2] + Math.sin(a) * radius]);
    }
    return out;
  }

  vignette(): void {
    const ctx = this.ctx;
    const gradient = ctx.createRadialGradient(this.width * 0.55, this.height * 0.45, this.height * 0.3, this.width * 0.5, this.height * 0.5, this.width * 0.75);
    gradient.addColorStop(0, "rgba(6, 12, 20, 0)");
    gradient.addColorStop(1, "rgba(6, 12, 20, 0.55)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, this.width, this.height);
  }

  /**
   * A soft shadow on the grass at a player's feet: a round contact shadow
   * plus a fainter one cast away from the key light (LIGHT_FROM), each a
   * radial gradient laid flat on the ground through the camera (the
   * ground's local axes at the feet, so it foreshortens like the grass).
   */
  private groundShadow(foot: Vec3): void {
    const ctx = this.ctx;
    const away = Math.hypot(LIGHT_FROM[0], LIGHT_FROM[2]) || 1;
    const dx = -LIGHT_FROM[0] / away;
    const dz = -LIGHT_FROM[2] / away;
    const blob = (centre: Vec3, along: Vec3, across: Vec3, alpha: number) => {
      const c = this.px(centre);
      const a = this.px([centre[0] + along[0], centre[1], centre[2] + along[2]]);
      const b = this.px([centre[0] + across[0], centre[1], centre[2] + across[2]]);
      if (c === null || a === null || b === null) return;
      ctx.save();
      ctx.transform(a[0] - c[0], a[1] - c[1], b[0] - c[0], b[1] - c[1], c[0], c[1]);
      const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      gradient.addColorStop(0, `rgba(${this.tone.shade}, ${alpha})`);
      gradient.addColorStop(0.55, `rgba(${this.tone.shade}, ${alpha * 0.55})`);
      gradient.addColorStop(1, `rgba(${this.tone.shade}, 0)`);
      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.arc(0, 0, 1, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };
    const ground: Vec3 = [foot[0], 0.01, foot[2]];
    blob([ground[0] + dx * 0.55, 0.01, ground[2] + dz * 0.55], [dx * 0.95, 0, dz * 0.95], [-dz * 0.38, 0, dx * 0.38], 0.26);
    blob(ground, [0.5, 0, 0], [0, 0, 0.5], 0.45);
  }

  /** How tall a person standing at `foot` is in pixels: the scale of everything drawn at them. */
  private personPx(foot: Vec3): number {
    const a = this.px(foot);
    const b = this.px([foot[0], foot[1] + 1.8, foot[2]]);
    return a === null || b === null ? 0 : Math.abs(a[1] - b[1]);
  }

  /** Where a figure stands: the solid player's smoothed spot, or the stick figure's foot. */
  private standing(figure: Figure): Vec3 {
    return this.solid ? figure.body.at : figure.foot;
  }

  /** The figures in view, far to near. */
  private sorted(state: SceneState): Figure[] {
    const depth = (point: Vec3) => Math.hypot(point[0] - state.pose.position[0], point[1] - state.pose.position[1], point[2] - state.pose.position[2]);
    return [...state.figures].filter((figure) => this.px(this.standing(figure)) !== null).sort((a, b) => depth(this.standing(b)) - depth(this.standing(a)));
  }

  /** Everything on the grass, under the players: shadows, rings, measurements, trails, drawings and marks. */
  ground(state: SceneState): void {
    const ctx = this.ctx;
    const figures = this.sorted(state);

    // Shadows under everyone first.
    if (this.daylight) for (const figure of figures) this.groundShadow(this.standing(figure));
    else for (const figure of figures) {
      const stand = this.standing(figure);
      const runs = this.polyline(this.groundCircle([stand[0], 0.01, stand[2]], 0.55, 24));
      ctx.fillStyle = "rgba(2, 6, 12, 0.5)";
      for (const run of runs) {
        ctx.beginPath();
        run.forEach(([x, y], index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.fill();
      }
    }
    // A ball in the air casts a small round shadow straight below it, fainter and softer the higher it flies.
    if (state.ballShadow !== null && state.ball !== null) {
      const height = Math.max(0, state.ball[1] - 0.11);
      const alpha = Math.max(0.12, 0.42 - height * 0.03);
      const runs = this.polyline(this.groundCircle(state.ballShadow, 0.22 + Math.min(0.25, height * 0.02), 20));
      ctx.fillStyle = this.daylight ? `rgba(${this.tone.shade}, ${alpha})` : `rgba(2, 6, 12, ${alpha})`;
      for (const run of runs) {
        ctx.beginPath();
        run.forEach(([x, y], index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.fill();
      }
    }
    for (const ring of state.rings) {
      const circle = this.groundCircle(ring.centre, ring.radius);
      const runs = this.polyline(circle);
      ctx.save();
      ctx.fillStyle = `${ring.colour}${this.daylight ? "38" : "1f"}`;
      for (const run of runs) {
        ctx.beginPath();
        run.forEach(([x, y], index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.fill();
      }
      ctx.restore();
      this.stroke(circle, ring.colour, 2.2);
    }
    for (const measure of state.measures) {
      if (measure.points.length > 1) this.stroke(measure.points, measure.colour, 2, measure.dashed ? [7, 6] : []);
      if (measure.dot && measure.points.length > 0) {
        const end = this.px(measure.points[measure.points.length - 1]!);
        if (end !== null) {
          ctx.fillStyle = measure.colour;
          ctx.beginPath();
          ctx.arc(end[0], end[1], 3.5 * this.k, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    for (const trail of state.trails) this.stroke(trail.points, trail.dashed ? "rgba(240, 246, 250, 0.9)" : STYLE.focus, 2, trail.dashed ? [6, 5] : []);

    // The person's drawings and the scene's marks lie on the grass: areas first, strokes over them, all under the players.
    // Curved arrows are raised arcs in the air, drawn over the players in `above`.
    const marks = [...state.marks].sort((a, b) => Number(b.shape === "area" || b.shape === "circle") - Number(a.shape === "area" || a.shape === "circle"));
    for (const mark of marks) if (!this.isRaisedArc(mark)) this.mark(mark);

    // A solid player in focus keeps their kit and stands in a ring of the focus colour.
    if (this.solid) for (const figure of figures) if (figure.focus) {
      const stand = this.standing(figure);
      this.stroke(this.groundCircle([stand[0], 0.02, stand[2]], 0.75, 36), STYLE.focus, 2.4);
    }
  }

  /** What stands or is written over the players: stick figures (or the solid players' labels), the ball, labels and callouts. */
  above(state: SceneState): void {
    this.noteBoxes.length = 0;
    const ctx = this.ctx;
    const figures = this.sorted(state);

    // Callout chips are placed first so the small head labels can keep out of their way.
    const callouts = state.callouts.map((callout) => this.layoutCallout(callout)).filter((layout): layout is CalloutLayout => layout !== null);
    const chips = callouts.map((layout) => layout.box);
    for (const figure of figures) this.figure(figure, chips);

    // Solid players' pass draws the ball as a 3D sphere alongside them; stick figures keep the 2D disc.
    if (state.ball !== null && !this.solid) {
      const at = this.px(state.ball);
      if (at !== null) {
        const r = Math.max(3.5 * this.k, this.personPx([state.ball[0], 0, state.ball[2]]) * 0.065);
        ctx.fillStyle = "#ffffff";
        ctx.strokeStyle = "rgba(10, 20, 31, 0.6)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(at[0], at[1], r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // Curved arrows chosen as lofted passes are raised 3D arcs, drawn over the players in front of the grass.
    for (const mark of state.marks) if (this.isRaisedArc(mark)) this.aerialArrow(mark, mark.curve!);

    for (const measure of state.measures) if (measure.label !== null && measure.labelAt !== null) this.measureLabel(measure.labelAt, measure.label, measure.colour);
    const labels: Box[] = [...chips, ...this.chrome(state)];
    for (const mark of state.marks) if (mark.label !== null && mark.labelAt !== null) {
      const box = this.markLabel(mark);
      if (box !== null) labels.push(box);
    }
    // The person's notes shown on screen (ticket scl-7rb.13) keep clear of the shapes' labels and the callout chips.
    for (const mark of state.marks) if (mark.note !== null && mark.labelAt !== null) {
      const box = this.markNote(mark, labels);
      if (box !== null) {
        labels.push(box);
        if (mark.id !== null) this.noteBoxes.push({ id: mark.id, box });
      }
    }
    for (const layout of callouts) this.callout(layout);
  }

  /** Clips a screen polygon to the picture (plus a small margin), so off-screen ribbon pieces cost nothing. */
  private clipToPicture(points: Px[]): Px[] {
    const clipEdge = (input: Px[], axis: 0 | 1, value: number, keep: (v: number) => boolean): Px[] => {
      const out: Px[] = [];
      for (let index = 0; index < input.length; index += 1) {
        const a = input[index]!;
        const b = input[(index + 1) % input.length]!;
        const av = a[axis];
        const bv = b[axis];
        const ain = keep(av);
        const bin = keep(bv);
        if (ain) out.push(a);
        if (ain !== bin) {
          const t = (value - av) / (bv - av || 1);
          out.push(axis === 0 ? [value, a[1] + (b[1] - a[1]) * t] : [a[0] + (b[0] - a[0]) * t, value]);
        }
      }
      return out;
    };
    const margin = 2;
    let out = clipEdge(points, 0, -margin, (v) => v >= -margin);
    out = clipEdge(out, 0, this.width + margin, (v) => v <= this.width + margin);
    out = clipEdge(out, 1, -margin, (v) => v >= -margin);
    out = clipEdge(out, 1, this.height + margin, (v) => v <= this.height + margin);
    return out;
  }

  /** Fills ground-plane polygons (pitch metres) projected through the camera, each clipped to the picture. */
  private fillGround(polygons: readonly InkPolygon[], colour: string, lift = 0.03): void {
    const ctx = this.ctx;
    let any = false;
    ctx.save();
    ctx.fillStyle = colour;
    ctx.beginPath();
    for (const polygon of polygons) {
      if (polygon.length < 3) continue;
      const screen: Px[] = [];
      let visible = true;
      for (const point of polygon) {
        const p = this.px(pitchToWorld(point, lift));
        if (p === null) {
          visible = false;
          break;
        }
        screen.push(p);
      }
      if (!visible) continue;
      const clipped = this.clipToPicture(screen);
      if (clipped.length < 3) continue;
      any = true;
      clipped.forEach(([x, y], index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.closePath();
    }
    if (any) ctx.fill();
    ctx.restore();
  }

  /** Ground metres per output pixel across the path at a pitch point and tangent (for sizing ground-plane ink). */
  private groundMetresPerPixel(point: Vec2, tangent: Vec2, lift = 0.03): number | null {
    const nx = -tangent[1];
    const ny = tangent[0];
    const a = this.px(pitchToWorld(point, lift));
    const b = this.px(pitchToWorld([point[0] + nx * 0.5, point[1] + ny * 0.5], lift));
    if (a === null || b === null) return null;
    const pixels = Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5;
    return pixels > 1e-6 ? 1 / pixels : null;
  }

  /** The ground disc of a chain marker, sized from its centre. */
  private markerMetresPerPixel(point: Vec2, lift = 0.03): number | null {
    const a = this.px(pitchToWorld(point, lift));
    if (a === null) return null;
    for (const [dx, dy] of [[0.5, 0], [0, 0.5], [-0.5, 0], [0, -0.5]] as Vec2[]) {
      const b = this.px(pitchToWorld([point[0] + dx, point[1] + dy], lift));
      if (b === null) continue;
      const pixels = Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5;
      if (pixels > 1e-6) return 1 / pixels;
    }
    return null;
  }

  /** A curved arrow with its three control places, eligible for the raised-arc style. */
  private isCurvedArrow(mark: DrawnMark): boolean {
    return mark.shape === "arrow" && mark.curve !== undefined && mark.curve.length >= 3;
  }

  /** A curved arrow automatically chosen as a lofted pass (or explicitly styled arc). */
  private isRaisedArc(mark: DrawnMark): boolean {
    return this.isCurvedArrow(mark) && mark.curve3d === "arc";
  }

  /** The ground quadratic through an arrow's tail, bend and tip places (pitch metres). */
  private arrowGroundPath(curve: readonly Vec3[], samples = 40): Vec2[] | null {
    const controls = curve.slice(0, 3).map(worldToPitch);
    const [a, b, c] = controls as [Vec2, Vec2, Vec2];
    if (a === undefined || b === undefined || c === undefined) return null;
    const control: Vec2 = [2 * b[0] - (a[0] + c[0]) / 2, 2 * b[1] - (a[1] + c[1]) / 2];
    const path: Vec2[] = [];
    for (let step = 0; step <= samples; step += 1) {
      const t = step / samples;
      const u = 1 - t;
      path.push([u * u * a[0] + 2 * u * t * control[0] + t * t * c[0], u * u * a[1] + 2 * u * t * control[1] + t * t * c[1]]);
    }
    return path;
  }

  /** A ground quadratic lifted to a world height at each point and projected to screen runs (split where behind the camera). */
  private liftedScreenPath(ground: readonly Vec2[], lift: (t: number) => number): Px[][] {
    const runs: Px[][] = [];
    let run: Px[] = [];
    for (let index = 0; index < ground.length; index += 1) {
      const t = ground.length <= 1 ? 0 : index / (ground.length - 1);
      const screen = this.px(pitchToWorld(ground[index]!, lift(t)));
      if (screen === null) {
        if (run.length > 1) runs.push(run);
        run = [];
        continue;
      }
      run.push(screen);
    }
    if (run.length > 1) runs.push(run);
    return runs;
  }

  /** The production screen-space arrow stroke, dashes and head along one or more projected runs. */
  private strokeScreenArrow(mark: DrawnMark, path: Px[][]): void {
    if (path.length === 0) return;
    const ctx = this.ctx;
    const k = this.k;
    const width = Math.max(1.5, mark.width * 0.75);
    let runs = path;
    let head: Px[] | null = null;
    const run = runs[runs.length - 1];
    if (run !== undefined && run.length >= 2) {
      const tip = run[run.length - 1]!;
      const headLength = Math.max(width * 3.6, 14) * k;
      let back = run.length - 2;
      while (back > 0 && Math.hypot(tip[0] - run[back]![0], tip[1] - run[back]![1]) < headLength) back -= 1;
      const from = run[Math.max(0, back)]!;
      const norm = Math.hypot(tip[0] - from[0], tip[1] - from[1]) || 1;
      const ux = (tip[0] - from[0]) / norm;
      const uy = (tip[1] - from[1]) / norm;
      const base: Px = [tip[0] - ux * headLength, tip[1] - uy * headLength];
      const half = headLength * 0.55;
      head = [tip, [base[0] - uy * half, base[1] + ux * half], [base[0] + uy * half, base[1] - ux * half]];
      const cut = headLength * 0.75;
      const body = run.filter((point) => Math.hypot(tip[0] - point[0], tip[1] - point[1]) > cut);
      body.push([tip[0] - ux * cut, tip[1] - uy * cut]);
      runs = [...runs.slice(0, -1), body];
    }
    const grass = this.daylight;
    ctx.save();
    ctx.globalAlpha *= mark.opacity;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const pass of [
      { colour: grass ? `rgba(${this.tone.ink}, 0.6)` : "rgba(0, 0, 0, 0.35)", w: width + (grass ? 2.4 : 3), dash: grass && mark.dashed, shadow: grass },
      { colour: mark.colour, w: width, dash: mark.dashed, shadow: false },
    ]) {
      ctx.save();
      if (pass.shadow) this.shadow();
      ctx.strokeStyle = pass.colour;
      ctx.lineWidth = pass.w * k;
      ctx.setLineDash(pass.dash ? [width * 2.4 * k, width * 1.8 * k] : []);
      this.strokeClipped(runs, Boolean(pass.dash));
      ctx.restore();
    }
    ctx.setLineDash([]);
    if (head !== null) {
      ctx.save();
      this.shadow();
      ctx.fillStyle = mark.colour;
      ctx.strokeStyle = grass ? `rgba(${this.tone.ink}, 0.6)` : "rgba(0, 0, 0, 0.35)";
      ctx.lineWidth = 1.5 * k;
      ctx.beginPath();
      head.forEach(([x, y], index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  /**
   * A curved arrow chosen as a lofted pass drawn as a true 3D raised arc: the ground quadratic lifted by a
   * parabolic height (12 cm at the ends, peak 16% of its length clamped 0.8-5 m), projected over the players.
   */
  private aerialArrow(mark: DrawnMark, curve: readonly Vec3[]): void {
    const ground = this.arrowGroundPath(curve);
    if (ground === null) return;
    let length = 0;
    for (let index = 1; index < ground.length; index += 1) {
      const p0 = ground[index - 1]!;
      const p1 = ground[index]!;
      length += Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    }
    const peak = Math.max(0.8, Math.min(5, length * 0.16));
    const arc = this.liftedScreenPath(ground, (t) => 0.12 + peak * Math.sin(Math.PI * t));
    if (arc.length > 0) this.strokeScreenArrow(mark, arc);
  }

  /** The ground polygon of a shape filled, then its outline/arrow laid flat as ground ribbons. */
  private mark(mark: DrawnMark): void {
    if (mark.shape === "label") return;
    const ctx = this.ctx;
    const k = this.k;
    ctx.save();
    ctx.globalAlpha *= mark.opacity;
    const runs = this.polyline(mark.points);
    if ((mark.shape === "area" || mark.shape === "circle") && mark.fill !== null && mark.fillOpacity > 0) {
      ctx.fillStyle = withAlpha(mark.fill, mark.fillOpacity);
      for (const run of runs) {
        ctx.beginPath();
        run.forEach(([x, y], index) => (index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.closePath();
        ctx.fill();
      }
    }
    // Everything stroked on the grass is built in pitch metres and projected, so width, dashes and
    // arrowheads foreshorten with the pitch instead of keeping a fixed screen size. Freehand pen strokes
    // keep the production screen-space stroke, where a ribbon distorted their clean look.
    const raw = mark.points.map(worldToPitch);
    if (mark.screenStroke) {
      const width = Math.max(1.5, mark.width * 0.75);
      const dash = mark.dashed ? [width * 2.4, width * 1.8] : [];
      if (this.daylight) {
        ctx.save();
        this.shadow();
        this.strokeRuns(mark.points, `rgba(${this.tone.ink}, 0.6)`, width + 2.4, dash);
        ctx.restore();
      } else {
        this.strokeRuns(mark.points, "rgba(0, 0, 0, 0.35)", width + 3, []);
      }
      this.strokeRuns(mark.points, mark.colour, width, dash);
    } else if (raw.length >= 2) {
      let pitchPath = raw;
      let closed = false;
      if (mark.shape === "area" || mark.shape === "circle") {
        const first = raw[0]!;
        const last = raw[raw.length - 1]!;
        if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-4) {
          pitchPath = raw.slice(0, -1);
          closed = true;
        }
      }
      const frame = inkFrame(pitchPath);
      const width = Math.max(1.5, mark.width * 0.75);
      const widthPx = width * k;
      const extraPx = (this.daylight ? 2.4 : 3) * k;
      const headPx = Math.max(width * 3.6, 14) * k;
      const mppAcross = frame === null ? null : this.groundMetresPerPixel(frame.at, frame.tangent);
      const mppAlong = frame === null ? null : this.groundMetresPerPixel(frame.at, [-frame.tangent[1], frame.tangent[0]]);
      if (mppAcross !== null && mppAlong !== null && pitchPath.length >= 2) {
        const widthM = widthPx * mppAcross;
        const minPx = Math.max(widthPx * 0.75, 1.25 * k);
        const maxPx = Math.max(minPx, widthPx * 1.35);
        const mppAt = (point: Vec2, tangent: Vec2): number => this.groundMetresPerPixel(point, tangent) ?? mppAcross;
        // True ground perspective, clamped so a line stays legible far away and never turns fat up close.
        const widthAt: InkWidth = (point, tangent) => {
          const mpp = mppAt(point, tangent);
          return Math.min(maxPx * mpp, Math.max(minPx * mpp, widthM));
        };
        const haloAt: InkWidth = (point, tangent) => widthAt(point, tangent) + extraPx * mppAt(point, tangent);
        const headM = headPx * mppAlong;
        const headHalfM = headPx * 0.55 * mppAcross;
        const dash = mark.dashed ? { dash: widthPx * 2.4 * mppAlong, gap: widthPx * 1.8 * mppAlong } : {};
        const haloColour = this.daylight ? `rgba(${this.tone.ink}, 0.6)` : "rgba(0, 0, 0, 0.35)";
        if (mark.shape === "arrow") {
          const arrow = inkArrow(pitchPath, widthAt, { haloWidth: haloAt, headLength: headM, headWidth: headHalfM, ...dash });
          if (arrow !== null) {
            const halo = [...arrow.shaftHalo, arrow.headHalo];
            const colour = [...arrow.shaft, arrow.head];
            ctx.save();
            this.shadow();
            this.fillGround(halo, haloColour);
            ctx.restore();
            this.fillGround(colour, mark.colour);
          }
        } else {
          const halo = inkStroke(pitchPath, haloAt, { closed, ...dash });
          const colour = inkStroke(pitchPath, widthAt, { closed, ...dash });
          ctx.save();
          this.shadow();
          this.fillGround(halo, haloColour);
          ctx.restore();
          this.fillGround(colour, mark.colour);
        }
      }
    }
    // Chain markers lie on the grass as well (ground discs, not screen circles).
    const markerWidth = Math.max(1.5, mark.width * 0.75) * k;
    const markerRadiusPx = Math.max(markerWidth * 1.2, 5 * k);
    for (const marker of mark.markers) {
      const point = worldToPitch(marker);
      const mpp = this.markerMetresPerPixel(point);
      if (mpp === null) continue;
      const radius = markerRadiusPx * mpp;
      const halo = inkDisc(point, radius + 1.5 * k * mpp, 12);
      const disc = inkDisc(point, radius, 12);
      this.fillGround([halo], "rgba(0, 0, 0, 0.45)");
      this.fillGround([disc], mark.colour);
    }
    ctx.restore();
  }

  /** A shape's words as a chip in its colour: a label's own pointer chip, or a caption above an arrow's tip, a line's end, an area's middle. */
  private markLabel(mark: DrawnMark): Box | null {
    const at = this.px(mark.labelAt!);
    if (at === null) return null;
    const ctx = this.ctx;
    const k = this.k;
    const size = (mark.shape === "label" ? 19 : 16) * k;
    ctx.save();
    ctx.globalAlpha *= mark.opacity;
    ctx.font = this.font(mark.shape === "label" ? 19 : 16);
    ctx.textBaseline = "middle";
    const w = ctx.measureText(mark.label!).width + size * 0.9;
    const h = size * 1.3;
    const tip = mark.shape === "label" ? size * 0.45 : 0;
    const lift = mark.shape === "label" ? 0 : mark.shape === "area" || mark.shape === "circle" ? -h / 2 : 10 * k;
    const x = at[0] - w / 2;
    const y = at[1] - lift - tip - h;
    ctx.fillStyle = mark.colour;
    ctx.strokeStyle = this.daylight ? `rgba(${this.tone.ink}, 0.55)` : "rgba(0, 0, 0, 0.25)";
    ctx.lineWidth = k;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, size * 0.28);
    ctx.save();
    this.shadow();
    ctx.fill();
    ctx.restore();
    ctx.stroke();
    if (tip > 0) {
      ctx.beginPath();
      ctx.moveTo(at[0] - tip, y + h - 0.5);
      ctx.lineTo(at[0], at[1]);
      ctx.lineTo(at[0] + tip, y + h - 0.5);
      ctx.closePath();
      ctx.fill();
    }
    ctx.fillStyle = inkOn(mark.colour);
    ctx.textAlign = "center";
    ctx.fillText(mark.label!, at[0], y + h / 2 + 0.5);
    ctx.restore();
    return { x, y, w, h: h + tip };
  }

  /** Where the flat overlay writes over the picture (the header strip, the footage inset and its caption, the info card): notes keep out. */
  private chrome(state: SceneState): Box[] {
    const k = this.k;
    const boxes: Box[] = [{ x: 0, y: 0, w: this.width, h: 48 * k }];
    const rect = insetRect(this.width, this.height, state.inset.aspect);
    if (state.panel) boxes.push({ x: 0, y: rect.y - 24 * k, w: this.width, h: this.height - rect.y + 24 * k });
    else if (state.inset.show) boxes.push({ x: rect.x, y: rect.y - 24 * k, w: rect.w, h: rect.h + 24 * k });
    return boxes;
  }

  /**
   * A shape's note on screen (ticket scl-7rb.13): the footage overlay's chip
   * (dark, the shape's colour down its left edge, a leader to the shape),
   * placed by the same rule (shared/clip-note.ts) beside the shape's label
   * point, clear of its end points and of the labels already drawn.
   */
  private markNote(mark: DrawnMark, avoid: readonly Box[]): Box | null {
    const anchor = this.px(mark.labelAt!);
    if (anchor === null) return null;
    const ctx = this.ctx;
    const k = this.k;
    const size = NOTE_SIZE * k;
    ctx.save();
    ctx.globalAlpha *= mark.opacity;
    ctx.font = this.font(NOTE_SIZE);
    const lines = wrapNote(mark.note!, NOTE_MAX_WIDTH * k, (text) => ctx.measureText(text).width);
    if (lines.length === 0) {
      ctx.restore();
      return null;
    }
    const padX = size * 0.55;
    const padY = size * 0.4;
    const lineH = size * 1.2;
    const accent = size * 0.22;
    const w = Math.max(...lines.map((line) => ctx.measureText(line).width)) + padX * 2 + accent;
    const h = lines.length * lineH + padY * 2;
    const ends: Px[] = [];
    if (mark.shape === "arrow" || mark.shape === "line") {
      for (const point of [mark.points[0], mark.points[mark.points.length - 1]]) {
        const p = point === undefined ? null : this.px(point);
        if (p !== null) ends.push(p);
      }
    }
    const center = mark.noteAt == null ? undefined : ([mark.noteAt[0] * this.width, mark.noteAt[1] * this.height] as Px);
    const box = placeNote(anchor, { w, h }, { width: this.width, height: this.height }, {
      gap: 26 * k,
      margin: 8 * k,
      ends,
      avoid,
      ...(center === undefined ? {} : { center }),
    });
    if (box === null) {
      ctx.restore();
      return null;
    }
    const start = leaderStart(box, anchor);
    const end = leaderEnd(start, anchor, 5 * k);
    ctx.lineCap = "round";
    for (const pass of [
      { colour: "rgba(0, 0, 0, 0.35)", w: 5 },
      { colour: mark.colour, w: 2 },
    ]) {
      ctx.strokeStyle = pass.colour;
      ctx.lineWidth = pass.w * k;
      ctx.beginPath();
      ctx.moveTo(start[0], start[1]);
      ctx.lineTo(end[0], end[1]);
      ctx.stroke();
    }
    ctx.fillStyle = "rgba(12, 12, 14, 0.86)";
    ctx.beginPath();
    ctx.roundRect(box.x, box.y, box.w, box.h, size * 0.25);
    ctx.save();
    this.shadow();
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = "rgba(0, 0, 0, 0.3)";
    ctx.lineWidth = k;
    ctx.stroke();
    ctx.fillStyle = mark.colour;
    ctx.fillRect(box.x, box.y, accent, box.h);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    lines.forEach((line, index) => ctx.fillText(line, box.x + accent + padX, box.y + padY + index * lineH + size * 0.92));
    ctx.restore();
    return box;
  }

  private figure(figure: Figure, chips: readonly Box[] = []): void {
    if (this.solid) return this.solidLabel(figure, chips);
    const ctx = this.ctx;
    const height = this.personPx(figure.foot);
    if (height < 2) return;
    const joints = figure.joints.map((joint) => this.px(joint));
    const width = Math.max(1.3, height * 0.05);
    ctx.save();
    ctx.strokeStyle = figure.colour;
    ctx.fillStyle = figure.colour;
    ctx.lineWidth = width;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const seg = (a: number, b: number) => {
      const pa = joints[a];
      const pb = joints[b];
      if (pa === null || pb === null || pa === undefined || pb === undefined) return;
      ctx.beginPath();
      ctx.moveTo(pa[0], pa[1]);
      ctx.lineTo(pb[0], pb[1]);
      ctx.stroke();
    };
    const mid = (a: number, b: number): Px | null => {
      const pa = joints[a];
      const pb = joints[b];
      return pa === null || pb === null || pa === undefined || pb === undefined ? null : [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2];
    };
    // Legs, arms, the torso as a spine plus shoulder and hip bars.
    for (const [a, b] of [[11, 13], [13, 15], [12, 14], [14, 16], [5, 7], [7, 9], [6, 8], [8, 10], [5, 6], [11, 12]] as const) seg(a, b);
    const neck = mid(5, 6);
    const pelvis = mid(11, 12);
    if (neck !== null && pelvis !== null) {
      ctx.beginPath();
      ctx.moveTo(neck[0], neck[1]);
      ctx.lineTo(pelvis[0], pelvis[1]);
      ctx.stroke();
    }
    const head = this.px([figure.head[0], figure.head[1] + 0.06, figure.head[2]]);
    if (head !== null) {
      if (neck !== null) {
        ctx.beginPath();
        ctx.moveTo(neck[0], neck[1]);
        ctx.lineTo(head[0], head[1]);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(head[0], head[1], Math.max(2.2, height * 0.075), 0, Math.PI * 2);
      ctx.fill();
      if (figure.label !== null) {
        ctx.font = this.font(Math.min(15, Math.max(9, (height / this.k) * 0.15)));
        ctx.textBaseline = "middle";
        const x = head[0] + Math.max(5, height * 0.12);
        const y = head[1] - height * 0.06;
        const w = ctx.measureText(figure.label).width;
        const size = Math.min(15, Math.max(9, (height / this.k) * 0.15)) * this.k;
        // A callout chip says more than the small number: the number gives way where they would overlap.
        const box: Box = { x: x - 2, y: y - size * 0.6, w: w + 4, h: size * 1.2 };
        if (!chips.some((chip) => intersects(chip, box))) ctx.fillText(figure.label, x, y);
      }
    }
    ctx.restore();
  }

  /** A solid player's number or name beside their head, haloed so it reads over grass and kits. */
  private solidLabel(figure: Figure, chips: readonly Box[]): void {
    if (figure.label === null) return;
    const ctx = this.ctx;
    const stand = figure.body.at;
    const height = this.personPx(stand);
    if (height < 6) return;
    const head = this.px([stand[0], stand[1] + 1.86, stand[2]]);
    if (head === null) return;
    const size = Math.min(15, Math.max(9, (height / this.k) * 0.15));
    ctx.save();
    ctx.font = this.font(size);
    ctx.textBaseline = "middle";
    const x = head[0] + Math.max(5, height * 0.14);
    const y = head[1] - height * 0.04;
    const w = ctx.measureText(figure.label).width;
    // A callout chip says more than the small number: the number gives way where they would overlap.
    const box: Box = { x: x - 2, y: y - size * this.k * 0.6, w: w + 4, h: size * this.k * 1.2 };
    if (!chips.some((chip) => intersects(chip, box))) {
      ctx.lineWidth = 3 * this.k;
      ctx.lineJoin = "round";
      ctx.strokeStyle = `rgba(${this.tone.ink}, 0.7)`;
      ctx.strokeText(figure.label, x, y);
      ctx.fillStyle = figure.focus ? STYLE.focus : "#ffffff";
      ctx.fillText(figure.label, x, y);
    }
    ctx.restore();
  }

  private measureLabel(at: Vec3, label: string, colour: string): void {
    const ctx = this.ctx;
    const p = this.px(at);
    if (p === null) return;
    ctx.save();
    ctx.font = this.font(15);
    const w = ctx.measureText(label).width + 14 * this.k;
    const h = 24 * this.k;
    const x = p[0] + 8 * this.k;
    const y = p[1] - h - 8 * this.k;
    ctx.fillStyle = "rgba(8, 18, 28, 0.92)";
    ctx.save();
    this.shadow();
    ctx.fillRect(x, y, w, h);
    ctx.restore();
    ctx.strokeStyle = colour === STYLE.red ? STYLE.red : "#e8eef3";
    ctx.lineWidth = 1.2;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    ctx.fillStyle = "#ffffff";
    ctx.textBaseline = "middle";
    ctx.fillText(label, x + 7 * this.k, y + h / 2 + 0.5);
    ctx.restore();
  }

  /** Where a callout chip goes (null when its player is off screen), measured once for both the head labels and the drawing. */
  private layoutCallout(callout: SceneState["callouts"][number]): CalloutLayout | null {
    const ctx = this.ctx;
    const anchor = this.px(callout.anchor);
    if (anchor === null) return null;
    const k = this.k;
    const colour = callout.tone === "mistake" ? STYLE.red : STYLE.green;
    ctx.save();
    const h = 24 * k;
    const numberBox = callout.number !== null ? 20 * k : 0;
    ctx.font = this.font(15);
    const nameW = ctx.measureText(callout.name).width;
    ctx.font = this.font(9.5);
    const action = callout.action?.toUpperCase() ?? "";
    const actionW = action === "" ? 0 : [...action].reduce((sum, char) => sum + ctx.measureText(char).width + 1.2 * k, 0);
    ctx.restore();
    const w = (numberBox > 0 ? numberBox + 6 * k : 4 * k) + nameW + (actionW > 0 ? 10 * k + actionW : 0) + 10 * k;
    const x = Math.min(this.width - w - 8 * k, anchor[0] - w * 0.35);
    const y = anchor[1] - h - 34 * k;
    return { callout, anchor, box: { x, y, w, h }, colour, nameW, action, numberBox };
  }

  private callout(layout: CalloutLayout): void {
    const ctx = this.ctx;
    const k = this.k;
    const { callout, anchor, colour, nameW, action, numberBox: box } = layout;
    const { x, y, w, h } = layout.box;
    ctx.save();
    ctx.textBaseline = "middle";
    // The leader from the chip to the player.
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(x + w * 0.55, y + h);
    ctx.lineTo(anchor[0], anchor[1]);
    ctx.stroke();
    ctx.fillStyle = "rgba(8, 20, 30, 0.9)";
    ctx.save();
    this.shadow();
    ctx.fillRect(x, y, w, h);
    ctx.restore();
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    let at = x + 3 * k;
    if (box > 0) {
      ctx.fillStyle = colour;
      ctx.fillRect(at, y + 3 * k, box, h - 6 * k);
      ctx.fillStyle = "#06121b";
      ctx.font = this.font(12);
      ctx.textAlign = "center";
      ctx.fillText(callout.number!, at + box / 2, y + h / 2 + 0.5);
      ctx.textAlign = "left";
      at += box + 6 * k;
    } else at += 4 * k;
    ctx.fillStyle = "#ffffff";
    ctx.font = this.font(15);
    ctx.fillText(callout.name, at, y + h / 2 + 0.5);
    if (action !== "") {
      ctx.fillStyle = colour;
      this.spaced(action, at + nameW + 10 * k, y + h / 2 + 1, 9.5, 1.2);
    }
    ctx.restore();
  }

  /** `text` cut with an ellipsis to fit `max` pixels in the current font. */
  private fit(text: string, max: number): string {
    const ctx = this.ctx;
    if (ctx.measureText(text).width <= max) return text;
    let cut = text;
    while (cut.length > 1 && ctx.measureText(`${cut}…`).width > max) cut = cut.slice(0, -1);
    return `${cut.trimEnd()}…`;
  }

  /**
   * The grass look's overlay, lighter than the studio dashboard: a thin
   * shaded strip carries the header, and (only with the scene entry's
   * `panel: true`) the clock with its timeline, the headline metric and
   * the event log share one translucent card beside the footage inset. Everything with words sits on a backing of its own,
   * so a 3D figure behind it is dimmed instead of running through the text.
   */
  private hudCard(state: SceneState, inset: CanvasImageSource | null): void {
    const ctx = this.ctx;
    const k = this.k;
    const W = this.width;
    const H = this.height;
    ctx.save();
    ctx.textBaseline = "middle";

    // The header on a soft strip fading into the picture.
    const strip = ctx.createLinearGradient(0, 0, 0, 60 * k);
    strip.addColorStop(0, `rgba(${this.tone.strip}, 0.55)`);
    strip.addColorStop(1, `rgba(${this.tone.strip}, 0)`);
    ctx.fillStyle = strip;
    ctx.fillRect(0, 0, W, 60 * k);
    ctx.fillStyle = `rgba(${this.tone.paper}, 0.8)`;
    let x = 40 * k;
    for (const stat of state.header.stats) {
      this.spaced(stat, x, 24 * k, 11, 2);
      ctx.font = this.font(11);
      x += [...stat].reduce((sum, char) => sum + ctx.measureText(char).width + 2 * k, 0) + 22 * k;
    }
    ctx.fillStyle = STYLE.green;
    this.spaced(state.header.title, W - 40 * k, 24 * k, 11, 2, "right");

    const margin = 36 * k;
    const rect = insetRect(W, H, state.inset.aspect);
    const showInset = state.inset.show;
    const hasMetric = state.metric !== null;
    const hasLog = state.log.total > 0;
    const rowH = 44 * k;
    const x0 = showInset ? rect.x + rect.w + 16 * k : margin;
    const right = W - margin;
    const h = hasMetric || hasLog ? rect.h : rowH;
    const bottom = rect.y + rect.h;
    const y0 = bottom - h;
    const pad = 16 * k;

    // The inset: its caption, the footage, a thin frame, a soft shadow.
    if (showInset) {
      ctx.fillStyle = `rgba(${this.tone.paper}, 0.85)`;
      ctx.save();
      this.shadow(0.8);
      this.spaced(state.inset.label.toUpperCase(), rect.x, rect.y - 12 * k, 10.5, 1.6);
      ctx.fillStyle = "#000000";
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      ctx.restore();
      if (inset !== null) ctx.drawImage(inset, rect.x, rect.y, rect.w, rect.h);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.7)";
      ctx.lineWidth = 1;
      ctx.strokeRect(rect.x - 0.5, rect.y - 0.5, rect.w + 1, rect.h + 1);
    }

    // The card, only when the scene entry asks for it (`panel: true`).
    if (!state.panel) {
      ctx.restore();
      return;
    }
    ctx.save();
    this.shadow(0.8);
    ctx.fillStyle = `rgba(${this.tone.card}, 0.68)`;
    ctx.beginPath();
    ctx.roundRect(x0, y0, right - x0, h, 6 * k);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.1)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x0 + 0.5, y0 + 0.5, right - x0 - 1, h - 1, 6 * k);
    ctx.stroke();

    // Row one: the clock, the timeline with its event ticks, the speed.
    const tl = state.timeline;
    const rowY = y0 + rowH / 2;
    ctx.fillStyle = "#ffffff";
    ctx.font = this.font(16);
    ctx.textAlign = "left";
    ctx.fillText(formatClock(tl.now), x0 + pad, rowY);
    ctx.font = this.font(11);
    const speedW = [...tl.speed].reduce((sum, char) => sum + ctx.measureText(char).width + 2 * k, 0);
    const barLeft = x0 + pad + 76 * k;
    const barRight = right - pad - speedW - 20 * k;
    const span = Math.max(0.001, tl.to - tl.from);
    const xAt = (t: number) => barLeft + (Math.max(0, Math.min(1, (t - tl.from) / span)) * (barRight - barLeft));
    ctx.fillStyle = `rgba(${this.tone.paper}, 0.2)`;
    ctx.fillRect(barLeft, rowY - 0.75 * k, barRight - barLeft, 1.5 * k);
    ctx.fillStyle = STYLE.green;
    ctx.fillRect(barLeft, rowY - 1.25 * k, Math.max(0, xAt(tl.now) - barLeft), 2.5 * k);
    for (const tick of tl.ticks) {
      const past = tick.t <= tl.now + 1e-6;
      ctx.fillStyle = tick.tone === "mistake" ? STYLE.red : past ? STYLE.green : `rgba(${this.tone.paper}, 0.45)`;
      ctx.fillRect(xAt(tick.t) - 1 * k, rowY - 6 * k, 2 * k, 7 * k);
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(xAt(tl.now) - 1.2 * k, rowY - 9 * k, 2.4 * k, 18 * k);
    ctx.fillStyle = `rgba(${this.tone.paper}, 0.7)`;
    this.spaced(tl.speed, right - pad, rowY + 1, 11, 2, "right");

    if (hasMetric || hasLog) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.1)";
      ctx.fillRect(x0 + pad, y0 + rowH, right - x0 - 2 * pad, 1 * k);
    }

    // The headline metric, left of the log.
    let logLeft = x0 + pad;
    if (state.metric !== null) {
      const metric = state.metric;
      const column = 236 * k;
      const colour = metric.tone === "mistake" ? STYLE.red : STYLE.green;
      ctx.fillStyle = colour;
      ctx.textBaseline = "alphabetic";
      ctx.font = this.font(42);
      const valueY = y0 + rowH + 62 * k;
      ctx.fillText(metric.value, x0 + pad, valueY);
      const valueW = ctx.measureText(metric.value).width;
      if (metric.unit !== "") {
        ctx.font = this.font(18);
        ctx.fillText(metric.unit, x0 + pad + valueW + 4 * k, valueY);
      }
      ctx.textBaseline = "middle";
      ctx.fillStyle = `rgba(${this.tone.paper}, 0.85)`;
      // The caption wraps into two lines when it is long, each cut to the column.
      ctx.font = this.font(11);
      const words = metric.label.toUpperCase().split(/\s+/);
      const lines: string[] = [];
      for (const word of words) {
        const last = lines[lines.length - 1];
        if (last !== undefined && ctx.measureText(`${last} ${word}`).width + 1.4 * k * (last.length + word.length) <= column - pad) lines[lines.length - 1] = `${last} ${word}`;
        else lines.push(word);
      }
      lines.slice(0, 2).forEach((line, index) => this.spaced(index === 1 && lines.length > 2 ? `${line}…` : line, x0 + pad, valueY + (17 + index * 15) * k, 11, 1.4));
      if (hasLog) {
        ctx.fillStyle = "rgba(255, 255, 255, 0.1)";
        ctx.fillRect(x0 + column, y0 + rowH + 10 * k, 1 * k, h - rowH - 20 * k);
      }
      logLeft = x0 + column + pad;
    }

    // The event log: as many rows as the card holds, the current one in the middle when it can be.
    if (hasLog) {
      const logRight = right - pad;
      const headY = y0 + rowH + 17 * k;
      ctx.fillStyle = `rgba(${this.tone.paper}, 0.9)`;
      this.spaced("EVENT LOG", logLeft, headY, 11, 2);
      ctx.fillStyle = `rgba(${this.tone.paper}, 0.6)`;
      this.spaced(`${Math.max(0, state.log.current + 1)} / ${state.log.total}`, logRight, headY, 11, 1.5, "right");
      const rowStep = 21 * k;
      const firstY = headY + 22 * k;
      const visible = Math.max(1, Math.floor((bottom - 8 * k - firstY) / rowStep) + 1);
      const rows = state.log.rows;
      const first = Math.max(0, Math.min(rows.length - visible, state.log.current - Math.floor((visible - 1) / 2)));
      const whoX = logLeft + (logRight - logLeft) * 0.5;
      const clockW = 44 * k;
      for (let index = first; index < Math.min(rows.length, first + visible); index += 1) {
        const row = rows[index]!;
        const y = firstY + (index - first) * rowStep;
        const current = index === state.log.current;
        const future = index > state.log.current;
        if (current) {
          ctx.fillStyle = row.tone === "mistake" ? "rgba(242, 119, 95, 0.16)" : "rgba(46, 211, 160, 0.14)";
          ctx.fillRect(logLeft - 6 * k, y - 10 * k, logRight - logLeft + 12 * k, 20 * k);
          ctx.fillStyle = row.tone === "mistake" ? STYLE.red : STYLE.green;
          ctx.fillRect(logLeft - 6 * k, y - 10 * k, 2.5 * k, 20 * k);
        }
        ctx.font = this.font(13.5);
        ctx.fillStyle = current ? "#ffffff" : future ? `rgba(${this.tone.paper}, 0.4)` : `rgba(${this.tone.paper}, 0.75)`;
        ctx.textAlign = "left";
        ctx.fillText(this.fit(row.label, whoX - logLeft - 10 * k), logLeft, y);
        ctx.fillText(this.fit(row.who, logRight - clockW - whoX - 8 * k), whoX, y);
        ctx.textAlign = "right";
        ctx.fillText(formatClock(row.t), logRight, y);
        ctx.textAlign = "left";
      }
    }
    ctx.restore();
  }

  hud(state: SceneState, inset: CanvasImageSource | null): void {
    if (this.daylight) {
      this.hudCard(state, inset);
      return;
    }
    const ctx = this.ctx;
    const k = this.k;
    const W = this.width;
    ctx.save();
    ctx.textBaseline = "middle";
    // A halo of the background round everything, so a figure behind the words never runs through them.
    ctx.shadowColor = "rgba(10, 20, 31, 0.95)";
    ctx.shadowBlur = 6 * k;
    // Header.
    ctx.fillStyle = STYLE.muted;
    let x = 58 * k;
    for (const stat of state.header.stats) {
      this.spaced(stat, x, 27 * k, 11.5, 2);
      ctx.font = this.font(11.5);
      x += [...stat].reduce((sum, char) => sum + ctx.measureText(char).width + 2 * k, 0) + 24 * k;
    }
    ctx.fillStyle = STYLE.green;
    this.spaced(state.header.title, W - 58 * k, 27 * k, 11.5, 2, "right");

    // The info card's parts (headline metric, timeline, event log), only when the scene entry asks for them.
    if (state.panel) this.studioPanel(state);

    // The inset: its frame and caption; the footage itself is the caller's (or the render's) to fill.
    if (state.inset.show) {
      const rect = insetRect(this.width, this.height, state.inset.aspect);
      ctx.fillStyle = STYLE.text;
      this.spaced(state.inset.label.toUpperCase(), rect.x, rect.y - 13 * k, 11, 1.6);
      ctx.fillStyle = "#000000";
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      if (inset !== null) ctx.drawImage(inset, rect.x, rect.y, rect.w, rect.h);
      ctx.strokeStyle = "rgba(232, 238, 243, 0.55)";
      ctx.lineWidth = 1;
      ctx.strokeRect(rect.x - 0.5, rect.y - 0.5, rect.w + 1, rect.h + 1);
    }
    ctx.restore();
  }

  /** The studio look's info card: the headline metric, the clock with its timeline, and the event log. */
  private studioPanel(state: SceneState): void {
    const ctx = this.ctx;
    const k = this.k;
    const W = this.width;
    // The headline metric.
    const left = 360 * k;
    if (state.metric !== null) {
      const colour = state.metric.tone === "mistake" ? STYLE.red : STYLE.green;
      ctx.fillStyle = colour;
      ctx.textBaseline = "alphabetic";
      ctx.font = this.font(56);
      ctx.fillText(state.metric.value, left, 470 * k);
      const valueW = ctx.measureText(state.metric.value).width;
      if (state.metric.unit !== "") {
        ctx.font = this.font(22);
        ctx.fillText(state.metric.unit, left + valueW + 4 * k, 470 * k);
      }
      ctx.textBaseline = "middle";
      ctx.fillStyle = STYLE.text;
      this.spaced(state.metric.label.toUpperCase(), left, 490 * k, 12, 1.6);
    }

    // The timeline: clock, bar with event ticks, speed.
    const tl = state.timeline;
    const barLeft = 436 * k;
    const barRight = W - 300 * k;
    const span = Math.max(0.001, tl.to - tl.from);
    const xAt = (t: number) => barLeft + ((t - tl.from) / span) * (barRight - barLeft);
    ctx.fillStyle = STYLE.text;
    ctx.font = this.font(16);
    ctx.fillText(formatClock(tl.now), left, 529 * k);
    ctx.fillStyle = "rgba(232, 238, 243, 0.16)";
    ctx.fillRect(barLeft, 528 * k, barRight - barLeft, 1.5 * k);
    ctx.fillStyle = STYLE.green;
    ctx.fillRect(barLeft, 527.5 * k, Math.max(0, xAt(tl.now) - barLeft), 2.5 * k);
    for (const tick of tl.ticks) {
      const past = tick.t <= tl.now + 1e-6;
      ctx.fillStyle = tick.tone === "mistake" ? STYLE.red : past ? STYLE.green : "rgba(232, 238, 243, 0.4)";
      ctx.fillRect(xAt(tick.t) - 1 * k, 522 * k, 2 * k, 7 * k);
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(xAt(tl.now) - 1.2 * k, 518 * k, 2.4 * k, 18 * k);
    ctx.fillStyle = STYLE.muted;
    this.spaced(tl.speed, W - 58 * k, 530 * k, 12, 2, "right");

    // A rule across the whole picture, then the event log.
    ctx.fillStyle = "rgba(232, 238, 243, 0.1)";
    ctx.fillRect(0, 557 * k, W, 1 * k);
    const logLeft = 550 * k;
    const logRight = W - 58 * k;
    const whoX = logLeft + (logRight - logLeft) * 0.5;
    ctx.fillStyle = STYLE.text;
    // No events, no log: an empty "EVENT LOG" heading reads as something missing.
    if (state.log.total > 0) this.spaced("EVENT LOG", logLeft, 580 * k, 12, 2);
    if (state.log.total > 0) {
      ctx.fillStyle = STYLE.muted;
      this.spaced(`${Math.max(0, state.log.current + 1)} / ${state.log.total}`, logRight, 580 * k, 12, 1.5, "right");
    }
    const rows = state.log.rows;
    const visible = 5;
    const first = Math.max(0, Math.min(rows.length - visible, state.log.current - 2));
    for (let index = first; index < Math.min(rows.length, first + visible); index += 1) {
      const row = rows[index]!;
      const y = 604 * k + (index - first) * 23 * k;
      const current = index === state.log.current;
      const future = index > state.log.current;
      if (current) {
        ctx.fillStyle = row.tone === "mistake" ? "rgba(242, 119, 95, 0.12)" : "rgba(46, 211, 160, 0.1)";
        ctx.fillRect(logLeft - 6 * k, y - 11 * k, logRight - logLeft + 12 * k, 22 * k);
        ctx.fillStyle = row.tone === "mistake" ? STYLE.red : STYLE.green;
        ctx.fillRect(logLeft - 6 * k, y - 11 * k, 2.5 * k, 22 * k);
      }
      ctx.font = this.font(14);
      ctx.fillStyle = current ? "#ffffff" : future ? "rgba(232, 238, 243, 0.32)" : "rgba(232, 238, 243, 0.72)";
      ctx.textAlign = "left";
      ctx.fillText(row.label, logLeft, y);
      ctx.fillText(row.who, whoX, y);
      ctx.textAlign = "right";
      ctx.fillText(formatClock(row.t), logRight, y);
      ctx.textAlign = "left";
    }
  }
}

export const formatClock = (seconds: number): string => {
  // Tenths, counted in whole tenths so 20.4 (stored as 20.39999...) reads 0:20.4.
  const tenths = Math.floor(Math.max(0, seconds) * 10 + 1e-6);
  const whole = Math.floor(tenths / 10);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}.${tenths % 10}`;
};
