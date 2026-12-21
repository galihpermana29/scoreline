import type { ClipEdit } from "../../shared/clip-edit";
import { beatAt, localAtScene, orbitSeconds, sceneFor, type CameraShot, type Scene3d } from "../../shared/clip-scene3d";
import { prepareMoment, sceneStateAt, shotArrival, shotCamera, type Prepared, type SceneState } from "../../shared/clip-scene3d-state";
import { worldToPitch, type CameraPose } from "../../shared/clip-camera3d";
import type { Vec2 } from "../../shared/clip-pitch";
import type { GrassLook } from "../../shared/clip-grass";
import type { ClipTracking } from "../../shared/clip-tracking";
import type { Moment } from "../../shared/clip-timeline";

/**
 * The 3D moments of one clip, ready to draw (ticket scl-99s.2): holds the
 * clip edit, the 3D scene and each moment's tracking slice, prepares each
 * moment once (shared/clip-scene3d-state.ts `prepareMoment`) and answers the
 * scene state for any timeline Moment inside a 3D moment. The editor
 * preview, the debug viewer and the render page all draw through this, so
 * they cannot disagree.
 */

export type ClipLook = { width: number; height: number; fps: number; insetLabel: string };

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

export class Moments3d {
  private edit: Pick<ClipEdit, "camera" | "pitch" | "pitches" | "items" | "time"> | null = null;
  private scene: Scene3d | null = null;
  private readonly slices = new Map<string, ClipTracking | null>();
  private trackingList: (ClipTracking | null)[] | null = null;
  private trackingListTime: ClipEdit["time"] | null = null;
  private readonly grass = new Map<string, GrassLook | null>();
  private readonly prepared = new Map<string, { key: string; items: ClipEdit["items"]; time: ClipEdit["time"]; prepared: Prepared }>();
  private look: ClipLook;

  constructor(look: ClipLook) {
    this.look = look;
  }

  setLook(look: ClipLook): void {
    this.look = look;
    this.prepared.clear();
  }

  setDocs(edit: Pick<ClipEdit, "camera" | "pitch" | "pitches" | "items" | "time">, scene: Scene3d | null): void {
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
   * The loaded tracking slices of the clip edit's current 3D moments (the
   * render holds the same ones): the 2D overlay builds pitch-plane shapes
   * through their measured cameras (shared/clip-scene.ts).
   */
  trackings(): (ClipTracking | null)[] {
    const time = this.edit?.time ?? [];
    if (this.trackingList === null || this.trackingListTime !== time) {
      this.trackingListTime = time;
      this.trackingList = time.flatMap((effect) => (effect.kind === "3d" ? [this.slices.get(sliceKey(effect.from, effect.to)) ?? null] : []));
    }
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

  /** Whether the moment's tracking is loaded and measured anything inside it (the editor's 3D / Footage default). */
  isTracked(from: number, to: number): boolean {
    const tracking = this.slices.get(sliceKey(from, to));
    if (tracking === null || tracking === undefined) return false;
    const fps = tracking.analysis.fps;
    return tracking.tracks.length > 0 && tracking.frames.some((frame) => frame.i / fps >= from - 1e-6 && frame.i / fps <= to + 1e-6);
  }

  /** Who and what a shot can frame inside a moment: its tracked people (their scene label, else the track id) and its drawings on the pitch. */
  shotTargets(from: number, to: number): { people: { track: number; label: string }[]; drawings: { id: string; kind: string; text: string | null }[] } {
    const prepared = this.preparedFor(from, to);
    if (prepared === null) return { people: [], drawings: [] };
    const people = prepared.people
      .map((person) => ({ track: person.id, label: person.label ?? `#${person.id}`, named: person.label !== null }))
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
