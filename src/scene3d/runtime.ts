import type { ClipEdit } from "../../shared/clip-edit";
import { beatAt, localAtScene, orbitSeconds, sceneFor, type CameraShot, type MomentBall, type Scene3d } from "../../shared/clip-scene3d";
import { identityAtTime, prepareMoment, sceneStateAt, shotArrival, shotCamera, type Prepared, type SceneState } from "../../shared/clip-scene3d-state";
import { pictureRay, pitchToWorld, projectPoint, windowPose, worldToPitch, type CameraPose, type PictureWindow } from "../../shared/clip-camera3d";
import { project, type Mat3, type Vec2 } from "../../shared/clip-pitch";
import { groundMappingAt } from "../../shared/clip-ground";
import { BALL_LEAD, clampToSurround, framePose, type Arc, type FlightRefusal, type KeyState } from "../../shared/clip-ball";
import type { GrassLook } from "../../shared/clip-grass";
import type { ClipTracking, TrackRole } from "../../shared/clip-tracking";
import type { Identity } from "../../shared/clip-scene3d";
import type { Moment, Timeline } from "../../shared/clip-timeline";

/**
 * The 3D moments of one clip, ready to draw (ticket scl-99s.2): holds the
 * clip edit, the 3D scene and each moment's tracking slice, prepares each
 * moment once (shared/clip-scene3d-state.ts `prepareMoment`) and answers the
 * scene state for any timeline Moment inside a 3D moment. The editor
 * preview, the debug viewer and the render page all draw through this, so
 * they cannot disagree.
 */

export type ClipLook = { width: number; height: number; fps: number; insetLabel: string };

/** A 3D moment's crop frame at its first and last instant (shared/clip-scene3d-state.ts MomentInput.frame). */
export type MomentFrame = { in: PictureWindow; out: PictureWindow };

/** The key a moment's tracking slice is stored under. */
export const sliceKey = (from: number, to: number): string => `${from.toFixed(3)}-${to.toFixed(3)}`;

/**
 * One camera POV of a 3D moment seen from above (the editor's view cone,
 * ticket scl-7rb.14): the camera it settles on, when it has arrived (the
 * moment's own output seconds; null when the shot is not taken), and the
 * players and ball on the pitch at the POV's time.
 */
export type PovPlan = {
  pose: CameraPose;
  arrival: number | null;
  people: { id: number; at: Vec2; colour: string; label: string | null }[];
  ball: Vec2 | null;
};

/**
 * The ball of a 3D moment as the editor's Ball mode draws it on the footage
 * frame at one instant (ticket scl-7rb.15), every point in that frame's
 * picture units: the tracked samples around it (detected or filled in), the
 * person's keys, and the ball the 3D draws (its path around the instant and
 * where it is now), seen through that frame's camera with its height.
 */
export type BallOverlay = {
  /** The instant (source seconds). */
  t: number;
  samples: { t: number; image: Vec2; detected: boolean }[];
  /** The keys near t: `state` says whether each lies on the grass, flies (in-air, solved on its flight) or is pending (in the air, its flight not known yet). */
  keys: {
    index: number;
    t: number;
    image: Vec2 | null;
    height: number;
    state: "ground" | "air" | "pending";
    /** An in-air key: how far the solved flight passes from the click (picture heights), and whether that is more than it should. */
    residual?: number;
    misfit?: boolean;
    /** A ground key a flight passes over: how high (metres). */
    midAir?: number;
    /** A touch key placed on a player: who (their scene label, else the track id) and how; `alone`: no player near the touch (or the named one not seen then). */
    toucher?: { label: string; how: "named" | "suggested"; off: number };
    alone?: true;
  }[];
  path: { t: number; image: Vec2; air: boolean }[];
  /** The solved flights around t: where each comes down (on this frame's picture) and how high it gets. */
  landings: { t: number; image: Vec2; peak: number }[];
  now: { image: Vec2; height: number; source: "key" | "with" | "tracked" } | null;
};

/** A tracked person on one frame of a moment, for picking who has the ball on the footage. */
export type BallPerson = { track: number; box: [number, number, number, number]; label: string };

export class Moments3d {
  private edit: Pick<ClipEdit, "camera" | "pitch" | "pitches" | "items" | "time"> | null = null;
  private scene: Scene3d | null = null;
  private readonly slices = new Map<string, ClipTracking | null>();
  /** The ranges the output timeline plays in 3D, as slice keys. */
  private shown: string[] = [];
  private trackingList: (ClipTracking | null)[] | null = null;
  private readonly grass = new Map<string, GrassLook | null>();
  /** A cropped format's frame per moment (MomentInput.frame); none: the clip's own frame. */
  private readonly frames = new Map<string, MomentFrame>();
  private readonly prepared = new Map<string, { key: string; items: ClipEdit["items"]; time: ClipEdit["time"]; prepared: Prepared }>();
  private look: ClipLook;

