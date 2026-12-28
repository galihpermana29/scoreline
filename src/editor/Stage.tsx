import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { cameraAt, clampCamera, FULL_FRAME, pointsAt, round4, type CameraRect, type ClipEdit, type EditItem, type Point, type Style } from "../../shared/clip-edit";
import { pitchGuides, pitchMapping, project, type PitchCalibration, type PitchCamera, type Vec2 } from "../../shared/clip-pitch";
import { cameraProject, cameraRay, nudge, PIN_POINTS, solvePins, turnTowards, zoomAt, zoomKeeping, type Pin, type Vec3 } from "../../shared/clip-pitch-camera";
import { renderScene, type Lens } from "../../shared/clip-scene";
import type { Timeline } from "../../shared/clip-timeline";
import { poseFromOrbit } from "../../shared/clip-camera3d";
import { TOUCH_DISAGREE } from "../../shared/clip-ball";
import { Moments3d, type BallOverlay, type BallPerson } from "../scene3d/runtime";
import { ensureSceneFont, Scene3dView } from "../scene3d/view";
import type { EditorClock } from "./clock";
import { calibrationCamera, withCamera, type CalibrationUi } from "./calibrate";
import { dolly, pan, turn, type FreeCamera } from "./freeCamera";
import { calibrationOf, createItem, setPointsAt, updateItem, type Selection } from "./editState";
import { SAME_KEY } from "./ball";
import { MAX_VIEW_ZOOM, clampView, FIT_VIEW, zoomViewAt, type ViewZoom } from "./viewZoom";
import type { Tool } from "./tools";

/**
 * The editor's picture, one view (ticket scl-45d.4): exactly the edited
 * video's frame at the playhead - the clip's <video> under the camera crop,
 * the magnifier lenses and the overlay (the SVG of the shared scene
 * renderer, shared/clip-scene.ts, the same string the server render
 * rasterises) - plus, while paused, the selection handles and the drawing
 * gestures, worked THROUGH the camera crop: pointer positions map back
 * through the camera rect into frame units, so a drawing lands where it
 * was drawn.
 *
 * With a camera key selected, or the pitch calibration, the stage shows
 * the whole uncropped frame instead, so the zoom or the fit can be placed.
 * Calibrating (ticket scl-45d.5) draws the whole pitch - markings, spots
 * and a faint 5 m grid - as the calibration's camera sees it, and every
 * pointer gesture moves that camera: drag pans and tilts it (what was
 * under the pointer stays under it), scroll or pinch zooms about the
 * pointer, Alt + arrows and Alt + -/= nudge, and in pin mode a marking
 * point is dragged onto the footage while the other pins hold.
 *
 * Inside a 3D moment the 3D picture (src/scene3d/view.ts, the same drawing
 * the render uses) lies over all of that at the clip's own size, scaled to
 * the stage, faded in and out by its cross-fade, with the <video> as its
 * inset. Paused there with a drawing tool (or a camera key or the
 * calibration selected), the stage shows the footage frame of the 3D
 * clock's instant instead - the frame the inset shows - so the drawing is
 * made on the footage; placing it returns to the 3D (ClipEditor switches
 * back to Select).
 *
 * View zoom (ticket scl-7rb.21): scroll or pinch zooms the picture about
 * the pointer (up to 16x), Space-drag or the middle button pans, the zoom
 * bar's Fit (or 0) goes back. The picture layers zoom together inside one
 * transformed box; the editing overlays (handles, the ball, the pitch
 * guides) stay outside it at their own size and map through the zoom, and
 * every click maps back through it, so a click at 8x lands on the picture
 * pixel under it. The zoom is a view only: never saved, never rendered.
 * While calibrating or orbiting, scroll keeps its own meaning there; the
 * bar and + / - / 0 still zoom.
 *
 * A cropped format (shared/clip-format.ts) shows its crop frame at the
 * playhead with the rest of the picture dimmed; the overlay is laid out
 * inside it as the render lays it out in the cropped video, and a 3D
 * moment is drawn at the crop's ratio over it. With the frame selected
 * (the Frame lane), a drag on the stage moves the frame and keys it at the
 * playhead.
 *
 * The picture updates on every animation frame straight from the clock,
 * without React renders; React only re-renders for document, selection
 * and (throttled) playhead changes.
 */

type Size = { width: number; height: number };

type Drag =
  | { type: "move"; id: string; start: Point; base: Point[]; key: string }
  | { type: "point"; id: string; index: number; base: Point[]; key: string }
  | { type: "radius"; id: string; key: string }
  | { type: "camera-move"; index: number; start: Point; base: { x: number; y: number; w: number }; key: string }
  | { type: "camera-size"; index: number; base: { x: number; y: number; w: number }; key: string }
  | { type: "cal-pan"; camera: PitchCamera; direction: Vec3; key: string }
  | { type: "cal-pin"; camera: PitchCamera; pin: number; held: Pin[]; key: string }
  | { type: "cal-pinch"; camera: PitchCamera; direction: Vec3; distance: number; key: string }
  | { type: "orbit"; mode: "turn" | "pan"; last: [number, number] }
  | { type: "ball-key"; index: number; moved: boolean; last: Point }
  | { type: "view-pan"; last: [number, number]; moved: boolean }
  | { type: "note"; id: string; start: Point; base: Point; key: string }
  | { type: "crop"; start: Point; base: Point; key: string }
  | { type: "draw"; points: Point[] }
  | { type: "pen"; points: Point[] };

type Props = {
  doc: ClipEdit;
  timeline: Timeline;
  clock: EditorClock;
  playing: boolean;
  /** The playhead in source seconds (throttled while playing). */
  now: number;
  /** The playhead stands inside a 3D moment (throttled while playing). */
  inThree: boolean;
  duration: number;
  size: Size;
  src: string;
  tool: Tool;
  newStyle: Pick<Style, "color" | "dash">;
  selection: Selection;
  change: (doc: ClipEdit, options?: { selection?: Selection; coalesce?: string }) => void;
  select: (selection: Selection) => void;
  seal: () => void;
  /** A tag or text callout was just placed: the panel focuses its words. */
  onPlacedText: (id: string) => void;
  /** Any new drawing was just placed. */
  onPlaced: () => void;
  videoRef: (video: HTMLVideoElement | null) => void;
  /** The clip's 3D moments, drawn on the stage while the playhead is inside one. */
  moments3d: Moments3d;
  /** The clip's own pixel size: the 3D picture is drawn at it. */
  clipSize: Size;
  /** The calibration tool's pin mode and pins. */
  calibrationUi: CalibrationUi;
  setCalibrationUi: (ui: CalibrationUi) => void;
  /** The 3D preview's orbit mode: while on, the 3D is drawn through this hand-moved camera and the stage's gestures move it. */
  freeCamera: FreeCamera;
  /** Inside a 3D moment, the person picked the footage (the 3D / Footage switch): the footage shows instead of the 3D, playing or not. */
  footage: boolean;
  /** The Ball tool inside a 3D moment (ticket scl-7rb.15): the ball on this frame and what the stage's clicks do with it; null otherwise. */
  ball: BallStage | null;
  /** A cropped format's frame (ticket scl-7rb.21); null for the original frame. */
  crop: CropStage | null;
};

/** What the stage shows and does with a cropped format's frame. */
export type CropStage = {
  /** The crop frame at a source second (frame units), or null. */
  at: (t: number) => CameraRect | null;
  /** The 3D picture's pixel size at the crop's ratio. */
  output: Size;
  /** The frame is selected: a drag on the stage moves it. */
  editing: boolean;
  /** The frame dragged to a new centre (frame units) at the playhead; one drag is one undo step (`key`). */
  move: (centre: Point, key: string) => void;
};

