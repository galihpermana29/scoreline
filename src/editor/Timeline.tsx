import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { attachedAt, MAX_FREEZE_HOLD, MIN_TRIM_SECONDS, round3, type ClipEdit, type TimeEffect } from "../../shared/clip-edit";
import { holdStartAt, type Timeline as OutputTimeline } from "../../shared/clip-timeline";
import { sceneFor, type CameraShot, type MomentBall, type Scene3d } from "../../shared/clip-scene3d";
import { ballReachFrom, flightNeeds, inAirStretch, spanAround, type BallPart } from "./ball";
import { moveFreeze, shiftItemTime, type Selection } from "./editState";
import { freeTime } from "./povs";
import { SHOT_LABELS } from "./PovPanel";
import { Icon } from "../components/icons";
import { KIND_LABEL } from "./tools";
import { activeFormat } from "../../shared/clip-format";
import { cropEntries, withCropTime } from "./crop";

/**
 * The editor's timeline (ticket scl-45d.1). Its axis is SOURCE seconds -
 * the clip as recorded, the unit every time in the document is written in -
 * with one addition: each freeze is a block as wide as its hold, inserted at
 * its moment. Everything after a freeze slides right by its hold; the
 * time labels stay source times (none inside a block, where the picture
 * stands still). So a freeze and the drawings attached to it are visible
 * and clickable, while trim ends, slow stretches, 3D moments and keyframes
 * keep the source positions the document uses. (The edited video's own
 * time was the alternative: it has no place for the trimmed-off parts, and
 * 3D moments and slow stretches would stretch the bars of drawings.)
 *
 * Rows: the ruler with the trim (shaded outside, draggable ends) and the
 * playhead, camera keyframes, freezes and slow stretches, 3D moments,
 * notes (packed into sub-rows so close notes never overlap), and one lane
 * per drawing - its bar from `from` to `to`, its keyframes as diamonds.
 * Under the 3D row, the Camera POV lane (ticket scl-7rb.14) exists only
 * beneath each 3D bar: its markers are the moment's camera POVs (the 3D
 * scene entry's shots); drag one to move its time, click to select it.
 * Under it, the Ball lane (ticket scl-7rb.15), also only beneath 3D bars:
 * the person's ball keys as dots, the stretches the ball sits at a player's
 * feet and the stretches it flies as bars; click one to select it, click
 * between keys (or drag across the lane) to pick a stretch of the ball.
 *
 * Everything drags (one undo step per drag) and snaps to the playhead,
 * freeze edges, the trim and other bars' ends. Ctrl/Cmd + wheel or a
 * trackpad pinch zooms around the pointer; - / + / Fit sit by the clock.
 */

type Props = {
  doc: ClipEdit;
  duration: number;
  /** The playhead's source time. */
  now: number;
  /** The playhead's output time. */
  output: number;
  /** True while the playhead is parked outside the trim. */
  outside: boolean;
  playing: boolean;
  timeline: OutputTimeline;
  selection: Selection;
  change: (doc: ClipEdit, options?: { selection?: Selection; coalesce?: string }) => void;
  select: (selection: Selection) => void;
  seal: () => void;
  seek: (source: number) => void;
  /** Puts the playhead on an output time (inside a freeze's hold). */
  seekOutput: (output: number) => void;
  /** The clip's 3D scene: each 3D moment's camera POVs (null while loading). */
  scene: Scene3d | null;
  /** Selects a POV (by its 3D moment's index in `time` and its place in the moment's POVs) and shows its camera. */
  onPovOpen: (moment: number, index: number) => void;
  /** A POV was dragged: the moment's new POV list and where the dragged one is in it; `persist` on the drag's end. */
  onPovMove: (moment: number, shots: CameraShot[], index: number, persist: boolean) => void;
  /** Adds a POV at the playhead. */
  onPovAdd: () => void;
  /** A 3D moment's ball corrections (by its index in `time`). */
  ballOf: (moment: number) => MomentBall;
  /** Selects a key or stretch of a moment's ball and puts the playhead on it. */
  onBallOpen: (moment: number, part: BallPart, index: number) => void;
  /** A stretch of a moment's ball picked on the lane. */
  onBallSpan: (moment: number, from: number, to: number) => void;
  /** Adds a crop key (Manual) or follow pin (Follow ball) at the playhead, where the frame is now. */
  onCropAdd: () => void;
};

type Drag =
  | { type: "scrub" }
  | { type: "trim"; edge: "start" | "end"; key: string }
  | { type: "bar"; id: string; edge: "from" | "to" | "body"; startA: number; base: ClipEdit; key: string; moved: boolean }
  | { type: "key"; id: string; index: number; key: string; moved: boolean; t: number }
  | { type: "camera"; index: number; key: string; moved: boolean; t: number }
  | { type: "crop"; index: number; key: string; moved: boolean; t: number }
  | { type: "freeze"; index: number; edge: "to" | "body"; grab: number; blockStart: number; base: ClipEdit; key: string; moved: boolean; startA: number }
  | { type: "effect"; index: number; edge: "from" | "to" | "body"; startT: number; base: TimeEffect; key: string; moved: boolean; t: number }
  | { type: "note"; index: number; key: string; moved: boolean; t: number }
  | { type: "pov"; moment: number; index: number; base: CameraShot[]; moved: boolean; t: number; last: { shots: CameraShot[]; index: number } | null }
  | { type: "ball"; moment: number; part: BallPart; index: number }
  | { type: "ballspan"; moment: number; start: number; t: number; moved: boolean };

const LABEL_W = 150;
const SNAP_PX = 6;
/** The closest zoom: this many pixels per second. */
const MAX_PX_PER_SECOND = 900;
const NOTE_ROW = 22;
const FOLLOW_PAUSE_MS = 1500;
const SAME = 0.0005;
/** The playhead counts as at a freeze's moment within this many source seconds (the clip edit's visibility slack). */
const HOLD_SLACK = 0.0015;
let serial = 0;