  constructor(look: ClipLook) {
    this.look = look;
  }

  setLook(look: ClipLook): void {
    this.look = look;
    this.prepared.clear();
  }

  /** `timeline`: the output timeline of the same documents, which says what plays in 3D at all. */
  setDocs(edit: Pick<ClipEdit, "camera" | "pitch" | "pitches" | "items" | "time">, scene: Scene3d | null, timeline: Timeline): void {
    const shown = timeline.pieces.flatMap((piece) => (piece.kind === "3d" ? [sliceKey(piece.from, piece.to)] : []));
    if (shown.join() !== this.shown.join()) {
      this.shown = shown;
      this.trackingList = null;
    }
    if (edit === this.edit && scene === this.scene) return;
    this.edit = edit;
    this.scene = scene;
  }

  /** The tracking slice of a moment (null: never tracked). */
  setTracking(from: number, to: number, tracking: ClipTracking | null): void {
    this.slices.set(sliceKey(from, to), tracking);
    this.trackingList = null;
    this.prepared.delete(sliceKey(from, to));
  }

  /** The grass measured from a moment's footage (server/clip-grass.ts); null: none could be measured. */
  setGrass(from: number, to: number, grass: GrassLook | null): void {
    const key = sliceKey(from, to);
    if (JSON.stringify(this.grass.get(key) ?? null) === JSON.stringify(grass)) return;
    this.grass.set(key, grass);
    this.prepared.delete(key);
  }

  /**
   * The edited video's crop frame at a moment's first and last instant, as
   * windows of the footage's picture (ticket scl-7rb.21); null: the clip's
   * own frame. The 3D is then drawn at the crop's ratio (`stateAt`'s pose is
   * that camera), so the view drawing it must be sized at that ratio.
   */
  setFrame(from: number, to: number, frame: MomentFrame | null): void {
    const key = sliceKey(from, to);
    if (JSON.stringify(this.frames.get(key) ?? null) === JSON.stringify(frame)) return;
    if (frame === null) this.frames.delete(key);
    else this.frames.set(key, frame);
    this.prepared.delete(key);
  }

  /**
   * The loaded tracking slices of the moments that play in 3D (the
   * render holds the same ones; a moment playing as footage lends it none): the 2D overlay builds pitch-plane shapes
   * through their measured cameras (shared/clip-scene.ts).
   */
  /** The tracking slice loaded for a moment's range (null: none yet). */
  sliceOf(from: number, to: number): ClipTracking | null {
    return this.slices.get(sliceKey(from, to)) ?? null;
  }

  trackings(): (ClipTracking | null)[] {
    this.trackingList ??= this.shown.map((key) => this.slices.get(key) ?? null);
    return this.trackingList;
  }

  hasTracking(from: number, to: number): boolean {
    return this.slices.has(sliceKey(from, to));
  }

  private preparedFor(from: number, to: number): Prepared | null {
    if (this.edit === null) return null;
    const key = sliceKey(from, to);
    const entry = sceneFor(this.scene, { from, to });
    // Re-prepared whenever anything it reads changed.
    const version = JSON.stringify([entry ?? null, this.edit.camera, this.edit.pitch ?? null, this.edit.pitches ?? null, this.slices.has(key)]);
    const cached = this.prepared.get(key);
    // The drawings are compared by reference: the editor replaces the arrays on every change, and stringifying them every frame would cost more than re-preparing.
    if (cached !== undefined && cached.key === version && cached.items === this.edit.items && cached.time === this.edit.time) return cached.prepared;
    const prepared = prepareMoment({
      range: { from, to },
      entry,
      tracking: this.slices.get(key) ?? null,
      edit: this.edit,
      aspect: this.look.width / this.look.height,
      fps: this.look.fps,
      insetLabel: this.look.insetLabel,
      grass: this.grass.get(key) ?? null,
      frame: this.frames.get(key) ?? null,
    });
    this.prepared.set(key, { key: version, items: this.edit.items, time: this.edit.time, prepared });
    return prepared;
  }