/** What the stage shows and does in Ball mode. */
export type BallStage = {
  /** The ball on the frame at the playhead (null: the frame has no pitch camera). */
  overlay: BallOverlay | null;
  /** While picking a player: the tracked people on this frame. */
  people: BallPerson[];
  picking: boolean;
  /** The selected key's index in the moment's keys, or null. */
  selectedKey: number | null;
  /** A click on the ball (frame units): a key at the playhead. */
  click: (image: Point) => void;
  /** A key dragged to a new picture point (`persist` when the drag ends). */
  drag: (index: number, image: Point, persist: boolean) => void;
  /** The player clicked while picking. */
  pick: (track: number) => void;
  /** A key clicked without dragging: selected. */
  open: (index: number) => void;
};

const HANDLE_R = 6;
const round5 = (value: number): number => Math.round(value * 1e5) / 1e5;
const CLOSE_PX = 12;

let dragSerial = 0;

export const Stage = ({
  doc,
  timeline,
  clock,
  playing,
  now,
  inThree,
  duration,
  size,
  src,
  tool,
  newStyle,
  selection,
  change,
  select,
  seal,
  onPlacedText,
  onPlaced,
  videoRef,
  moments3d,
  clipSize,
  calibrationUi,
  setCalibrationUi,
  freeCamera,
  footage,
  ball,
  crop,
}: Props) => {
  const threeRef = useRef<HTMLDivElement>(null);
  const threeView = useRef<Scene3dView | null>(null);
  const zoomRef = useRef<HTMLDivElement>(null);
  const cropShadeRef = useRef<SVGPathElement>(null);
  const cropEdgeRef = useRef<SVGRectElement>(null);
  // The view zoom: k times, the stage's top-left showing the unzoomed stage point (x, y).
  const [zoom, setZoom] = useState<ViewZoom>(FIT_VIEW);
  const zoomLive = useRef(zoom);
  zoomLive.current = zoom;
  const [spaceHeld, setSpaceHeld] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const pictureRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<HTMLDivElement>(null);
  const lensesRef = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement | null>(null);
  const drag = useRef<Drag | null>(null);
  // The pointers down on the stage while calibrating (two make a pinch), in frame units.
  const pointers = useRef(new Map<number, Point>());
  // Multi-point drafts (connected line, zone): the clicked points and the pointer.
  const [multi, setMulti] = useState<{ points: Point[]; hover: Point | null } | null>(null);
  // Drag drafts are drawn through the shared renderer too, so they look final.
  const [draft, setDraft] = useState<Point[] | null>(null);

  // The whole uncropped frame: while placing the camera zoom or fitting the pitch calibration.
  const fullFrame = selection?.kind === "camera" || selection?.kind === "pitch";
  // Inside a 3D moment, paused, editing on the footage: the 3D steps aside for the footage frame of its instant.
  const footageIn3d = footage || (!playing && (tool.gesture !== "none" || fullFrame));
  const aspect = clipSize.width / clipSize.height;
  const live = useRef({ doc, timeline, selection, size, moments3d, clipSize, fullFrame, footageIn3d, playing, change, seal, aspect, crop });
  live.current = { doc, timeline, selection, size, moments3d, clipSize, fullFrame, footageIn3d, playing, change, seal, aspect, crop };

  // The picture, every frame.
  useEffect(() => {
    let frame = 0;
    let lastSvg = "";
    let lastTransform = "";
    const canvases = new Map<string, HTMLCanvasElement>();
    let three: Scene3dView | null = null;
    let threeShown = false;
    void ensureSceneFont();
    const loop = (time: number) => {
      clock.tick(time);
      const { doc: current, timeline: currentTimeline, selection: currentSelection, size: currentSize } = live.current;
      const moment = clock.moment();
      // A cropped format's frame at this instant, in stage pixels (none while the whole frame is shown).
      const cropFrame = live.current.fullFrame ? null : (live.current.crop?.at(moment.source) ?? null);
      const shown = live.current.fullFrame ? FULL_FRAME : cameraAt(current, moment.source);
      const window =
        cropFrame === null
          ? undefined
          : {
              x: ((cropFrame.x - shown.x) / shown.w) * currentSize.width,
              y: ((cropFrame.y - shown.y) / shown.h) * currentSize.height,
              w: (cropFrame.w / shown.w) * currentSize.width,
              h: (cropFrame.h / shown.h) * currentSize.height,
            };
      const scene = renderScene(current, currentTimeline, moment, currentSize, {
        fullFrame: live.current.fullFrame,
        hitAreas: true,
        ghost: !live.current.playing && currentSelection?.kind === "item" ? new Set([currentSelection.id]) : undefined,
        tracking: live.current.moments3d.trackings(),
        ...(window === undefined ? {} : { window }),
      });
      // The crop frame: the picture outside it dimmed, its edge drawn.
      const shade = cropShadeRef.current;
      const edge = cropEdgeRef.current;
      if (shade !== null && edge !== null) {
        if (window === undefined) {
          shade.setAttribute("d", "");
          edge.setAttribute("width", "0");
        } else {
          const { width: w, height: h } = currentSize;
          shade.setAttribute("d", `M0 0H${w}V${h}H0Z M${window.x} ${window.y}h${window.w}v${window.h}h${-window.w}Z`);
          edge.setAttribute("x", String(window.x));
          edge.setAttribute("y", String(window.y));
          edge.setAttribute("width", String(window.w));
          edge.setAttribute("height", String(window.h));
        }
      }
      if (scene.svg !== lastSvg && sceneRef.current !== null) {
        sceneRef.current.innerHTML = scene.svg;
        lastSvg = scene.svg;
      }
      const { camera } = scene;
      const transform = `scale(${1 / camera.w}) translate(${-camera.x * 100}%, ${-camera.y * 100}%)`;
      if (transform !== lastTransform && pictureRef.current !== null) {
        pictureRef.current.style.transform = transform;
        lastTransform = transform;
      }
      drawLenses(scene.lenses, canvases, lensesRef.current, video.current);
      // The 3D picture, inside a 3D moment (unless the person is editing on its footage).
      let state = live.current.footageIn3d ? null : live.current.moments3d.stateAt(moment);
      // Orbit mode: the same instant through the person's hand-moved camera (no shot-change blur).
      if (state !== null && moment.three !== undefined) {
        const free = freeCamera.frame(`${moment.three.from}|${moment.three.to}`, state.pose);
        if (free !== null) state = { ...state, pose: poseFromOrbit(free, free.fov), effect: null };
      }
      const holder = threeRef.current;
      if (state !== null && holder !== null) {
        // A cropped format draws the 3D at the crop's ratio, over the crop frame; else at the clip's size over the stage.
        const { width, height } = window === undefined ? live.current.clipSize : live.current.crop!.output;
        const place = window === undefined ? { left: "0px", top: "0px", width: "100%", height: "100%" } : { left: `${window.x}px`, top: `${window.y}px`, width: `${window.w}px`, height: `${window.h}px` };
        if (holder.style.left !== place.left || holder.style.top !== place.top || holder.style.width !== place.width || holder.style.height !== place.height) Object.assign(holder.style, place);
        if (three === null) {
          three = new Scene3dView(width, height);
          threeView.current = three;
          holder.replaceChildren(three.canvas);
        } else three.resize(width, height);
        three.render(state, video.current);
        three.canvas.style.opacity = String(state.alpha);
        if (!threeShown) {
          holder.style.display = "block";
          threeShown = true;
        }
      } else if (threeShown && holder !== null) {
        holder.style.display = "none";
        threeShown = false;
      }
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(frame);
      if (threeView.current === three) threeView.current = null;
      three?.dispose();
    };
  }, [clock, freeCamera]);

  // The 3D picture covers the stage: nothing on it is editable in 2D.
  const threeShown = inThree && !footageIn3d;
  const editing = !threeShown;
  // A note hover cursor belongs to the 3D picture only.
  useEffect(() => {
    if ((!threeShown || tool.gesture !== "none") && drag.current === null && stageRef.current !== null) stageRef.current.style.cursor = "";
  }, [threeShown, tool.gesture]);
  const selectedItem = selection?.kind === "item" ? (doc.items.find((item) => item.id === selection.id) ?? null) : null;
  // The calibration being lined up (only while it can be edited: paused, on the footage).
  const calibrating = editing && selection?.kind === "pitch" ? (calibrationOf(doc, selection.ref) ?? null) : null;

  /** The part of the frame on screen: the camera crop at the playhead, or the whole frame. */
  const view: CameraRect = fullFrame ? FULL_FRAME : cameraAt(doc, now);
  /** A pointer position as a fraction of the picture on the stage (through the view zoom: the zoomed box's own rectangle). */
  const toUnit = (event: { clientX: number; clientY: number }): Point => {
    const rect = zoomRef.current?.getBoundingClientRect();
    if (rect === undefined || rect.width === 0) return [0, 0];
    return [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height];
  };
  const toFrame = (event: { clientX: number; clientY: number }): Point => {
    const [u, v] = toUnit(event);
    // The crop of the frame on screen right now (the throttled `now` may lag a frame behind a pause).
    const shown = fullFrame ? FULL_FRAME : cameraAt(doc, clock.moment().source);
    // Five decimals: a pixel of a 1920-wide picture is 0.00052, and at 8x a click must land within one.
    return [round5(shown.x + u * shown.w), round5(shown.y + v * shown.h)];
  };
  /** A stage pixel (unzoomed) to the screen's stage pixel through the view zoom. */
  const zoomPx = ([x, y]: Point): Point => [(x - zoom.x) * zoom.k, (y - zoom.y) * zoom.k];
  const toPx = ([x, y]: Point): Point => zoomPx([((x - view.x) / view.w) * size.width, ((y - view.y) / view.h) * size.height]);
  /** The visible output window on the stage (the crop frame's rectangle, or the whole stage), in stage pixels. */
  const windowRect = (): { x: number; y: number; w: number; h: number } => {
    const source = clock.moment().source;
    const cropFrame = fullFrame ? null : (crop?.at(source) ?? null);
    if (cropFrame === null) return { x: 0, y: 0, w: size.width, h: size.height };
    const shown = cameraAt(doc, source);
    return {
      x: ((cropFrame.x - shown.x) / shown.w) * size.width,
      y: ((cropFrame.y - shown.y) / shown.h) * size.height,
      w: (cropFrame.w / shown.w) * size.width,
      h: (cropFrame.h / shown.h) * size.height,
    };
  };
  /** A pointer position as a fraction of the visible output window (where notes are placed). */
  const toWindowUnit = (event: { clientX: number; clientY: number }): Point => {
    const [u, v] = toUnit(event);
    const win = windowRect();
    return [(u * size.width - win.x) / win.w, (v * size.height - win.y) / win.h];
  };
  /** The 3D picture's note chip under a window point, with its current centre (window fraction). */
  const threeNoteAt = (point: Point): { id: string; base: Point } | null => {
    const boxes = threeView.current?.noteBoxes;
    if (boxes === undefined) return null;
    const pad = 0.006;
    for (let index = boxes.length - 1; index >= 0; index -= 1) {
      const note = boxes[index]!;
      if (point[0] >= note.x - pad && point[0] <= note.x + note.w + pad && point[1] >= note.y - pad && point[1] <= note.y + note.h + pad) {
        return { id: note.id, base: [note.x + note.w / 2, note.y + note.h / 2] };
      }
    }
    return null;
  };

  const finishMulti = (points: Point[], closed: boolean) => {
    setMulti(null);
    const kind = tool.kind;
    if (kind !== "chain" && kind !== "zone") return;
    if (points.length < (kind === "zone" || closed ? 3 : 2)) return;
    const item = createItem(doc, kind, points, clock.moment().source, duration, kind === "chain" && closed ? { closed: true } : {});
    commitNew(item);
  };

  const commitNew = (item: EditItem) => {
    const styled: EditItem = { ...item, style: { ...item.style, color: newStyle.color, dash: newStyle.dash } };
    if (styled.kind === "zone" || (styled.kind === "chain" && styled.closed === true)) styled.style.fill = newStyle.color;
    change({ ...doc, items: [...doc.items, styled] }, { selection: { kind: "item", id: styled.id } });
    if (styled.kind === "tag" || styled.kind === "text") onPlacedText(styled.id);
    onPlaced();
  };

  const orbiting = freeCamera.on && threeShown;
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Panning the zoomed view: the middle button, or Space held with the main one.
    if (event.button === 1 || (event.button === 0 && spaceHeld)) {
      event.preventDefault();
      drag.current = { type: "view-pan", last: [event.clientX, event.clientY], moved: false };
      stageRef.current?.setPointerCapture(event.pointerId);
      return;
    }
    if (crop !== null && crop.editing && editing && event.button === 0 && !fullFrame) {
      // The frame selected: a drag moves it, keyed at the playhead.
      clock.pause();
      const rect = crop.at(clock.moment().source);
      if (rect !== null) {
        drag.current = { type: "crop", start: toFrame(event), base: [rect.x + rect.w / 2, rect.y + rect.h / 2], key: `drag-${++dragSerial}` };
        stageRef.current?.setPointerCapture(event.pointerId);
      }
      return;
    }
    if (orbiting && event.button === 0) {
      // Orbit mode: drag turns round what the camera looks at, Shift-drag pans across the grass.
      drag.current = { type: "orbit", mode: event.shiftKey ? "pan" : "turn", last: [event.clientX, event.clientY] };
      stageRef.current?.setPointerCapture(event.pointerId);
      return;
    }
    if (threeShown && event.button === 0 && tool.gesture === "none") {
      // A person dragging an on-screen note chip on the 3D picture.
      const unit = toWindowUnit(event);
      const found = threeNoteAt(unit);
      if (found !== null && doc.items.some((item) => item.id === found.id)) {
        clock.pause();
        select({ kind: "item", id: found.id });
        drag.current = { type: "note", id: found.id, start: unit, base: found.base, key: `drag-${++dragSerial}` };
        stageRef.current?.setPointerCapture(event.pointerId);
        if (stageRef.current !== null) stageRef.current.style.cursor = "grabbing";
        return;
      }
    }
    if (!editing || event.button !== 0) return;
    clock.pause();
    // The paused frame's own time (the throttled prop may lag a frame behind a pause).
    const now = clock.moment().source;
    const target = event.target as Element;
    const point = toFrame(event);
    const key = `drag-${++dragSerial}`;
    const capture = () => stageRef.current?.setPointerCapture(event.pointerId);

    if (ball !== null) {
      // Ball mode: pick the player who has the ball, drag a key, or click the ball for a key on this frame.
      if (ball.picking) {
        const person = personAt(ball.people, point, aspect);
        if (person !== null) ball.pick(person.track);
        return;
      }
      const keyHit = target.closest("[data-ballkey]");
      if (keyHit !== null) {
        drag.current = { type: "ball-key", index: Number(keyHit.getAttribute("data-ballkey")), moved: false, last: point };
        capture();
        return;
      }
      ball.click(point);
      return;
    }

    const handle = target.closest("[data-handle]");
    if (handle !== null && selectedItem !== null) {
      const which = handle.getAttribute("data-handle");
      drag.current =
        which === "radius"
          ? { type: "radius", id: selectedItem.id, key }
          : { type: "point", id: selectedItem.id, index: Number(which), base: pointsAt(selectedItem, now), key };
      capture();
      return;
    }
    if (calibrating !== null) {
      // Calibrating: every gesture on the stage moves the calibration's camera.
      pointers.current.set(event.pointerId, point);
      capture();
      const camera = calibrationCamera(calibrating, aspect).camera;
      if (pointers.current.size >= 2) {
        const [a, b] = [...pointers.current.values()] as [Point, Point];
        const middle: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        drag.current = { type: "cal-pinch", camera, direction: cameraRay(camera, middle), distance: Math.max(1e-4, spread(a, b, aspect)), key };
        return;
      }
      const pinTarget = calibrationUi.pinMode ? target.closest("[data-pin]") : null;
      if (pinTarget !== null) {
        const pin = Number(pinTarget.getAttribute("data-pin"));
        const held = heldPins(camera, calibrationUi.pins.filter((index) => index !== pin));
        if (!calibrationUi.pins.includes(pin)) setCalibrationUi({ ...calibrationUi, pins: [...calibrationUi.pins, pin] });
        drag.current = { type: "cal-pin", camera, pin, held, key };
        return;
      }
      drag.current = { type: "cal-pan", camera, direction: cameraRay(camera, point), key };
      return;
    }
    const cameraHandle = target.closest("[data-camera]");
    if (cameraHandle !== null && selection?.kind === "camera") {
      const keyframe = doc.camera[selection.index];
      if (keyframe !== undefined) {
        const base = { x: keyframe.x, y: keyframe.y, w: keyframe.w };
        drag.current =
          cameraHandle.getAttribute("data-camera") === "size"
            ? { type: "camera-size", index: selection.index, base, key }
            : { type: "camera-move", index: selection.index, start: point, base, key };
        capture();
        return;
      }
    }

    if (tool.gesture === "none") {
      // A shown note chip drags on its own instead of moving the drawing it belongs to.
      const noteEl = target.closest("[data-note]");
      if (noteEl !== null) {
        const itemId = noteEl.closest("[data-item]")?.getAttribute("data-item") ?? null;
        const item = itemId === null ? null : doc.items.find((candidate) => candidate.id === itemId);
        const box = noteEl.querySelector("[data-note-box]");
        if (item !== undefined && item !== null && item.noteOnScreen === true && box !== null) {
          const bx = Number(box.getAttribute("x"));
          const by = Number(box.getAttribute("y"));
          const bw = Number(box.getAttribute("width"));
          const bh = Number(box.getAttribute("height"));
          const win = windowRect();
          const base: Point = [(bx + bw / 2 - win.x) / win.w, (by + bh / 2 - win.y) / win.h];
          const start = toWindowUnit(event);
          select({ kind: "item", id: item.id });
          drag.current = { type: "note", id: item.id, start, base, key };
          capture();
          return;
        }
      }
      const hit = target.closest("[data-item]")?.getAttribute("data-item") ?? null;
      const item = hit === null ? null : doc.items.find((candidate) => candidate.id === hit);
      if (item === undefined || item === null) {
        select(null);
        return;
      }
      select({ kind: "item", id: item.id });
      drag.current = { type: "move", id: item.id, start: point, base: pointsAt(item, now), key };
      capture();
      return;
    }
    if (tool.gesture === "click") {
      const kind = tool.kind;
      if (kind === null) return;
      const extra: Partial<EditItem> =
        kind === "spotlight" ? { radius: 0.035, beam: false, dim: 0 } : kind === "tag" ? { text: "Player" } : kind === "text" ? { text: "Text" } : {};
      commitNew(createItem(doc, kind, [point], now, duration, extra));
      return;
    }
    if (tool.gesture === "multi") {
      const points = multi?.points ?? [];
      const first = points[0];
      const last = points[points.length - 1];
      const near = (a: Point | undefined, px: number) => {
        if (a === undefined) return false;
        const [ax, ay] = toPx(a);
        const [bx, by] = toPx(point);
        return Math.hypot(ax - bx, ay - by) <= px;
      };
      if (points.length >= 2 && near(first, CLOSE_PX)) {
        finishMulti(points, true);
        return;
      }
      // A second click on the same spot (a double-click) finishes.
      if (points.length >= 2 && near(last, 4)) {
        finishMulti(points, false);
        return;
      }
      setMulti({ points: [...points, point], hover: point });
      return;
    }
    // drag and freehand tools
    drag.current = tool.gesture === "freehand" ? { type: "pen", points: [point] } : { type: "draw", points: [point, point] };
    setDraft(drag.current.points);
    capture();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.type === "view-pan") {
      const current = drag.current;
      const dx = event.clientX - current.last[0];
      const dy = event.clientY - current.last[1];
      current.last = [event.clientX, event.clientY];
      if (dx !== 0 || dy !== 0) current.moved = true;
      setZoom((value) => clampView({ ...value, x: value.x - dx / value.k, y: value.y - dy / value.k }, size));
      return;
    }
    if (drag.current?.type === "crop") {
      const current = drag.current;
      const point = toFrame(event);
      crop?.move([current.base[0] + point[0] - current.start[0], current.base[1] + point[1] - current.start[1]], current.key);
      return;
    }
    if (drag.current?.type === "orbit") {
      const current = drag.current;
      const view = freeCamera.view;
      const dx = event.clientX - current.last[0];
      const dy = event.clientY - current.last[1];
      current.last = [event.clientX, event.clientY];
      if (view === null || size.height === 0) return;
      // A drag across the whole stage's width turns the camera half way round; down the stage's height raises it 90 degrees.
      if (current.mode === "pan") freeCamera.set(pan(view, dx / size.height, dy / size.height));
      else freeCamera.set(turn(view, (-dx / size.width) * 180, (dy / size.height) * 90));
      return;
    }
    const current = drag.current;
    if (current?.type === "note") {
      const unit = toWindowUnit(event);
      const x = round4(Math.min(1, Math.max(0, current.base[0] + unit[0] - current.start[0])));
      const y = round4(Math.min(1, Math.max(0, current.base[1] + unit[1] - current.start[1])));
      change(updateItem(doc, current.id, (item) => ({ ...item, noteAt: [x, y] })), { coalesce: current.key });
      return;
    }
    if (stageRef.current !== null) {
      // A hand over a note chip on the 3D picture: show it can be dragged (the canvas itself takes no pointer events).
      const hoverNote = threeShown && current === null && tool.gesture === "none" && threeNoteAt(toWindowUnit(event)) !== null;
      const cursor = hoverNote ? "grab" : "";
      if (stageRef.current.style.cursor !== cursor) stageRef.current.style.cursor = cursor;
    }
    if (!editing) return;
    const now = clock.moment().source;
    const point = toFrame(event);
    if (multi !== null) setMulti({ ...multi, hover: point });
    if (pointers.current.has(event.pointerId)) pointers.current.set(event.pointerId, point);
    if (current === null) return;
    if (current.type === "ball-key") {
      if (!current.moved && Math.hypot(point[0] - current.last[0], (point[1] - current.last[1]) / aspect) < 0.002) return;
      current.moved = true;
      current.last = point;
      ball?.drag(current.index, point, false);
      return;
    }
    const lineUp = (camera: PitchCamera, key: string) => {
      if (selection?.kind !== "pitch") return;
      // A camera that sees too little of the pitch to store is refused: the pitch stays where it was.
      const next = withCamera(doc, selection.ref, camera, now);
      if (next !== null) change(next, { coalesce: key });
    };
    switch (current.type) {
      case "cal-pan":
        lineUp(turnTowards(current.camera, current.direction, point), current.key);
        return;
      case "cal-pin":
        lineUp(solvePins(current.camera, [{ pitch: PIN_POINTS[current.pin]!.pitch, image: point }, ...current.held]), current.key);
        return;
      case "cal-pinch": {
        if (pointers.current.size < 2) return;
        const [a, b] = [...pointers.current.values()] as [Point, Point];
        const middle: Point = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        lineUp(zoomKeeping(current.camera, spread(a, b, aspect) / current.distance, current.direction, middle), current.key);
        return;
      }
      case "draw":
        current.points = [current.points[0]!, point];
        setDraft([...current.points]);
        return;
      case "pen": {
        const last = current.points[current.points.length - 1]!;
        if (Math.hypot(point[0] - last[0], point[1] - last[1]) > 0.003) {
          current.points = [...current.points, point];
          setDraft(current.points);
        }
        return;
      }
      case "move": {
        const dx = point[0] - current.start[0];
        const dy = point[1] - current.start[1];
        change(
          updateItem(doc, current.id, (item) => setPointsAt(item, now, current.base.map(([x, y]) => [x + dx, y + dy]))),
          { coalesce: current.key },
        );
        return;
      }
      case "point":
        change(
          updateItem(doc, current.id, (item) =>
            setPointsAt(
              item,
              now,
              current.base.map((base, index) => (index === current.index ? point : base)),
            ),
          ),
          { coalesce: current.key },
        );
        return;
      case "radius": {
        const item = doc.items.find((candidate) => candidate.id === current.id);
        if (item === undefined) return;
        const points = pointsAt(item, now);
        const center = item.kind === "magnifier" ? points[1] : points[0];
        if (center === undefined) return;
        const radius = Math.min(0.5, Math.max(0.005, Math.abs(point[0] - center[0])));
        change(updateItem(doc, current.id, (candidate) => ({ ...candidate, radius: round4(radius) })), { coalesce: current.key });
        return;
      }
      case "camera-move":
      case "camera-size": {
        const next =
          current.type === "camera-move"
            ? clampCamera({ ...current.base, x: current.base.x + point[0] - current.start[0], y: current.base.y + point[1] - current.start[1] })
            : clampCamera({ ...current.base, w: Math.max(point[0] - current.base.x, point[1] - current.base.y) });
        change(
          {
            ...doc,
            camera: doc.camera.map((keyframe, index) =>
              index === current.index ? { ...keyframe, x: round4(next.x), y: round4(next.y), w: round4(next.w) } : keyframe,
            ),
          },
          { coalesce: current.key },
        );
        return;
      }
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    pointers.current.delete(event.pointerId);
    // A pinch that lost one finger carries on as a drag with the other, from where the pitch is now.
    if (current?.type === "cal-pinch" && pointers.current.size === 1 && calibrating !== null) {
      const [rest] = [...pointers.current.values()] as [Point];
      const camera = calibrationCamera(calibrating, aspect).camera;
      seal();
      drag.current = { type: "cal-pan", camera, direction: cameraRay(camera, rest), key: `drag-${++dragSerial}` };
      return;
    }
    if (pointers.current.size > 0 && current?.type.startsWith("cal-")) return;
    drag.current = null;
    if (current?.type === "note" && stageRef.current !== null) stageRef.current.style.cursor = "";
    if (current === null || current.type === "orbit") return;
    if (current.type === "view-pan") {
      if (current.moved) panned.current = true;
      return;
    }
    if (current.type === "crop") {
      seal();
      return;
    }
    if (current.type === "ball-key") {
      if (current.moved) ball?.drag(current.index, current.last, true);
      else ball?.open(current.index);
      return;
    }
    const now = clock.moment().source;
    if (current.type === "draw" || current.type === "pen") {
      setDraft(null);
      const kind = tool.kind;
      if (kind === null) return;
      if (current.type === "pen") {
        if (current.points.length >= 2) commitNew(createItem(doc, "pen", current.points, now, duration));
        return;
      }
      const [a, b] = current.points as [Point, Point];
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (kind === "magnifier") {
        const lens: Point = length < 0.03 ? [Math.min(0.9, a[0] + 0.16), Math.max(0.1, a[1] - 0.16)] : b;
        commitNew(createItem(doc, "magnifier", [a, lens], now, duration, { radius: 0.09, zoom: 2 }));
        return;
      }
      if (length < 0.01) return;
      if (tool.id === "curve") {
        // Start bent, so the bend handle is obvious.
        const mid: Point = [(a[0] + b[0]) / 2 - (b[1] - a[1]) * 0.2, (a[1] + b[1]) / 2 + (b[0] - a[0]) * 0.2];
        commitNew(createItem(doc, "arrow", [a, mid, b], now, duration));
        return;
      }
      commitNew(createItem(doc, kind, [a, b], now, duration));
      return;
    }
    seal();
  };

  // Enter finishes and Escape cancels a multi-point draft, ahead of the editor's own shortcuts.
  useEffect(() => {
    if (multi === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Enter") finishMulti(multi.points, false);
      else if (event.key === "Escape") setMulti(null);
      else return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  // Calibrating: scroll zooms about the pointer, Alt + arrows move the pitch (Shift: ten times as far), Alt + - / = zoom.
  // A burst of wheel steps or key presses is one undo step; each step builds on the last one's camera (React may not have re-rendered between them).
  const calibratingRef = calibrating === null || selection?.kind !== "pitch" ? null : selection.ref;
  // Pointers left over from another selection would turn the next press into a pinch.
  useEffect(() => pointers.current.clear(), [calibratingRef]);
  useEffect(() => {
    const element = stageRef.current;
    if (calibratingRef === null || element === null) return;
    let burst: { key: string; camera: PitchCamera } | null = null;
    let timer = 0;
    const step = (update: (camera: PitchCamera) => PitchCamera) => {
      const { doc: current, change: commit, seal: close, aspect: currentAspect } = live.current;
      const calibration = calibrationOf(current, calibratingRef);
      if (calibration === undefined) return;
      clock.pause();
      const start = burst?.camera ?? calibrationCamera(calibration, currentAspect).camera;
      const key = burst?.key ?? `burst-${++dragSerial}`;
      const camera = update(start);
      const next = withCamera(current, calibratingRef, camera, clock.moment().source);
      if (next !== null) {
        commit(next, { coalesce: key });
        burst = { key, camera };
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        burst = null;
        close();
      }, 450);
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      // Through the view zoom: the picture point under the pointer.
      const rect = zoomRef.current?.getBoundingClientRect();
      if (rect === undefined || rect.width === 0) return;
      const point: Vec2 = [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height];
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
      // A trackpad pinch arrives as a wheel with Ctrl held, in small steps.
      const factor = Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0015));
      step((camera) => zoomAt(camera, factor, point));
    };
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey) return;
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      // One pixel of a 1280-wide picture (ten with Shift).
      const px = (event.shiftKey ? 10 : 1) / 1280;
      const moves: Record<string, Vec2> = { ArrowLeft: [-px, 0], ArrowRight: [px, 0], ArrowUp: [0, -px * live.current.aspect], ArrowDown: [0, px * live.current.aspect] };
      const move = moves[event.code];
      const zoom = event.code === "Equal" || event.code === "NumpadAdd" ? 1 : event.code === "Minus" || event.code === "NumpadSubtract" ? -1 : 0;
      if (move === undefined && zoom === 0) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (move !== undefined) step((camera) => nudge(camera, move));
      else step((camera) => zoomAt(camera, (event.shiftKey ? 1.1 : 1.01) ** zoom, [0.5, 0.5]));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKey, true);
    return () => {
      element.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey, true);
      window.clearTimeout(timer);
      if (burst !== null) live.current.seal();
    };
  }, [calibratingRef, clock]);

  // Orbit mode: scroll or pinch zooms (moves the camera along its line of sight); Alt + arrows turn round what it looks at,
  // Alt + Shift + arrows pan, Alt + - / = zoom - the calibration's keys, so plain arrows still step the playhead.
  useEffect(() => {
    const element = stageRef.current;
    if (!orbiting || element === null) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const view = freeCamera.view;
      if (view === null) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
      // A trackpad pinch arrives as a wheel with Ctrl held, in small steps.
      freeCamera.set(dolly(view, Math.exp(delta * (event.ctrlKey ? 0.01 : 0.0015))));
    };
    const onKey = (event: KeyboardEvent) => {
      if (!event.altKey || event.metaKey || event.ctrlKey) return;
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      const view = freeCamera.view;
      const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      const arrow = arrows[event.code];
      const zoom = event.code === "Equal" || event.code === "NumpadAdd" ? -1 : event.code === "Minus" || event.code === "NumpadSubtract" ? 1 : 0;
      if (arrow === undefined && zoom === 0) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (view === null) return;
      // An arrow moves the picture the way a short drag that way would (5 degrees round, 3 up or down; a twentieth of the picture panned).
      if (arrow !== undefined) freeCamera.set(event.shiftKey ? pan(view, arrow[0] * 0.05, arrow[1] * 0.05) : turn(view, -arrow[0] * 5, arrow[1] * 3));
      else freeCamera.set(dolly(view, 1.1 ** zoom));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKey, true);
    return () => {
      element.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [orbiting, freeCamera]);

  // The view zoom: scroll or pinch about the pointer (unless calibrating or orbiting, whose scroll moves their camera).
  const zoomTo = (k: number, anchor: Point) => setZoom((value) => zoomViewAt(value, k, anchor, size));
  const wheelOwned = calibratingRef !== null || orbiting;
  useEffect(() => {
    const element = stageRef.current;
    if (wheelOwned || element === null) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      if (rect.width === 0) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1);
      const anchor: Point = [((event.clientX - rect.left) / rect.width) * live.current.size.width, ((event.clientY - rect.top) / rect.height) * live.current.size.height];
      // A trackpad pinch arrives as a wheel with Ctrl held, in small steps.
      setZoom((value) => zoomViewAt(value, value.k * Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0025)), anchor, live.current.size));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [wheelOwned]);
  // A smaller stage (a resized window) keeps the view inside it.
  useEffect(() => setZoom((value) => clampView(value, size)), [size.width, size.height]);
  // Keys: + / - zoom about the middle, 0 fits; Space held pans while zoomed (a tap still plays or pauses).
  const panned = useRef(false);
  useEffect(() => {
    const typing = (target: EventTarget | null) =>
      target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
    const onDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
      const middle: Point = [zoomLive.current.x + live.current.size.width / zoomLive.current.k / 2, zoomLive.current.y + live.current.size.height / zoomLive.current.k / 2];
      if (event.key === "=" || event.key === "+") setZoom((value) => zoomViewAt(value, value.k * 1.5, middle, live.current.size));
      else if (event.key === "-" || event.key === "_") setZoom((value) => zoomViewAt(value, value.k / 1.5, middle, live.current.size));
      else if (event.key === "0") setZoom(FIT_VIEW);
      else if (event.key === " " && zoomLive.current.k > 1) {
        if (!event.repeat) {
          panned.current = false;
          setSpaceHeld(true);
        }
      } else return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const onUp = (event: KeyboardEvent) => {
      if (event.key !== " ") return;
      setSpaceHeld((held) => {
        if (held && !panned.current) clock.toggle();
        return false;
      });
    };
    window.addEventListener("keydown", onDown, true);
    window.addEventListener("keyup", onUp, true);
    return () => {
      window.removeEventListener("keydown", onDown, true);
      window.removeEventListener("keyup", onUp, true);
    };
  }, [clock]);

  // A tool change abandons a half-drawn shape.
  useEffect(() => {
    setMulti(null);
    setDraft(null);
  }, [tool.id]);

  // Drafts, drawn by the same renderer as everything else.
  const draftSvg = (() => {
    if (!editing) return null;
    let points: Point[] | null = null;
    let kind = tool.kind;
    if (draft !== null) {
      points = draft;
      if (tool.id === "curve" && draft.length === 2) {
        const [a, b] = draft as [Point, Point];
        points = [a, [(a[0] + b[0]) / 2 - (b[1] - a[1]) * 0.2, (a[1] + b[1]) / 2 + (b[0] - a[0]) * 0.2], b];
      }
    } else if (multi !== null) {
      points = multi.hover === null ? multi.points : [...multi.points, multi.hover];
      if (kind === "zone" && points.length < 3) kind = "chain";
    }
    if (points === null || kind === null || points.length < 1) return null;
    const preview = createItem(doc, kind, points, 0, Math.max(duration, 1), kind === "magnifier" ? { radius: 0.09, zoom: 2 } : {});
    preview.from = 0;
    preview.to = Math.max(duration, 1);
    preview.style = { ...preview.style, color: newStyle.color, dash: newStyle.dash, fade: 0, opacity: 0.85 };
    if (kind === "zone") preview.style.fill = newStyle.color;
    const draftDoc: ClipEdit = { ...doc, items: [preview] };
    return renderScene(draftDoc, timeline, clock.moment(), size, { fullFrame, tracking: moments3d.trackings() }).svg;
  })();

  const selectedPoints = selectedItem !== null ? pointsAt(selectedItem, now).map(toPx) : [];
  const cameraKey = selection?.kind === "camera" ? doc.camera[selection.index] : undefined;
  const showHandles = editing && !playing;

  return (
    <div
      ref={stageRef}
      className={`ce-stage${spaceHeld ? " is-panning" : orbiting ? " is-orbiting" : calibrating !== null ? " is-calibrating" : crop !== null && crop.editing && editing && !fullFrame ? " is-cropping" : ball !== null ? (ball.picking ? " is-picking" : " is-ball") : tool.gesture !== "none" && editing ? " is-drawing" : ""}`}
      style={{ width: size.width, height: size.height }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerLeave={() => {
        if (drag.current === null && stageRef.current !== null) stageRef.current.style.cursor = "";
      }}
    >
      <div
        ref={zoomRef}
        className="ce-zoom"
        style={{ width: size.width, height: size.height, transform: zoom.k === 1 ? undefined : `scale(${zoom.k}) translate(${-zoom.x}px, ${-zoom.y}px)` }}
      >
        <div ref={pictureRef} className="ce-picture">
          <video
            ref={(element) => {
              video.current = element;
              videoRef(element);
            }}
            src={src}
            preload="auto"
            playsInline
          />
        </div>
        <div ref={lensesRef} className="ce-lenses" aria-hidden />
        <div ref={sceneRef} className={`ce-scene${editing && tool.gesture === "none" ? " is-hittable" : ""}`} aria-hidden />
        <div ref={threeRef} className="ce-three" aria-hidden />
        {draftSvg !== null ? <div className="ce-draft" aria-hidden dangerouslySetInnerHTML={{ __html: draftSvg }} /> : null}
        <svg className="ce-crop" width={size.width} height={size.height} viewBox={`0 0 ${size.width} ${size.height}`} aria-hidden>
          <path ref={cropShadeRef} className="ce-crop-shade" fillRule="evenodd" />
          <rect ref={cropEdgeRef} className={`ce-crop-edge${crop?.editing === true ? " is-editing" : ""}`} width={0} height={0} />
        </svg>
      </div>
      {ball !== null && editing ? <BallLayer ball={ball} size={size} toPx={toPx} /> : null}
      {showHandles ? (
        <svg className="ce-handles" width={size.width} height={size.height} viewBox={`0 0 ${size.width} ${size.height}`} aria-hidden>
          {cameraKey !== undefined
            ? (() => {
                // The whole frame is on the stage here: frame units are stage fractions, then through the view zoom.
                const [x0, y0] = zoomPx([cameraKey.x * size.width, cameraKey.y * size.height]);
                const [x1, y1] = zoomPx([(cameraKey.x + cameraKey.w) * size.width, (cameraKey.y + cameraKey.w) * size.height]);
                return (
                  <g>
                    <path className="ce-camera-shade" fillRule="evenodd" d={`M0 0H${size.width}V${size.height}H0Z M${x0} ${y0}H${x1}V${y1}H${x0}Z`} />
                    <rect data-camera="move" className="ce-camera-rect" x={x0} y={y0} width={x1 - x0} height={y1 - y0} />
                    <rect
                      data-camera="size"
                      className="ce-handle is-square"
                      // Inside the box: a whole-frame key's corner is the stage's own corner.
                      x={Math.min(x1, size.width) - 18}
                      y={Math.min(y1, size.height) - 18}
                      width={14}
                      height={14}
                    />
                  </g>
                );
              })()
            : null}
          {calibrating !== null ? <PitchGuides calibration={calibrating} toScreen={([x, y]) => zoomPx([x * size.width, y * size.height])} width={size.width} ui={calibrationUi} /> : null}
          {selectedItem !== null && selectedPoints.length > 0 ? (
            <g>
              <SelectionBox points={selectedPoints} />
              {/* A freehand stroke moves as a whole: dozens of point handles would bury it. */}
              {selectedItem.kind === "pen"
                ? null
                : selectedPoints.map(([x, y], index) => <circle key={index} data-handle={index} className="ce-handle" cx={x} cy={y} r={HANDLE_R} />)}
              {selectedItem.kind === "spotlight" || selectedItem.kind === "magnifier"
                ? (() => {
                    const center = selectedItem.kind === "magnifier" ? selectedPoints[1] : selectedPoints[0];
                    if (center === undefined) return null;
                    const r = ((selectedItem.radius ?? (selectedItem.kind === "magnifier" ? 0.09 : 0.035)) / view.w) * size.width * zoom.k;
                    return <rect data-handle="radius" className="ce-handle is-square" x={center[0] + r - 6} y={center[1] - 6} width={12} height={12} />;
                  })()
                : null}
            </g>
          ) : null}
        </svg>
      ) : null}
      <div className="ce-zoom-bar" role="toolbar" aria-label="View zoom" onPointerDown={(event) => event.stopPropagation()}>
        <button type="button" onClick={() => zoomTo(zoom.k / 1.5, [zoom.x + size.width / zoom.k / 2, zoom.y + size.height / zoom.k / 2])} disabled={zoom.k <= 1} title="Zoom out (-)" aria-label="Zoom out">
          −
        </button>
        <span className="ce-zoom-level" aria-live="polite">
          {zoom.k < 10 ? zoom.k.toFixed(1) : Math.round(zoom.k)}x
        </span>
        <button type="button" onClick={() => zoomTo(zoom.k * 1.5, [zoom.x + size.width / zoom.k / 2, zoom.y + size.height / zoom.k / 2])} disabled={zoom.k >= MAX_VIEW_ZOOM} title="Zoom in (+, or scroll on the picture)" aria-label="Zoom in">
          +
        </button>
        <button type="button" onClick={() => setZoom(FIT_VIEW)} disabled={zoom.k === 1} title="Fit the whole picture (0) · pan with Space-drag or the middle button" aria-label="Fit the whole picture">
          Fit
        </button>
      </div>
    </div>
  );
};