const formatTime = (seconds: number): string => {
  // Whole tenths first, with a hair of slack: 30.4 must read 0:30.4, not 0:30.3 from (30.4 - 30) * 10 = 3.9999.
  const tenths = Math.floor(seconds * 10 + 1e-6);
  const whole = Math.floor(tenths / 10);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}.${tenths % 10}`;
};

// ---------- the axis: source seconds with each freeze's hold inserted ----------

type Block = { index: number; at: number; hold: number; start: number; end: number };

type Axis = {
  /** Axis seconds across the whole clip and every hold. */
  total: number;
  blocks: Block[];
  /** Where a source time starts (before the holds at that moment). */
  first: (t: number) => number;
  /** Where a source time ends (after the holds at that moment). */
  last: (t: number) => number;
  /** The source time at an axis position (a freeze's moment anywhere inside its block). */
  source: (a: number) => number;
};

const buildAxis = (time: readonly TimeEffect[], duration: number, skip: number | null = null): Axis => {
  const freezes = time
    .flatMap((effect, index) => (effect.kind === "freeze" && index !== skip && effect.at >= -SAME && effect.at <= duration + SAME ? [{ index, at: effect.at, hold: effect.hold }] : []))
    .sort((a, b) => a.at - b.at || a.index - b.index);
  const blocks: Block[] = [];
  let held = 0;
  for (const freeze of freezes) {
    const start = freeze.at + held;
    blocks.push({ ...freeze, start, end: start + freeze.hold });
    held += freeze.hold;
  }
  const holdsBefore = (t: number, inclusive: boolean) =>
    blocks.reduce((sum, block) => (inclusive ? block.at <= t + SAME : block.at < t - SAME) ? sum + block.hold : sum, 0);
  return {
    total: Math.max(duration, 0.1) + held,
    blocks,
    first: (t) => t + holdsBefore(t, false),
    last: (t) => t + holdsBefore(t, true),
    source: (a) => {
      for (const block of blocks) {
        if (a < block.start) return Math.max(0, Math.min(duration, a - (block.start - block.at)));
        if (a <= block.end) return block.at;
      }
      return Math.max(0, Math.min(duration, a - held));
    },
  };
};

/** A tick step that leaves at least ~64px between labels. */
const tickStep = (pxPerSecond: number): number => [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60].find((step) => step * pxPerSecond >= 64) ?? 120;

const noteLabel = (note: ClipEdit["notes"][number]): string => note.tags[0] ?? (note.text.trim() === "" ? "Note" : note.text.trim().slice(0, 18));

export const Timeline = ({
  doc,
  duration,
  now,
  output,
  outside,
  playing,
  timeline,
  selection,
  change,
  select,
  seal,
  seek,
  seekOutput,
  scene,
  onPovOpen,
  onPovMove,
  onPovAdd,
  ballOf,
  onBallOpen,
  onBallSpan,
  onCropAdd,
}: Props) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [viewWidth, setViewWidth] = useState(600);
  const [zoom, setZoom] = useState(1);
  const [scrollLeft, setScrollLeft] = useState(0);
  const drag = useRef<Drag | null>(null);
  /** The scroll position set by the timeline itself; any other scroll is the person's. */
  const expectedScroll = useRef(0);
  const lastManualScroll = useRef(0);
  /** A scroll position to apply once the zoomed width is laid out. */
  const pendingScroll = useRef<number | null>(null);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    // Measured synchronously too: some embedded browsers never deliver observer callbacks.
    const measure = () => setViewWidth(Math.max(100, element.clientWidth - LABEL_W));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  const axis = useMemo(() => buildAxis(doc.time, duration), [doc.time, duration]);
  const fitPx = viewWidth / axis.total;
  const maxZoom = Math.max(1, MAX_PX_PER_SECOND / fitPx);
  const level = Math.min(zoom, maxZoom);
  const ppa = fitPx * level;
  const contentWidth = Math.max(viewWidth, axis.total * ppa);
  const x = (a: number) => a * ppa;
  const xf = (t: number) => x(axis.first(t));
  const xl = (t: number) => x(axis.last(t));

  // ---------- the playhead on the axis ----------
  // At a freeze's moment: as far into its block(s) as the output has held there - at the start before
  // the hold, walking through it during the hold, at the end after it (e.g. while a 3D moment fades in).
  const playheadA = useMemo(() => {
    const blocks = axis.blocks.filter((block) => Math.abs(block.at - now) <= HOLD_SLACK);
    const first = blocks[0];
    if (first === undefined) return axis.first(now);
    const total = blocks.reduce((sum, block) => sum + block.hold, 0);
    const start = outside ? null : holdStartAt(timeline, first.at);
    return first.start + (start === null ? 0 : Math.max(0, Math.min(total, output - start)));
  }, [axis, now, output, outside, timeline]);

  /** Puts the playhead at an axis position: inside a freeze block, that far into its hold; elsewhere on the source time. */
  const seekAxis = (a: number) => {
    const block = axis.blocks.find((candidate) => a >= candidate.start && a <= candidate.end);
    if (block !== undefined) {
      const first = axis.blocks.find((candidate) => Math.abs(candidate.at - block.at) <= SAME)!;
      const total = axis.blocks.reduce((sum, candidate) => (Math.abs(candidate.at - block.at) <= SAME ? sum + candidate.hold : sum), 0);
      const start = holdStartAt(timeline, block.at);
      if (start !== null) {
        seekOutput(start + Math.max(0, Math.min(total, a - first.start)));
        return;
      }
    }
    seek(round3(axis.source(a)));
  };

  // ---------- zoom ----------
  const setScroll = (value: number) => {
    const element = scrollRef.current;
    if (element === null) return;
    element.scrollLeft = value;
    expectedScroll.current = element.scrollLeft;
  };
  /** Zooms to `next`, keeping the time under `anchorPx` (pixels into the visible track) where it is. */
  const zoomTo = useCallback(
    (next: number, anchorPx: number) => {
      const element = scrollRef.current;
      if (element === null) return;
      const clamped = Math.max(1, Math.min(maxZoom, next));
      const a = (element.scrollLeft + anchorPx) / ppa;
      pendingScroll.current = Math.max(0, a * fitPx * clamped - anchorPx);
      setZoom(clamped);
    },
    [maxZoom, ppa, fitPx],
  );
  useLayoutEffect(() => {
    if (pendingScroll.current === null) return;
    setScroll(pendingScroll.current);
    pendingScroll.current = null;
    setScrollLeft(scrollRef.current?.scrollLeft ?? 0);
  });
  /** The buttons zoom around the playhead when it is in view, else around the middle. */
  const buttonAnchor = () => {
    const px = x(playheadA) - scrollLeft;
    return px >= 0 && px <= viewWidth ? px : viewWidth / 2;
  };

  // Ctrl/Cmd + wheel and trackpad pinch (Chromium sends it as ctrl + wheel; Safari as gesture events).
  const zoomRef = useRef({ zoom, zoomTo });
  zoomRef.current = { zoom: level, zoomTo };
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    const anchorOf = (clientX: number) => clientX - element.getBoundingClientRect().left - LABEL_W;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const delta = Math.max(-60, Math.min(60, event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY));
      zoomRef.current.zoomTo(zoomRef.current.zoom * Math.exp(-delta * 0.01), Math.max(0, anchorOf(event.clientX)));
    };
    let gestureStart = 1;
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      gestureStart = zoomRef.current.zoom;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const gesture = event as Event & { scale: number; clientX: number };
      zoomRef.current.zoomTo(gestureStart * gesture.scale, Math.max(0, anchorOf(gesture.clientX)));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    element.addEventListener("gesturestart", onGestureStart);
    element.addEventListener("gesturechange", onGestureChange);
    return () => {
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("gesturestart", onGestureStart);
      element.removeEventListener("gesturechange", onGestureChange);
    };
  }, []);

  const onScroll = () => {
    const element = scrollRef.current;
    if (element === null) return;
    if (Math.abs(element.scrollLeft - expectedScroll.current) > 1) lastManualScroll.current = performance.now();
    expectedScroll.current = element.scrollLeft;
    setScrollLeft(element.scrollLeft);
  };

  // During playback the view pages along with the playhead, unless the person just scrolled it themselves.
  useEffect(() => {
    if (!playing || performance.now() - lastManualScroll.current < FOLLOW_PAUSE_MS) return;
    const px = x(playheadA);
    if (px < scrollLeft || px > scrollLeft + viewWidth - 24) {
      setScroll(Math.max(0, px - viewWidth * 0.1));
      setScrollLeft(scrollRef.current?.scrollLeft ?? 0);
    }
  }, [playing, playheadA, ppa, viewWidth]);

  // ---------- pointer to time, with snapping ----------
  const axisAt = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (rect === undefined) return 0;
    return Math.max(0, Math.min(axis.total, (clientX - rect.left) / ppa));
  };
  /** Snaps an axis position to the playhead, freeze edges, trim ends and other bars' ends within a few pixels. */
  const snap = (a: number, exclude: string | null = null): number => {
    const targets = [playheadA, axis.first(doc.trim.start), axis.last(doc.trim.end)];
    for (const block of axis.blocks) targets.push(block.start, block.end);
    for (const item of doc.items) if (item.id !== exclude) targets.push(axis.first(item.from), axis.last(item.to));
    let best = a;
    let distance = SNAP_PX / ppa;
    for (const target of targets) {
      if (Math.abs(target - a) < distance) {
        best = target;
        distance = Math.abs(target - a);
      }
    }
    return best;
  };
  const timeAt = (clientX: number, exclude: string | null = null): number => round3(axis.source(snap(axisAt(clientX), exclude)));

  const onDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    const a = axisAt(event.clientX);
    const t = timeAt(event.clientX);
    const key = `tl-${++serial}`;
    const data = (name: string) => target.closest<HTMLElement>(`[data-${name}]`)?.dataset[name] ?? null;
    const trim = data("trim");
    const bar = data("bar");
    const keyframe = data("kf");
    const camera = data("cam");
    const crop = data("crop");
    const effect = data("effect");
    const note = data("note");
    const pov = data("pov");
    const ballPart = data("ballpart");
    const ballZone = data("ballzone");
    const edge = (data("edge") ?? "body") as "from" | "to" | "body";
    if (trim === "start" || trim === "end") drag.current = { type: "trim", edge: trim, key };
    else if (keyframe !== null) {
      const [id = "", index = "0"] = keyframe.split("|");
      drag.current = { type: "key", id, index: Number(index), key, moved: false, t };
      select({ kind: "item", id });
    } else if (bar !== null) {
      const item = doc.items.find((candidate) => candidate.id === bar);
      const moment = item === undefined ? null : attachedAt(doc, item);
      select({ kind: "item", id: bar });
      if (moment !== null) {
        // An attached drawing's time is its freeze's: a click shows it, the freeze block moves it.
        seek(moment);
        return;
      }
      drag.current = { type: "bar", id: bar, edge, startA: a, base: doc, key, moved: false };
    } else if (camera !== null) {
      drag.current = { type: "camera", index: Number(camera), key, moved: false, t };
      select({ kind: "camera", index: Number(camera) });
    } else if (crop !== null) {
      drag.current = { type: "crop", index: Number(crop), key, moved: false, t };
      select({ kind: "crop", index: Number(crop) });
    } else if (effect !== null) {
      const index = Number(effect);
      const base = doc.time[index];
      if (base === undefined) return;
      if (base.kind === "freeze") {
        const block = axis.blocks.find((candidate) => candidate.index === index);
        if (block === undefined) return;
        drag.current = { type: "freeze", index, edge: edge === "to" ? "to" : "body", grab: a - block.start, blockStart: block.start, base: doc, key, moved: false, startA: a };
      } else drag.current = { type: "effect", index, edge, startT: t, base, key, moved: false, t };
      select({ kind: "time", index });
    } else if (pov !== null) {
      const [moment = "0", index = "0"] = pov.split("|");
      const effect = doc.time[Number(moment)];
      if (effect?.kind !== "3d") return;
      const base = [...(sceneFor(scene, effect)?.shots ?? [])].sort((x, y) => x.t - y.t);
      if (base[Number(index)] === undefined) return;
      drag.current = { type: "pov", moment: Number(moment), index: Number(index), base, moved: false, t, last: null };
    } else if (ballPart !== null) {
      const [moment = "0", part = "key", index = "0"] = ballPart.split("|");
      drag.current = { type: "ball", moment: Number(moment), part: part as BallPart, index: Number(index) };
    } else if (ballZone !== null) {
      drag.current = { type: "ballspan", moment: Number(ballZone), start: t, t, moved: false };
      seek(t);
    } else if (note !== null) {
      drag.current = { type: "note", index: Number(note), key, moved: false, t };
      select({ kind: "note", index: Number(note) });
    } else if (target.closest("[data-ruler]") !== null || target.closest("[data-lane-bg]") !== null) {
      drag.current = { type: "scrub" };
      seekAxis(a);
    } else return;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null) return;
    const a = axisAt(event.clientX);
    switch (current.type) {
      case "scrub":
        seekAxis(a);
        return;
      case "trim": {
        const t = timeAt(event.clientX);
        const trim =
          current.edge === "start"
            ? { start: Math.min(t, doc.trim.end - MIN_TRIM_SECONDS), end: doc.trim.end }
            : { start: doc.trim.start, end: Math.max(t, doc.trim.start + MIN_TRIM_SECONDS) };
        change({ ...doc, trim: { start: round3(Math.max(0, trim.start)), end: round3(Math.min(duration, trim.end)) } }, { coalesce: current.key });
        seek(current.edge === "start" ? trim.start : trim.end);
        return;
      }
      case "bar": {
        const base = current.base.items.find((item) => item.id === current.id);
        if (base === undefined) return;
        if (!current.moved && Math.abs(a - current.startA) * ppa < 2) return;
        current.moved = true;
        let next = base;
        if (current.edge === "body") {
          // The bar's start follows the pointer on the axis, snapping like an edge.
          const from = round3(axis.source(snap(axis.first(base.from) + (a - current.startA), current.id)));
          next = shiftItemTime(base, from - base.from, duration);
        } else {
          const t = timeAt(event.clientX, current.id);
          next = current.edge === "from" ? { ...base, from: round3(Math.min(t, base.to)) } : { ...base, to: round3(Math.max(t, base.from)) };
        }
        change({ ...doc, items: doc.items.map((item) => (item.id === current.id ? next : item)) }, { coalesce: current.key });
        return;
      }
      case "key": {
        const t = timeAt(event.clientX, current.id);
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        const item = doc.items.find((candidate) => candidate.id === current.id);
        if (item === undefined) return;
        const keys = item.keyframes;
        const lower = (keys[current.index - 1]?.t ?? -1) + 0.02;
        const upper = (keys[current.index + 1]?.t ?? duration + 1) - 0.02;
        const nextT = round3(Math.max(0, Math.min(duration, Math.max(lower, Math.min(upper, t)))));
        change(
          {
            ...doc,
            items: doc.items.map((candidate) =>
              candidate.id === current.id
                ? { ...candidate, keyframes: keys.map((key, index) => (index === current.index ? { ...key, t: nextT } : key)) }
                : candidate,
            ),
          },
          { coalesce: current.key },
        );
        seek(nextT);
        return;
      }
      case "camera": {
        const t = timeAt(event.clientX);
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        const lower = (doc.camera[current.index - 1]?.t ?? -1) + 0.02;
        const upper = (doc.camera[current.index + 1]?.t ?? duration + 1) - 0.02;
        const nextT = round3(Math.max(0, Math.min(duration, Math.max(lower, Math.min(upper, t)))));
        change({ ...doc, camera: doc.camera.map((key, index) => (index === current.index ? { ...key, t: nextT } : key)) }, { coalesce: current.key });
        seek(nextT);
        return;
      }
      case "crop": {
        const t = timeAt(event.clientX);
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        const next = withCropTime(doc, current.index, t, duration);
        change(next, { coalesce: current.key });
        const format = activeFormat(next);
        const moved = format === null ? undefined : cropEntries(format)[current.index]?.t;
        if (moved !== undefined) seek(moved);
        return;
      }
      case "freeze": {
        if (!current.moved && Math.abs(a - current.startA) * ppa < 2) return;
        current.moved = true;
        const base = current.base.time[current.index];
        if (base?.kind !== "freeze") return;
        if (current.edge === "to") {
          // The block's right edge is its hold, in tenths of a second.
          const hold = Math.round(Math.max(0.1, Math.min(MAX_FREEZE_HOLD, a - current.blockStart)) * 10) / 10;
          change({ ...doc, time: doc.time.map((effect, index) => (index === current.index ? { ...base, hold } : effect)) }, { coalesce: current.key });
          return;
        }
        // The block lands where the pointer puts its start, on the axis without this freeze; it snaps to the playhead
        // and to a 3D moment's edges, so a freeze meant to hold into or out of a 3D moment sits exactly on its edge.
        const without = buildAxis(current.base.time, duration, current.index);
        const startA = a - current.grab;
        const targets = [now, ...current.base.time.flatMap((effect) => (effect.kind === "3d" ? [effect.from, effect.to] : []))];
        let at = without.source(startA);
        let distance = SNAP_PX / ppa;
        for (const target of targets) {
          const gap = Math.abs(startA - without.first(target));
          if (gap <= distance) {
            at = target;
            distance = gap;
          }
        }
        change(moveFreeze(current.base, current.index, at, duration), { coalesce: current.key });
        return;
      }
      case "effect": {
        const t = timeAt(event.clientX);
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        const base = current.base;
        if (base.kind === "freeze") return;
        const delta = t - current.startT;
        let next: TimeEffect;
        if (current.edge === "from") next = { ...base, from: round3(Math.max(0, Math.min(base.to - (base.kind === "3d" ? 1 : 0.1), t))) };
        else if (current.edge === "to") next = { ...base, to: round3(Math.min(duration, Math.max(base.from + (base.kind === "3d" ? 1 : 0.1), t))) };
        else {
          const span = base.to - base.from;
          let from = Math.max(0, Math.min(duration - span, base.from + delta));
          if (base.kind === "3d") {
            // A 3D moment dragged onto a freeze starts exactly on it ("freeze into 3D").
            const near = doc.time
              .flatMap((effect) => (effect.kind === "freeze" ? [effect.at] : []))
              .filter((freeze) => Math.abs(axis.first(freeze) - axis.first(from)) * ppa <= SNAP_PX && freeze + span <= duration)
              .sort((x, y) => Math.abs(x - from) - Math.abs(y - from))[0];
            if (near !== undefined) from = near;
          }
          next = { ...base, from: round3(from), to: round3(from + span) };
        }
        change({ ...doc, time: doc.time.map((effect, index) => (index === current.index ? next : effect)) }, { coalesce: current.key });
        return;
      }
      case "note": {
        const t = timeAt(event.clientX);
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        change({ ...doc, notes: doc.notes.map((note, index) => (index === current.index ? { ...note, t } : note)) }, { coalesce: current.key });
        return;
      }
      case "ballspan": {
        const effect = doc.time[current.moment];
        if (effect?.kind !== "3d") return;
        const t = Math.min(effect.to, Math.max(ballReachFrom(ballOf(current.moment), effect.from), timeAt(event.clientX)));
        if (!current.moved && Math.abs(t - current.start) < 0.04) return;
        current.moved = true;
        current.t = t;
        onBallSpan(current.moment, round3(Math.min(current.start, t)), round3(Math.max(current.start, t)));
        seek(t);
        return;
      }
      case "pov": {
        const t = timeAt(event.clientX);
        if (Math.abs(t - current.t) < 0.01 && !current.moved) return;
        current.moved = true;
        const effect = doc.time[current.moment];
        const shot = current.base[current.index];
        if (effect?.kind !== "3d" || shot === undefined) return;
        const others = current.base.filter((_, at) => at !== current.index);
        const placed = freeTime(others, t, effect);
        if (placed === null) return;
        const moved = { ...shot, t: placed };
        const shots = [...others, moved].sort((x, y) => x.t - y.t);
        current.last = { shots, index: shots.indexOf(moved) };
        onPovMove(current.moment, shots, current.last.index, false);
        seek(placed);
        return;
      }
    }
  };

  const onUp = () => {
    const current = drag.current;
    drag.current = null;
    if (current === null) return;
    // A click (no drag) on a time marker puts the playhead on it.
    if ("moved" in current && !current.moved) {
      if (current.type === "key") {
        const t = doc.items.find((item) => item.id === current.id)?.keyframes[current.index]?.t;
        if (t !== undefined) seek(t);
      } else if (current.type === "camera") {
        const t = doc.camera[current.index]?.t;
        if (t !== undefined) seek(t);
      } else if (current.type === "crop") {
        const format = activeFormat(doc);
        const t = format === null ? undefined : cropEntries(format)[current.index]?.t;
        if (t !== undefined) seek(t);
      } else if (current.type === "note") {
        const t = doc.notes[current.index]?.t;
        if (t !== undefined) seek(t);
      } else if (current.type === "pov") {
        onPovOpen(current.moment, current.index);
      } else if (current.type === "effect" || current.type === "freeze") {
        const effect = doc.time[current.index];
        if (effect !== undefined) seek(effect.kind === "freeze" ? effect.at : effect.from);
      }
    }
    if (current.type === "pov" && current.moved && current.last !== null) onPovMove(current.moment, current.last.shots, current.last.index, true);
    if (current.type === "ball") onBallOpen(current.moment, current.part, current.index);
    if (current.type === "ballspan" && !current.moved) {
      // A click between two keys picks the ball's travel between them.
      const effect = doc.time[current.moment];
      if (effect?.kind === "3d") {
        const ball = ballOf(current.moment);
        const around = spanAround(ball, current.start, { from: ballReachFrom(ball, effect.from), to: effect.to });
        onBallSpan(current.moment, around.from, around.to);
      }
    }
    seal();
  };

  // ---------- layout ----------
  const step = tickStep(ppa);
  const ticks: number[] = [];
  const firstTick = Math.max(0, Math.floor(axis.source(scrollLeft / ppa) / step) * step);
  const lastTick = axis.source((scrollLeft + viewWidth) / ppa) + step;
  for (let t = firstTick; t <= Math.min(duration, lastTick) + 1e-6; t += step) ticks.push(Math.round(t * 1000) / 1000);
  const tickLabel = (t: number) => (step < 1 ? formatTime(t) : formatTime(t).replace(/\.\d$/, ""));

  // Notes pack into sub-rows, so chips close in time never draw over each other (bead scl-5wp).
  const notes = useMemo(() => {
    const rows: number[] = [];
    return doc.notes.map((note, index) => {
      const left = xf(note.t);
      const width = Math.min(140, 22 + noteLabel(note).length * 5.8);
      let row = rows.findIndex((right) => left >= right + 3);
      if (row < 0) {
        row = rows.length;
        rows.push(0);
      }
      rows[row] = left + width;
      return { note, index, left, width, row };
    });
  }, [doc.notes, axis, ppa]);
  const noteRows = Math.max(1, ...notes.map((entry) => entry.row + 1));

  const isSelected = (kind: NonNullable<Selection>["kind"], match: (value: NonNullable<Selection>) => boolean) =>
    selection !== null && selection.kind === kind && match(selection);

  const bands = axis.blocks.map((block) => (
    <span key={`band-${block.index}`} className="ce-tl-band" style={{ left: x(block.start), width: x(block.end) - x(block.start) }} />
  ));
  const playheadX = x(playheadA);
  const trackStyle = { width: contentWidth };

  return (
    <div className="ce-timeline" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
      <div className="ce-tl-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="ce-tl-content" style={{ width: LABEL_W + contentWidth }}>
          <div className="ce-tl-head">
            <div className="ce-tl-row is-ruler">
              <div className="ce-tl-label">
                <span className="ce-tl-time">{formatTime(now)}</span>
                <span className="ce-tl-zoom" aria-label="Timeline zoom">
                  <button type="button" onClick={() => zoomTo(level / 1.6, buttonAnchor())} disabled={level <= 1} title="Zoom out (Ctrl/⌘ + scroll, or pinch)" aria-label="Zoom out">
                    −
                  </button>
                  <button type="button" onClick={() => zoomTo(level * 1.6, buttonAnchor())} disabled={level >= maxZoom} title="Zoom in (Ctrl/⌘ + scroll, or pinch)" aria-label="Zoom in">
                    +
                  </button>
                  <button type="button" onClick={() => zoomTo(1, 0)} disabled={level <= 1} title="Fit the whole clip" aria-label="Fit the whole clip">
                    Fit
                  </button>
                </span>
              </div>
              <div className="ce-tl-track" ref={trackRef} data-ruler style={trackStyle}>
                {bands}
                {ticks.map((t) => (
                  <span key={t} className="ce-tl-tick" style={{ left: xf(t) }}>
                    {tickLabel(t)}
                  </span>
                ))}
                <span className="ce-tl-out" style={{ left: 0, width: xf(doc.trim.start) }} />
                <span className="ce-tl-out" style={{ left: xl(doc.trim.end), width: Math.max(0, contentWidth - xl(doc.trim.end)) }} />
                <span className="ce-tl-trim is-start" data-trim="start" style={{ left: xf(doc.trim.start) }} title="Trim in (I)" />
                <span className="ce-tl-trim is-end" data-trim="end" style={{ left: xl(doc.trim.end) }} title="Trim out (O)" />
              </div>
            </div>

            <div className="ce-tl-row">
              <div className="ce-tl-label">Camera</div>
              <div className="ce-tl-track" data-lane-bg style={trackStyle}>
                {doc.camera.length >= 2 ? (
                  <span
                    className="ce-tl-span is-camera"
                    style={{ left: xf(doc.camera[0]!.t), width: xf(doc.camera[doc.camera.length - 1]!.t) - xf(doc.camera[0]!.t) }}
                  />
                ) : null}
                {doc.camera.map((key, index) => (
                  <span
                    key={index}
                    data-cam={index}
                    className={`ce-tl-diamond is-camera${isSelected("camera", (value) => value.kind === "camera" && value.index === index) ? " is-selected" : ""}`}
                    style={{ left: xf(key.t) }}
                    title={`Camera ${Math.round((1 / key.w) * 100) / 100}x at ${formatTime(key.t)}`}
                  />
                ))}
              </div>
            </div>

            {(() => {
              // The crop frame's lane (ticket scl-7rb.21): Manual's keys (a cut holds then jumps: a square), or Follow ball's pins.
              const format = activeFormat(doc);
              if (format === null) return null;
              const manual = format.frame === "manual";
              const entries = cropEntries(format);
              return (
                <div className="ce-tl-row is-crop">
                  <div className="ce-tl-label">
                    {manual ? "Frame keys" : "Frame pins"}
                    <button
                      type="button"
                      className="ce-tl-add"
                      onClick={onCropAdd}
                      title={manual ? "Add a frame key at the playhead, where the frame is now" : "Pin the frame at the playhead (it eases back onto the ball around the pin)"}
                      aria-label={manual ? "Add a frame key at the playhead" : "Pin the frame at the playhead"}
                    >
                      +
                    </button>
                  </div>
                  <div className="ce-tl-track" data-lane-bg style={trackStyle}>
                    {manual && entries.length >= 2 ? (
                      <span className="ce-tl-span is-crop" style={{ left: xf(entries[0]!.t), width: xf(entries[entries.length - 1]!.t) - xf(entries[0]!.t) }} />
                    ) : null}
                    {entries.map((entry, index) => {
                      const cut = "move" in entry && entry.move === "cut";
                      return (
                        <span
                          key={index}
                          data-crop={index}
                          className={`ce-tl-diamond is-crop${manual ? "" : " is-pin"}${cut ? " is-cut" : ""}${isSelected("crop", (value) => value.kind === "crop" && value.index === index) ? " is-selected" : ""}`}
                          style={{ left: xf(entry.t) }}
                          title={manual ? `Frame key at ${formatTime(entry.t)}${"move" in entry ? ` · ${entry.move === "cut" ? "holds, then cuts to the next" : entry.move === "linear" ? "glides evenly to the next" : "eases to the next"}` : ""}` : `Frame pin at ${formatTime(entry.t)}`}
                        />
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            <div className="ce-tl-row">
              <div className="ce-tl-label">Freeze · slow</div>
              <div className="ce-tl-track" data-lane-bg style={trackStyle}>
                {doc.time.map((effect, index) => {
                  const selected = isSelected("time", (value) => value.kind === "time" && value.index === index);
                  if (effect.kind === "freeze") {
                    const block = axis.blocks.find((candidate) => candidate.index === index);
                    if (block === undefined) return null;
                    const width = Math.max(6, x(block.end) - x(block.start));
                    return (
                      <span
                        key={index}
                        data-effect={index}
                        className={`ce-tl-freeze${selected ? " is-selected" : ""}`}
                        style={{ left: x(block.start), width }}
                        title={`Freeze ${effect.hold}s at ${formatTime(effect.at)} - drag to move it with its drawings, drag its right edge to change the hold`}
                      >
                        {width >= 18 ? <Icon name="pause" size={10} className="ce-tl-glyph" /> : null}
                        {width >= 40 ? `${effect.hold}s` : null}
                        <span className="ce-tl-edge is-to" data-effect={index} data-edge="to" />
                      </span>
                    );
                  }
                  if (effect.kind === "3d") return null;
                  return (
                    <span
                      key={index}
                      data-effect={index}
                      className={`ce-tl-slow${selected ? " is-selected" : ""}`}
                      style={{ left: xf(effect.from), width: Math.max(6, xl(effect.to) - xf(effect.from)) }}
                      title={`Slow ${effect.rate}x`}
                    >
                      <span className="ce-tl-edge is-from" data-effect={index} data-edge="from" />
                      {effect.rate}x
                      <span className="ce-tl-edge is-to" data-effect={index} data-edge="to" />
                    </span>
                  );
                })}
              </div>
            </div>

            <div className="ce-tl-row">
              <div className="ce-tl-label">3D</div>
              <div className="ce-tl-track" data-lane-bg style={trackStyle}>
                {doc.time.map((effect, index) => {
                  if (effect.kind !== "3d") return null;
                  const selected = isSelected("time", (value) => value.kind === "time" && value.index === index);
                  return (
                    <span
                      key={index}
                      data-effect={index}
                      className={`ce-tl-slow is-3d${selected ? " is-selected" : ""}`}
                      // A freeze at its start holds the footage before the 3D, one at its end after it: the bar sits between those blocks.
                      style={{ left: xl(effect.from), width: Math.max(6, xf(effect.to) - xl(effect.from)) }}
                      title={`3D moment ${formatTime(effect.from)} to ${formatTime(effect.to)}`}
                    >
                      <span className="ce-tl-edge is-from" data-effect={index} data-edge="from" />
                      3D
                      <span className="ce-tl-edge is-to" data-effect={index} data-edge="to" />
                    </span>
                  );
                })}
              </div>
            </div>

            {doc.time.some((effect) => effect.kind === "3d") ? (
              <div className="ce-tl-row is-pov">
                <div className="ce-tl-label">
                  Camera POV
                  <button
                    type="button"
                    className="ce-tl-add"
                    onClick={onPovAdd}
                    title="Add a camera POV at the playhead (inside a 3D moment)"
                    aria-label="Add a camera POV at the playhead"
                  >
                    +
                  </button>
                </div>
                <div className="ce-tl-track" data-lane-bg style={trackStyle}>
                  {doc.time.map((effect, index) => {
                    if (effect.kind !== "3d") return null;
                    // While the 3D bar is being dragged, its POVs ride along (they are carried over once the drag ends).
                    const dragging = drag.current;
                    const base = dragging?.type === "effect" && dragging.index === index && dragging.base.kind === "3d" ? dragging.base : null;
                    const was = base ?? effect;
                    const carried = base !== null && Math.abs(base.to - base.from - (effect.to - effect.from)) < 1e-6 ? effect.from - base.from : 0;
                    const entry = sceneFor(scene, was);
                    const shots = [...(entry?.shots ?? [])].sort((a, b) => a.t - b.t);
                    const raw = shots.length === 0 ? (entry?.camera ?? []) : [];
                    return (
                      <span key={index} className="ce-tl-povzone" style={{ left: xl(effect.from), width: Math.max(6, xf(effect.to) - xl(effect.from)) }}>
                        {raw.map((key, at) =>
                          key.t >= effect.from - 1e-6 && key.t <= effect.to + 1e-6 ? (
                            <span
                              key={`raw-${at}`}
                              className="ce-tl-povraw"
                              style={{ left: xf(key.t) - xl(effect.from) }}
                              title={`A raw camera key of the agent's at ${formatTime(key.t)} (adding a POV replaces them)`}
                            />
                          ) : null,
                        )}
                        {shots.map((shot, at) => {
                          const t = shot.t + carried;
                          const out = t < effect.from - 1e-6 || t > effect.to + 1e-6;
                          const picked = selection?.kind === "pov" && selection.moment === index && selection.index === at;
                          return (
                            <span
                              key={`${shot.t}-${at}`}
                              data-pov={`${index}|${at}`}
                              className={`ce-tl-pov${picked ? " is-selected" : ""}${out ? " is-out" : ""}${shot.shot === "custom" ? " is-custom" : ""}`}
                              style={{ left: xf(t) - xl(effect.from) }}
                              title={`${SHOT_LABELS[shot.shot]} from ${formatTime(shot.t)}${out ? " - outside the 3D moment: dropped when you let go" : " - drag to move it, click to set its angle"}`}
                            >
                              <svg width="12" height="10" viewBox="0 0 12 10" aria-hidden>
                                <rect x="0.5" y="2" width="7" height="6" rx="1.2" />
                                <path d="M7.5 4 L11.5 2 L11.5 8 L7.5 6 Z" />
                              </svg>
                            </span>
                          );
                        })}
                      </span>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {doc.time.some((effect) => effect.kind === "3d") ? (
              <div className="ce-tl-row is-ball">
                <div className="ce-tl-label">Ball</div>
                <div className="ce-tl-track" data-lane-bg style={trackStyle}>
                  {doc.time.map((effect, index) => {
                    if (effect.kind !== "3d") return null;
                    const ball = ballOf(index);
                    // The lane reaches back over keys and stretches set just before the 3D bar (a long ball's kick).
                    const reach = ballReachFrom(ball, effect.from);
                    const left = reach < effect.from - 1e-6 ? xf(reach) : xl(effect.from);
                    const inside = (t: number) => t >= reach - 1e-6 && t <= effect.to + 1e-6;
                    const picked = (part: BallPart, at: number) => selection?.kind === "ball" && selection.moment === index && selection.part === part && selection.index === at;
                    const span = selection?.kind === "ball-span" && selection.moment === index ? selection : null;
                    const bar = (from: number, to: number) => ({ left: xf(Math.max(from, reach)) - left, width: Math.max(4, xf(Math.min(to, effect.to)) - xf(Math.max(from, reach))) });
                    return (
                      <span key={index} className="ce-tl-ballzone" data-ballzone={index} style={{ left, width: Math.max(6, xf(effect.to) - left) }} title="Click between two keys (or drag across) to pick a stretch of the ball">
                        {span !== null ? <span className="ce-tl-ballspan" style={bar(span.from, span.to)} /> : null}
                        {ball.ballWith.map((range, at) =>
                          inside(range.from) || inside(range.to) ? (
                            <span
                              key={`w${at}`}
                              data-ballpart={`${index}|with|${at}`}
                              className={`ce-tl-ballwith${picked("with", at) ? " is-selected" : ""}`}
                              style={bar(range.from, range.to)}
                              title={`At the feet of track ${range.with} from ${formatTime(range.from)} to ${formatTime(range.to)}`}
                            >
                              #{range.with}
                            </span>
                          ) : null,
                        )}
                        {ball.ballAir.map((range, at) =>
                          inside(range.from) || inside(range.to) ? (
                            <span
                              key={`a${at}`}
                              data-ballpart={`${index}|air|${at}`}
                              className={`ce-tl-ballair${picked("air", at) ? " is-selected" : ""}`}
                              style={bar(range.from, range.to)}
                              title={`In the air from ${formatTime(range.from)} to ${formatTime(range.to)}${range.peak !== undefined ? `, ${range.peak} m high` : ""}`}
                            >
                              <svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden>
                                <path d="M0 10 Q50 -10 100 10" />
                              </svg>
                            </span>
                          ) : null,
                        )}
                        {ball.ball.map((key, at) =>
                          inside(key.t) ? (
                            <span
                              key={`k${at}`}
                              data-ballpart={`${index}|key|${at}`}
                              className={`ce-tl-ballkey${picked("key", at) ? " is-selected" : ""}${key.image === undefined ? " is-agent" : key.air === true && flightNeeds(ball, key.t) !== null ? " is-pending" : key.air === true || inAirStretch(ball, key.t) ? " is-air" : ""}`}
                              style={{ left: xf(key.t) - left }}
                              title={`Ball key at ${formatTime(key.t)}${key.image === undefined ? " (the agent's)" : key.air === true && flightNeeds(ball, key.t) !== null ? " - in the air, waiting for its flight's ends" : key.air === true || inAirStretch(ball, key.t) ? " - in the air" : ""}`}
                            />
                          ) : null,
                        )}
                      </span>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <div className="ce-tl-row" style={{ height: noteRows * NOTE_ROW + 4 }}>
              <div className="ce-tl-label">Notes</div>
              <div className="ce-tl-track" data-lane-bg style={trackStyle}>
                {notes.map(({ note, index, left, width, row }) => (
                  <span
                    key={index}
                    data-note={index}
                    className={`ce-tl-note${isSelected("note", (value) => value.kind === "note" && value.index === index) ? " is-selected" : ""}`}
                    style={{ left, maxWidth: width, top: 3 + row * NOTE_ROW, height: NOTE_ROW - 4 }}
                    title={note.text}
                  >
                    {noteLabel(note)}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {doc.items.length === 0 ? (
            <div className="ce-tl-row is-empty">
              <div className="ce-tl-label">Drawings</div>
              <div className="ce-tl-track" data-lane-bg style={trackStyle}>
                <span className="ce-tl-hint" style={{ left: scrollLeft + 10 }}>
                  Pick a tool and draw on the picture; each drawing gets a bar here.
                </span>
              </div>
            </div>
          ) : (
            doc.items.map((item) => {
              const selected = isSelected("item", (value) => value.kind === "item" && value.id === item.id);
              const moment = attachedAt(doc, item);
              const left = moment !== null ? xf(moment) : xf(item.from);
              const right = moment !== null ? xl(moment) : xl(item.to);
              return (
                <div key={item.id} className={`ce-tl-row is-item${selected ? " is-selected" : ""}`}>
                  <div className="ce-tl-label" onPointerDown={() => select({ kind: "item", id: item.id })}>
                    <span className="ce-tl-swatch" style={{ background: item.style.color }} />
                    <span className="ce-tl-name">{item.text?.trim() ? item.text.trim().split("\n")[0] : KIND_LABEL[item.kind]}</span>
                    {moment !== null ? (
                      <span className="ce-tl-pin" title={`On the freeze at ${moment.toFixed(1)} s`}>
                        <Icon name="pause" size={10} className="ce-tl-glyph" />
                      </span>
                    ) : null}
                  </div>
                  <div className="ce-tl-track" data-lane-bg style={trackStyle}>
                    {bands}
                    <span
                      data-bar={item.id}
                      className={`ce-tl-bar${moment !== null ? " is-attached" : ""}`}
                      style={{ left, width: Math.max(4, right - left), ["--bar" as string]: item.style.color }}
                      title={moment !== null ? `On the freeze at ${formatTime(moment)} - moves with it` : undefined}
                    >
                      {moment === null ? (
                        <>
                          <span className="ce-tl-edge is-from" data-bar={item.id} data-edge="from" />
                          <span className="ce-tl-edge is-to" data-bar={item.id} data-edge="to" />
                        </>
                      ) : null}
                    </span>
                    {moment === null && item.keyframes.length > 1
                      ? item.keyframes.map((key, index) => (
                          <span
                            key={index}
                            data-kf={`${item.id}|${index}`}
                            className="ce-tl-diamond"
                            style={{ left: xf(key.t) }}
                            title={`Keyframe at ${formatTime(key.t)}`}
                          />
                        ))
                      : null}
                  </div>
                </div>
              );
            })
          )}

          {playheadX >= scrollLeft - 1 ? <div className="ce-tl-playhead" style={{ left: LABEL_W + playheadX }} aria-hidden /> : null}
        </div>
      </div>
    </div>
  );
};

export { formatTime };
