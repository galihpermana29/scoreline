import { orbitOfPose, type CameraPose } from "../../shared/clip-camera3d";
import { SHOT_VIEW_LIMITS, type ShotView } from "../../shared/clip-scene3d";
import { round3 } from "../../shared/clip-edit";

/**
 * The 3D preview's orbit mode (ticket scl-7rb.12): a camera the person
 * turns, zooms and pans by hand inside a 3D moment, held as orbit
 * parameters (the same shape a `custom` shot stores, ShotView). While it is
 * on, the stage draws the moment through this camera instead of the
 * scene's; "Use this angle" writes it into the moment's shot list.
 *
 * The stage reads it on every animation frame, so it lives outside React:
 * the editor re-renders only through `subscribe` (on and off, the moment it
 * belongs to), never per drag step.
 */
export class FreeCamera {
  /** Orbit mode is on. */
  on = false;
  /** The camera; null while on means "start from what the 3D shows now" (on entering and after Reset). */
  view: ShotView | null = null;
  /** The 3D moment the view was taken in ("from|to"): another moment starts again from its own camera. */
  moment: string | null = null;
  private readonly listeners = new Set<() => void>();
  private version = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Changes on every on/off and moment change (for useSyncExternalStore). */
  snapshot = (): number => this.version;

  private notify(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  /** Turns orbit mode on, starting from `view` (a shot's stored angle) or from what the 3D shows now. */
  start(view: ShotView | null = null): void {
    this.on = true;
    this.view = view === null ? null : clampView(view);
    this.moment = null;
    this.notify();
  }

  stop(): void {
    if (!this.on) return;
    this.on = false;
    this.view = null;
    this.moment = null;
    this.notify();
  }

  /** Back to the scene's own camera at the playhead (orbit mode stays on). */
  reset(): void {
    this.view = null;
    this.notify();
  }

  /** The stage's frame loop: the pose to draw (the scene's own pose taken as the start when the view is unset or belongs to another moment). */
  frame(momentKey: string, scenePose: CameraPose): ShotView | null {
    if (!this.on) return null;
    if (this.view === null || (this.moment !== null && this.moment !== momentKey)) {
      const orbit = orbitOfPose(scenePose);
      this.view = clampView(orbit ?? { target: [52.5, 34], distance: 40, height: 20, angle: 0, fov: scenePose.fov });
      if (this.moment !== momentKey) {
        this.moment = momentKey;
        this.notify();
      }
    }
    this.moment = momentKey;
    return this.view;
  }

  set(view: ShotView): void {
    this.view = clampView(view);
  }

  /** The view rounded the way a saved shot stores it. */
  captured(): ShotView | null {
    const view = this.view;
    if (!this.on || view === null) return null;
    return {
      target: [round3(view.target[0]), round3(view.target[1])],
      distance: round3(view.distance),
      height: round3(view.height),
      angle: round3(normalizeAngle(view.angle)),
      fov: round3(view.fov),
    };
  }
}

const clampTo = (value: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, value));
const normalizeAngle = (angle: number): number => ((((angle + 180) % 360) + 360) % 360) - 180;

/** Elevation of the line of sight (degrees above the ground): never flat on the grass, never quite straight down (the orbit would lose its angle). */
const ELEVATION: [number, number] = [1, 88];
/** Distance from the camera to what it looks at (metres). */
const RANGE: [number, number] = [2, 250];

const clampView = (view: ShotView): ShotView => {
  const limits = SHOT_VIEW_LIMITS;
  const range = clampTo(Math.hypot(view.distance, view.height), RANGE);
  const elevation = clampTo((Math.atan2(view.height, view.distance) * 180) / Math.PI, ELEVATION);
  const e = (elevation * Math.PI) / 180;
  return {
    target: [clampTo(view.target[0], limits.target.x), clampTo(view.target[1], limits.target.y)],
    distance: clampTo(range * Math.cos(e), limits.distance),
    height: clampTo(range * Math.sin(e), limits.height),
    angle: normalizeAngle(view.angle),
    fov: clampTo(view.fov, limits.fov),
  };
};

/** Turns the camera round what it looks at: `degrees` round the vertical (positive towards the right goal), `rise` degrees of elevation. */
export const turn = (view: ShotView, degrees: number, rise: number): ShotView => {
  const range = Math.hypot(view.distance, view.height);
  const elevation = clampTo((Math.atan2(view.height, view.distance) * 180) / Math.PI + rise, ELEVATION);
  const e = (elevation * Math.PI) / 180;
  return clampView({ ...view, angle: view.angle + degrees, distance: range * Math.cos(e), height: range * Math.sin(e) });
};

/** Moves the camera closer (factor < 1) or further (factor > 1) along its line of sight. */
export const dolly = (view: ShotView, factor: number): ShotView => {
  const range = clampTo(Math.hypot(view.distance, view.height) * factor, RANGE);
  const scale = range / Math.hypot(view.distance, view.height);
  return clampView({ ...view, distance: view.distance * scale, height: view.height * scale });
};

/**
 * Slides what the camera looks at across the grass by a share of the
 * picture: `right` and `down` in picture heights (a drag of the whole
 * picture's height moves the view by what it shows from top to bottom at
 * its target). The ground under the pointer follows the pointer.
 */
export const pan = (view: ShotView, right: number, down: number): ShotView => {
  const range = Math.hypot(view.distance, view.height);
  const shown = 2 * range * Math.tan(((view.fov / 2) * Math.PI) / 180);
  const a = (view.angle * Math.PI) / 180;
  // The camera's ground forward (towards its target) and its right, in pitch metres.
  const forward: [number, number] = [-Math.sin(a), -Math.cos(a)];
  const side: [number, number] = [Math.cos(a), -Math.sin(a)];
  // Down the picture is towards the camera on the grass, stretched by how flat the camera looks.
  const flat = Math.max(0.15, view.height / range);
  const along = (down * shown) / flat;
  const across = -right * shown;
  return clampView({ ...view, target: [view.target[0] + side[0] * across + forward[0] * along, view.target[1] + side[1] * across + forward[1] * along] });
};