/** The person whose picture box holds the point (the smallest when boxes overlap), else the nearest within a little margin, or null. */
const personAt = (people: BallPerson[], [x, y]: Point, aspect: number): BallPerson | null => {
  const inside = people.filter(({ box }) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]);
  if (inside.length > 0) return inside.sort((a, b) => (a.box[2] - a.box[0]) * (a.box[3] - a.box[1]) - (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]))[0]!;
  let best: BallPerson | null = null;
  let gap = 0.03;
  for (const person of people) {
    const dx = Math.max(person.box[0] - x, 0, x - person.box[2]) * aspect;
    const dy = Math.max(person.box[1] - y, 0, y - person.box[3]);
    const d = Math.hypot(dx, dy);
    if (d < gap) {
      gap = d;
      best = person;
    }
  }
  return best;
};

/**
 * The ball on the footage in Ball mode: the 3D ball's path around the
 * playhead (a thin white line, dashed where it flies) and where it is now (a
 * white ring), the tracked samples (cyan dots where the detector found the
 * ball, hollow grey where the tracking filled it in), and the person's keys
 * (yellow; the ones on this frame are draggable). While picking a player,
 * every tracked person's box.
 */
const BallLayer = ({ ball, size, toPx }: { ball: BallStage; size: Size; toPx: (point: Point) => Point }) => {
  const overlay = ball.overlay;
  const path = (points: Point[]) => points.map((point, index) => `${index === 0 ? "M" : "L"}${toPx(point)[0].toFixed(1)} ${toPx(point)[1].toFixed(1)}`).join(" ");
  // The path in runs of ground and air, so the air is dashed.
  const runs: { air: boolean; points: Point[] }[] = [];
  for (const point of overlay?.path ?? []) {
    const last = runs[runs.length - 1];
    if (last === undefined || last.air !== point.air) runs.push({ air: point.air, points: last === undefined ? [point.image] : [last.points[last.points.length - 1]!, point.image] });
    else last.points.push(point.image);
  }
  return (
    <svg className="ce-ball" width={size.width} height={size.height} viewBox={`0 0 ${size.width} ${size.height}`}>
      {ball.picking ? <BallPeople people={ball.people} toPx={toPx} /> : null}
      {runs.map((run, index) => (
        <path key={index} className={`ce-ball-path${run.air ? " is-air" : ""}`} d={path(run.points)} />
      ))}
      {(overlay?.samples ?? []).map((sample) => {
        const [x, y] = toPx(sample.image);
        return <circle key={`s${sample.t}`} className={`ce-ball-sample${sample.detected ? " is-detected" : ""}`} cx={x} cy={y} r={sample.detected ? 2.6 : 2.2} />;
      })}
      {overlay?.now !== null && overlay?.now !== undefined
        ? (() => {
            const [x, y] = toPx(overlay.now.image);
            return (
              <g className={`ce-ball-now is-${overlay.now.source}`}>
                <circle cx={x} cy={y} r={11} />
                {overlay.now.height >= 0.05 ? (
                  <text x={x + 15} y={y + 4}>
                    {overlay.now.height.toFixed(1)} m
                  </text>
                ) : null}
              </g>
            );
          })()
        : null}
      {(overlay?.landings ?? []).map((landing) => {
        // Where a solved flight comes down: a cross on the grass with the flight's peak.
        const [x, y] = toPx(landing.image);
        return (
          <g key={`l${landing.t}`} className="ce-ball-landing">
            <path d={`M${x - 7} ${y - 7}L${x + 7} ${y + 7}M${x - 7} ${y + 7}L${x + 7} ${y - 7}`} />
            <text x={x + 11} y={y + 4}>
              lands · {landing.peak.toFixed(1)} m high
            </text>
          </g>
        );
      })}
      {(overlay?.keys ?? []).map((key) => {
        if (key.image === null) return null;
        const [x, y] = toPx(key.image);
        // Only a key of this very frame can be dragged: the others' points belong to their own frames' pictures.
        const here = overlay !== null && Math.abs(key.t - overlay.t) < SAME_KEY;
        const selected = ball.selectedKey === key.index;
        // In-air keys are rings with their height; a pending one (its flight not known yet) is a dashed ring with a "?".
        return (
          <g
            key={`k${key.index}`}
            data-ballkey={here ? key.index : undefined}
            className={`ce-ball-key is-${key.state}${selected ? " is-selected" : ""}${here ? " is-here" : ""}${key.misfit === true || key.midAir !== undefined || key.alone === true || (key.toucher !== undefined && key.toucher.off > TOUCH_DISAGREE) ? " is-flagged" : ""}`}
          >
            {here ? <circle className="ce-ball-key-hit" cx={x} cy={y} r={10} /> : null}
            <circle className="ce-ball-key-dot" cx={x} cy={y} r={selected ? 6 : 4.5} />
            {here && key.state === "air" ? (
              <text className="ce-ball-key-label" x={x + 10} y={y - 16}>
                {key.toucher !== undefined
                  ? `${key.toucher.label}${key.toucher.how === "suggested" ? "?" : ""} · ${key.height.toFixed(1)} m`
                  : key.alone === true
                    ? `touch: no player near · ${key.height.toFixed(1)} m`
                    : `${key.height.toFixed(1)} m${key.residual !== undefined ? ` · ${Math.round(key.residual * 1080)} px` : ""}`}
              </text>
            ) : here && key.midAir !== undefined ? (
              <text className="ce-ball-key-label" x={x + 10} y={y - 16}>
                flight {key.midAir.toFixed(1)} m above
              </text>
            ) : here && key.state === "pending" ? (
              <text className="ce-ball-key-label" x={x + 10} y={y - 16}>
                ? m
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
};

/** Picture-height distance between two frame points (x scaled by the aspect), for a pinch. */
const spread = (a: Point, b: Point, aspect: number): number => Math.hypot((a[0] - b[0]) * aspect, a[1] - b[1]);

/** Pins held during a pin drag: each pinned marking point where the camera shows it now. */
const heldPins = (camera: PitchCamera, pins: number[]): Pin[] =>
  pins.flatMap((index) => {
    const pitch = PIN_POINTS[index]?.pitch;
    if (pitch === undefined) return [];
    const image = cameraProject(camera, pitch);
    return image === null ? [] : [{ pitch, image }];
  });

/**
 * The calibration as the camera sees it: the pitch's markings, spots and a
 * faint 5 m grid, running past the frame's edges where the pitch carries
 * on; in pin mode the marking points that can be pinned (filled when
 * pinned).
 */
const PitchGuides = ({ calibration, toScreen, width, ui }: { calibration: PitchCalibration; toScreen: (point: Vec2) => Point; width: number; ui: CalibrationUi }) => {
  const mapping = pitchMapping(calibration);
  const guides = mapping === null ? null : pitchGuides(mapping);
  const path = (lines: Vec2[][]) =>
    lines
      .map((line) =>
        line
          .map((point, index) => {
            const [x, y] = toScreen(point);
            return `${index === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
          })
          .join(" "),
      )
      .join(" ");
  return (
    <g className="ce-pitch">
      {guides !== null ? (
        <>
          <path className="ce-pitch-grid" d={path(guides.grid)} />
          <path className="ce-pitch-lines" d={path(guides.markings)} />
          {guides.spots.map((spot, index) => {
            const [x, y] = toScreen(spot);
            return <circle key={index} className="ce-pitch-spot" cx={x} cy={y} r={2.5} />;
          })}
        </>
      ) : null}
      {ui.pinMode && mapping !== null
        ? PIN_POINTS.map((point, index) => {
            const at = project(mapping.toImage, point.pitch);
            if (at === null || at[0] < -0.01 || at[0] > 1.01 || at[1] < -0.01 || at[1] > 1.01) return null;
            const pinned = ui.pins.includes(index);
            const [x, y] = toScreen(at);
            return (
              <g key={index} data-pin={index} className={`ce-pin${pinned ? " is-pinned" : ""}`} aria-label={point.label}>
                <circle className="ce-pin-hit" cx={x} cy={y} r={12} />
                <circle className="ce-pin-dot" cx={x} cy={y} r={pinned ? 6 : 5} />
                {/* Named on hover (and while dragged, the pointer stays on it); kept inside the frame near its edges. */}
                <text x={x} y={y < 24 ? y + 22 : y - 12} textAnchor={x < 140 ? "start" : x > width - 140 ? "end" : "middle"}>
                  {point.label}
                </text>
              </g>
            );
          })
        : null}
    </g>
  );
};

const SelectionBox = ({ points }: { points: Point[] }) => {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const pad = 10;
  const left = Math.min(...xs) - pad;
  const top = Math.min(...ys) - pad;
  return <rect className="ce-selection" x={left} y={top} width={Math.max(...xs) + pad - left} height={Math.max(...ys) + pad - top} />;
};

/** Lens pixels: the frame region scaled into a circle, between the picture and the overlay. */
const drawLenses = (lenses: Lens[], canvases: Map<string, HTMLCanvasElement>, host: HTMLDivElement | null, video: HTMLVideoElement | null) => {
  if (host === null) return;
  const seen = new Set<string>();
  for (const lens of lenses) {
    seen.add(lens.id);
    let canvas = canvases.get(lens.id);
    if (canvas === undefined) {
      canvas = document.createElement("canvas");
      canvas.className = "ce-lens";
      host.appendChild(canvas);
      canvases.set(lens.id, canvas);
    }
    const diameter = Math.max(2, Math.round(lens.circle.r * 2));
    if (canvas.width !== diameter) {
      canvas.width = diameter;
      canvas.height = diameter;
    }
    canvas.style.left = `${lens.circle.cx - lens.circle.r}px`;
    canvas.style.top = `${lens.circle.cy - lens.circle.r}px`;
    canvas.style.width = `${diameter}px`;
    canvas.style.height = `${diameter}px`;
    canvas.style.opacity = String(lens.opacity);
    const context = canvas.getContext("2d");
    if (context !== null && video !== null && video.videoWidth > 0) {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      context.drawImage(video, lens.source.x * vw, lens.source.y * vh, lens.source.w * vw, lens.source.h * vh, 0, 0, diameter, diameter);
    }
  }
  for (const [id, canvas] of canvases) {
    if (!seen.has(id)) {
      canvas.remove();
      canvases.delete(id);
    }
  }
};


/** Rough width of a person label at the picking font (11 px Barlow-ish), to keep labels from overlapping. */
const LABEL_CHAR = 6.2;

/**
 * The players to pick from for a feet stretch: every box, and a label above it
 * where it does not collide with a label already placed (the nearest players,
 * lowest on the picture, are labelled first). A crowd near the ball keeps every
 * box clickable while its labels stay legible.
 */
const BallPeople = ({ people, toPx }: { people: BallStage["people"]; toPx: (point: Point) => Point }) => {
  const boxes = people.map((person) => {
    const [x1, y1] = toPx([person.box[0], person.box[1]]);
    const [x2, y2] = toPx([person.box[2], person.box[3]]);
    return { person, x1, y1, x2, y2 };
  });
  const placed: { l: number; r: number; t: number; b: number }[] = [];
  const labelled = new Set<number>();
  for (const box of [...boxes].sort((a, b) => b.y2 - a.y2)) {
    const half = (box.person.label.length * LABEL_CHAR) / 2 + 2;
    const cx = (box.x1 + box.x2) / 2;
    const area = { l: cx - half, r: cx + half, t: box.y1 - 16, b: box.y1 - 2 };
    if (placed.some((other) => area.l < other.r && other.l < area.r && area.t < other.b && other.t < area.b)) continue;
    placed.push(area);
    labelled.add(box.person.track);
  }
  return (
    <>
      {boxes.map(({ person, x1, y1, x2, y2 }) => (
        <g key={person.track} className="ce-ball-person">
          <title>{person.label}</title>
          <rect x={x1} y={y1} width={x2 - x1} height={y2 - y1} rx={3} />
          {labelled.has(person.track) ? (
            <text x={(x1 + x2) / 2} y={y1 - 4} textAnchor="middle">
              {person.label}
            </text>
          ) : null}
        </g>
      ))}
    </>
  );
};