  /**
   * A still of one shot (the editor's Shot list thumbnails): the moment at
   * the shot's time seen through that shot's camera, the overlay hidden. An
   * orbit is shown half way round. Null before the clip edit is loaded.
   */
  shotStill(from: number, to: number, shot: CameraShot): SceneState | null {
    const prepared = this.preparedFor(from, to);
    if (prepared === null) return null;
    const local = localAtScene(prepared.beats, Math.min(to, Math.max(from, shot.t)));
    const state = sceneStateAt(prepared, beatAt(prepared.beats, local));
    const camera = shotCamera(prepared, shot, { previous: state.pose, local });
    const at = shot.shot === "orbit" ? local + orbitSeconds(shot.duration) / 2 : local;
    return { ...state, pose: camera.at(state.scene, at), effect: null, hud: 0, alpha: 1 };
  }

  /**
   * The aspect ratio a moment's 3D picture is drawn at: the clip's own, or
   * the cropped format's output frame when the edit has one.
   */
  previewAspect(from: number, to: number): number {
    const base = this.look.width / this.look.height;
    const frame = this.frames.get(sliceKey(from, to)) ?? null;
    return frame === null ? base : base * (frame.out.w / frame.out.h);
  }

  /**
   * A still through a POV's own camera when it has settled (the POV
   * panel's live camera monitor): the moment at the shot's arrival (or its
   * own time before any move) seen through that shot's camera, the overlay
   * hidden, and a cropped format's frame centred as its shots hold it. An
   * orbit is shown half way round. Null before the clip edit is loaded.
   */
  povStill(from: number, to: number, shot: CameraShot): SceneState | null {
    const prepared = this.preparedFor(from, to);
    if (prepared === null) return null;
    const arrival = shotArrival(prepared, shot);
    const local = arrival ?? localAtScene(prepared.beats, Math.min(to, Math.max(from, shot.t)));
    const state = sceneStateAt(prepared, beatAt(prepared.beats, local));
    const camera = shotCamera(prepared, shot, { previous: state.pose, local });
    const at = shot.shot === "orbit" ? local + orbitSeconds(shot.duration) / 2 : local;
    let pose = camera.at(state.scene, at);
    const frame = prepared.input.frame;
    if (frame !== undefined && frame !== null) {
      // During the play a cropped format centres its window; the shots are framed in the clip's own aspect before it.
      const edge = frame.out;
      pose = windowPose(pose, prepared.input.aspect, { x: (1 - edge.w) / 2, y: (1 - edge.h) / 2, w: edge.w, h: edge.h });
    }
    return { ...state, pose, effect: null, hud: 0, alpha: 1 };
  }

  /**
   * A POV of the moment's entry from above: the camera of `shot` (an orbit at
   * its start) at the instant it has arrived, and who stands where then.
   * Null before the clip edit is loaded.
   */
  povPlan(from: number, to: number, shot: CameraShot): PovPlan | null {
    const prepared = this.preparedFor(from, to);
    if (prepared === null) return null;
    const arrival = shotArrival(prepared, shot);
    const local = arrival ?? localAtScene(prepared.beats, Math.min(to, Math.max(from, shot.t)));
    const state = sceneStateAt(prepared, beatAt(prepared.beats, local));
    // A shot the moment takes: exactly the camera the preview and the render show once it has arrived.
    const pose = arrival !== null ? state.pose : shotCamera(prepared, shot, { previous: state.pose, local }).at(state.scene, local);
    return {
      pose,
      arrival,
      people: state.figures.map((figure) => ({ id: figure.id, at: worldToPitch(figure.body.at), colour: figure.colour, label: figure.label })),
      ball: state.ball === null ? null : worldToPitch(state.ball),
    };
  }

  /** The input a moment is prepared from (null before the clip edit is loaded), with `entry` replaced when given. */
  private inputFor(from: number, to: number, entry?: ReturnType<typeof sceneFor>) {
    if (this.edit === null) return null;
    const key = sliceKey(from, to);
    return {
      range: { from, to },
      entry: entry ?? sceneFor(this.scene, { from, to }),
      tracking: this.slices.get(key) ?? null,
      edit: this.edit,
      aspect: this.look.width / this.look.height,
      fps: this.look.fps,
      insetLabel: this.look.insetLabel,
      grass: this.grass.get(key) ?? null,
      frame: this.frames.get(key) ?? null,
    };
  }

