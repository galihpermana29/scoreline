import type { ClipEdit } from "../../shared/clip-edit";
import type { Scene3d } from "../../shared/clip-scene3d";
import { buildTimeline, momentAtOutput, type Timeline } from "../../shared/clip-timeline";
import type { GrassLook } from "../../shared/clip-grass";
import type { ClipTracking, TimeRange } from "../../shared/clip-tracking";
import { Moments3d, type ClipLook, type MomentFrame } from "./runtime";
import { ensurePlayerModel } from "./players";
import { ensureSceneFont, Scene3dView } from "./view";

/**
 * `/scene3d.html`: the page the edited-video render (server/clip-render.ts)
 * drives in headless Chromium, one output frame at a time. The server hands
 * it everything (clip edit, 3D scene, tracking slices) so the page fetches
 * nothing but its own code, font and player rig; `frame(t)` draws the 3D picture at
 * output second t and answers its raw RGBA bytes (base64) with the
 * cross-fade and overlay opacities. No clock is read anywhere: the same
 * call always answers the same bytes.
 */

type OpenArgs = {
  /** The footage: its size, rate and inset label. */
  look: ClipLook;
  /** The edited video's frame size (a cropped format's differs from the footage's); the footage's size when absent. */
  output?: { width: number; height: number };
  edit: ClipEdit;
  scene: Scene3d | null;
  /** The stretches with a measured pitch camera (the timeline plays a moment without one as footage). */
  cameras: TimeRange[];
  /** `frame`: a cropped format's crop frame at the moment's ends (ticket scl-7rb.21), drawn natively at the output's ratio. */
  slices: { from: number; to: number; tracking: ClipTracking | null; grass: GrassLook | null; frame?: MomentFrame | null }[];
};

type FrameAnswer = { pixels: string; alpha: number; hud: number; inset: boolean; source: number } | null;

let view: Scene3dView | null = null;
let moments: Moments3d | null = null;
let timeline: Timeline | null = null;

const toBase64 = (bytes: Uint8ClampedArray): string => {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  return btoa(binary);
};

const api = {
  async open(args: OpenArgs): Promise<{ ok: true; duration: number }> {
    // The font and the solid players' rig, before the first frame (a missing rig fails the render instead of drawing stick figures).
    await Promise.all([ensureSceneFont(), ensurePlayerModel()]);
    view?.dispose();
    const output = args.output ?? { width: args.look.width, height: args.look.height };
    view = new Scene3dView(output.width, output.height);
    document.body.replaceChildren(view.canvas);
    moments = new Moments3d(args.look);
    timeline = buildTimeline(args.edit, args.scene, args.cameras);
    moments.setDocs(args.edit, args.scene, timeline);
    for (const slice of args.slices) {
      moments.setTracking(slice.from, slice.to, slice.tracking);
      moments.setGrass(slice.from, slice.to, slice.grass);
      moments.setFrame(slice.from, slice.to, slice.frame ?? null);
    }
    return { ok: true, duration: timeline.duration };
  },
  frame(output: number): FrameAnswer {
    if (view === null || moments === null || timeline === null) throw new Error("open() first");
    const moment = momentAtOutput(timeline, output);
    const state = moments.stateAt(moment);
    if (state === null) return null;
    view.render(state, null);
    const ctx = view.canvas.getContext("2d")!;
    const data = ctx.getImageData(0, 0, view.canvas.width, view.canvas.height).data;
    return { pixels: toBase64(data), alpha: state.alpha, hud: state.hud, inset: state.inset.show, source: moment.source };
  },
};

declare global {
  interface Window {
    scoreline3d?: typeof api;
  }
}
window.scoreline3d = api;