  /**
   * A moment's ball with every clicked key's spot solved from its picture
   * point as the 3D will draw it (the stored `at`; a pending in-air key keeps
   * its own), plus how each key (by index) is placed and why an in-air key
   * could not be placed on its flight. Solved through the whole prepared
   * moment, so a flight that starts or ends at a player's feet is placed
   * exactly as the 3D draws it.
   */
  resolveBall(from: number, to: number, ball: MomentBall): { ball: MomentBall; states: KeyState[]; refusals: (FlightRefusal | null)[] } {
    const base = sceneFor(this.scene, { from, to }) ?? { from, to };
    const input = this.inputFor(from, to, { ...base, corrections: { ...(base.corrections ?? {}), ball: ball.ball, ballWith: ball.ballWith, ballAir: ball.ballAir } });
    if (input === null) return { ball, states: ball.ball.map(() => ({ kind: "ground" })), refusals: ball.ball.map(() => null) };
    const model = prepareMoment(input).ball;
    const keys = model.keys;
    return {
      ball: { ...ball, ball: keys.map((key) => ({ ...key, at: clampToSurround(key.at) })) },
      states: keys.map((_, index) => model.keyState(index)),
      refusals: keys.map((_, index) => model.refusal(index)),
    };
  }

  /** Where a picture point of the frame at source time t lands on the grass through that frame's camera (null: no camera, or the ray never reaches the grass in front of it). */
  ballGround(t: number, image: Vec2): Vec2 | null {
    const camera = this.frameCamera(t);
    if (camera === null) return null;
    const aspect = this.look.width / this.look.height;
    if (camera.pose !== null) {
      // The ray, not the homography: a homography also "projects" points above the horizon, onto the grass behind the camera.
      const { origin, direction } = pictureRay(camera.pose, aspect, image);
      if (!(direction[1] < -1e-9)) return null;
      const s = -origin[1] / direction[1];
      return s > 0 ? worldToPitch([origin[0] + direction[0] * s, 0, origin[2] + direction[2] * s]) : null;
    }
    const mapping = groundMappingAt(this.edit!, this.trackings(), t);
    return mapping === null ? null : project(mapping.toPitch, image);
  }

  /** A moment's air stretches with their peaks decided (the automatic ones computed). */
  ballArcs(from: number, to: number): Arc[] {
    return this.preparedFor(from, to)?.ball.arcs ?? [];
  }

  /** The footage frame's camera at source time t: its pitch -> picture mapping and the 3D pose fitted to it. */
  private frameCamera(t: number): { toImage: Mat3; pose: CameraPose | null } | null {
    if (this.edit === null) return null;
    const mapping = groundMappingAt(this.edit, this.trackings(), t);
    return mapping === null ? null : { toImage: mapping.toImage, pose: framePose(mapping.toImage, this.look.width / this.look.height) };
  }

  /** The ball of a moment on the footage frame at source time t (see BallOverlay), `window` seconds either side; null before anything is loaded. */
  ballOverlay(from: number, to: number, t: number, window = 1): BallOverlay | null {
    const prepared = this.preparedFor(from, to);
    const camera = this.frameCamera(t);
    if (prepared === null || camera === null) return null;
    const aspect = this.look.width / this.look.height;
    const seen = (at: Vec2, height: number): Vec2 | null =>
      height < 0.01 || camera.pose === null ? project(camera.toImage, at) : projectPoint(camera.pose, aspect, pitchToWorld(at, height));
    const tracking = this.slices.get(sliceKey(from, to)) ?? null;
    const fps = prepared.analysisFps;
    const samples = (tracking?.ball.samples ?? [])
      .filter((sample) => Math.abs(sample.f / fps - t) <= window)
      .map((sample) => ({ t: sample.f / fps, image: sample.image, detected: sample.source === "detected" }));
    const model = prepared.ball;
    const keys = model.keys.flatMap((key, index) => {
      if (Math.abs(key.t - t) > window) return [];
      const state = model.keyState(index);
      const height = state.kind === "air" ? state.height : model.height(key.t);
      const extra =
        state.kind === "air" && state.residual !== undefined
          ? { residual: state.residual, ...(state.misfit === true ? { misfit: true } : {}) }
          : state.kind === "ground" && state.midAir !== undefined
            ? { midAir: state.midAir }
            : {};
      const touch =
        state.kind !== "air" || state.touch !== true
          ? {}
          : state.toucher !== undefined
            ? { toucher: { label: this.personLabel(prepared, state.toucher.track, key.t), how: state.toucher.how, off: state.toucher.off } }
            : { alone: true as const };
      return [{ index, t: key.t, image: key.image ?? seen(key.at, height), height, state: state.kind, ...extra, ...touch }];

    });
    const landings = model.arcs.flatMap((arc) => {
      const flight = arc.flight;
      if (flight === undefined || flight.landing === null || flight.kick > t + window || flight.end < t - window) return [];
      const image = seen(flight.landing, 0);
      return image === null ? [] : [{ t: flight.end, image, peak: arc.peak }];
    });
    const path: BallOverlay["path"] = [];
    // The Ball mode reaches a little before the 3D bar (a long ball kicked just before it).
    const lo = Math.max(from - BALL_LEAD, t - window);
    const hi = Math.min(to, t + window);
    for (let s = Math.ceil(lo * fps) / fps; s <= hi + 1e-6; s += 1 / fps) {
      const at = model.at(s);
      if (at === null) continue;
      const height = model.height(s);
      const image = seen(at, height);
      if (image !== null) path.push({ t: s, image, air: height >= 0.05 });
    }
    const at = t >= from - BALL_LEAD - 1e-6 && t <= to + 1e-6 ? model.at(t) : null;
    const height = model.height(t);
    const image = at === null ? null : seen(at, height);
    const keysSpan = model.keys.length > 0 && t >= model.keys[0]!.t - 1e-6 && t <= model.keys[model.keys.length - 1]!.t + 1e-6;
    const source = model.withAt(t) !== undefined ? "with" : keysSpan ? "key" : "tracked";
    return { t, samples, keys, path, landings, now: image === null ? null : { image, height, source } };
  }

  /** The tracked people of a moment on the analysis frame nearest t: their picture boxes and how the scene names them. */
  ballPeople(from: number, to: number, t: number): BallPerson[] {
    const prepared = this.preparedFor(from, to);
    if (prepared === null) return [];
    const f = Math.round(t * prepared.analysisFps);
    return prepared.people.flatMap((person) => {
      const sample = person.bySample.get(f) ?? person.bySample.get(f - 1) ?? person.bySample.get(f + 1);
      if (sample === undefined) return [];
      const identity = identityAtTime(person.identities, t);
      return [{ track: person.id, box: sample.box, label: identity?.label ?? (identity?.number != null ? `No. ${identity.number}` : `#${person.id}`) }];
    });
  }

  /** A tracked person as the Ball mode names them at source time t: their active scene label, else number, else track id. */
  private personLabel(prepared: Prepared, track: number, t: number): string {
    const person = prepared.personOf.get(track);
    const identity = person === undefined ? undefined : identityAtTime(person.identities, t);
    return identity?.label ?? (identity?.number != null ? `No. ${identity.number}` : `#${track}`);
  }

  /** Whether the moment's tracking is loaded and measured anything inside it (the editor's 3D / Footage default). */
  isTracked(from: number, to: number): boolean {
    const tracking = this.slices.get(sliceKey(from, to));
    if (tracking === null || tracking === undefined) return false;
    const fps = tracking.analysis.fps;
    return tracking.tracks.length > 0 && tracking.frames.some((frame) => frame.i / fps >= from - 1e-6 && frame.i / fps <= to + 1e-6);
  }

  /** The tracked people of a moment with their identities and default roles, for the editor's Identity panel. */
  identityTracks(from: number, to: number): { track: number; label: string; defaultRole: TrackRole; identities: Identity[] }[] {
    const prepared = this.preparedFor(from, to);
    if (prepared === null) return [];
    return prepared.people
      .map((person) => {
        const labels = [...new Set(person.identities.map((identity) => identity.label).filter((label): label is string => label !== null && label !== undefined))];
        return { track: person.id, label: labels.length === 0 ? `#${person.id}` : labels.join(" / "), defaultRole: person.defaultRole, identities: person.identities };
      })
      .sort((a, b) => a.track - b.track);
  }

  /** Who and what a shot can frame inside a moment: its tracked people (their scene label, else the track id) and its drawings on the pitch. */
  shotTargets(from: number, to: number): { people: { track: number; label: string }[]; drawings: { id: string; kind: string; text: string | null }[] } {
    const prepared = this.preparedFor(from, to);
    if (prepared === null) return { people: [], drawings: [] };
    const people = prepared.people
      .map((person) => {
        const labels = [...new Set(person.identities.map((identity) => identity.label).filter((label): label is string => label !== null && label !== undefined))];
        return { track: person.id, label: labels.length === 0 ? `#${person.id}` : labels.join(" / "), named: labels.length > 0 };
      })
      .sort((a, b) => Number(b.named) - Number(a.named) || a.track - b.track)
      .map(({ track, label }) => ({ track, label }));
    return { people, drawings: prepared.shotDrawings.map((drawing) => ({ id: drawing.id, kind: drawing.kind, text: drawing.text })) };
  }

  /** The scene state at a timeline moment, or null outside 3D moments. */
  stateAt(moment: Moment): SceneState | null {
    const three = moment.three;
    if (three === undefined) return null;
    const prepared = this.preparedFor(three.from, three.to);
    return prepared === null ? null : sceneStateAt(prepared, three.at);
  }
}
