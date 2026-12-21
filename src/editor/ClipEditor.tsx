import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cameraAt, MOMENT3D_SECONDS, round3, round4, SLOW_RATES, type CameraKeyframe, type ClipEdit, type Freeze, type Style, type TimeEffect } from "../../shared/clip-edit";
import {
  emptyScene3d,
  momentBallOf,
  sceneFor,
  shotsAfterRangeChange,
  styleOnlyEntry,
  withMomentBall,
  withMomentShots,
  withMomentStyle,
  type CameraShot,
  type MomentBall,
  type MomentScene,
  type MomentStyle,
  type Scene3d,
} from "../../shared/clip-scene3d";
import type { Vec2 } from "../../shared/clip-pitch";
import { buildTimeline, playheadSource, type TimelinePiece } from "../../shared/clip-timeline";
import { saveClipEdit } from "../api/clipEdit";
import { fetchGrass, fetchScene3d, fetchTrackingSlice, saveScene3d } from "../api/scene3d";
import { Moments3d } from "../scene3d/runtime";
import { clipTitle, clipVideoUrl, type LibraryClip } from "../api/clips";
import { Icon } from "../components/icons";
import { browsePath, navigate } from "../lib/router";
import { EditorClock } from "./clock";
import { NO_CALIBRATION_UI, type CalibrationUi } from "./calibrate";
import { addKeyframeAt, duplicateItem, removeTimeEffect, updateItem, useEditState, withoutCalibration, type Selection } from "./editState";
import { Inspector, Swatches } from "./Inspector";
import { FreeCamera } from "./freeCamera";
import { RenderControl } from "./RenderControl";
import { freeTime, MIN_GAP, pairRanges, rangeKey, withCustomAngle, type Range } from "./povs";
import { withKeyAt, withoutPart, withStretch, type BallPart } from "./ball";
import { Stage } from "./Stage";
import { formatTime, Timeline } from "./Timeline";
import { TOOLS, ToolGlyph, toolById, type ToolId } from "./tools";

/**
 * The clip editor (ticket scl-lvy.4): draw match analysis on one clip -
 * drawings with keyframes, camera moves, freezes, slow stretches, trim and
 * notes - saved as the clip's clip edit (docs/clip-edit-format.md). One
 * state model (document + selection + undo history, editState.ts), one
 * playback clock (clock.ts), one scene renderer shared with the server
 * render (shared/clip-scene.ts). One view (ticket scl-45d.4): playing
 * plays exactly what the render produces, and pausing leaves the person on
 * that frame to draw. 3D moments (ticket scl-99s.2) play through the same
 * 3D drawing as the render (src/scene3d/), from the clip's 3D scene and
 * each moment's tracking. Desktop only.
 */

type Piece3d = Extract<TimelinePiece, { kind: "3d" }>;

type SaveState = { status: "saved" | "pending" | "saving" | "error"; message?: string };

const AUTOSAVE_MS = 700;
const RETRY_MS = 3000;

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || (target.tagName === "INPUT" && !["range", "checkbox", "radio", "color", "button"].includes((target as HTMLInputElement).type)));

export const ClipEditor = ({ clip, initial }: { clip: LibraryClip; initial: ClipEdit }) => {
  const edit = useEditState(initial);
  const { doc, selection, change, select, seal, undo, redo } = edit;
  const duration = clip.clip.durationSeconds;
  // The clip's 3D scene (written by the analysis agent, docs/clip-scene3d-format.md): read on open and whenever the window regains focus.
  const [scene3d, setScene3d] = useState<Scene3d | null>(null);
  // Bumped when the director agent saved a moment's entry: the scene reloads at once.
  const [sceneTick, setSceneTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetchScene3d(clip.id).then(
        (scene) => {
          if (!cancelled) setScene3d((current) => (current !== null && JSON.stringify(current) === JSON.stringify(scene) ? current : scene));
        },
        () => undefined,
      );
    void load();
    window.addEventListener("focus", load);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", load);
    };
  }, [clip.id, sceneTick]);
  const timeline = useMemo(() => buildTimeline(doc, scene3d), [doc.trim, doc.time, scene3d]);
  const clipSize = useMemo(() => ({ width: clip.quality.width ?? 1280, height: clip.quality.height ?? 720 }), [clip.quality.width, clip.quality.height]);
  const [moments3d] = useState(
    () => new Moments3d({ width: clipSize.width, height: clipSize.height, fps: clip.quality.fps ?? 30, insetLabel: `Original · ${clip.channel.label ?? "clip"}` }),
  );
  moments3d.setDocs(doc, scene3d);
  // Each 3D moment's tracking stretch, loaded when the moment appears or moves and after every tracking run.
  const [trackedTick, setTrackedTick] = useState(0);
  const onTracked = useCallback(() => setTrackedTick((value) => value + 1), []);
  // The director agent finished: its scene entry, and the tracking it may have measured first.
  const onDirected = useCallback(() => {
    setSceneTick((value) => value + 1);
    setTrackedTick((value) => value + 1);
  }, []);
  // Every change to the 3D scene from the editor (the Look and Players pickers, the Camera POV lane and cone): the preview
  // takes it at once; when persisted it is applied again to the latest saved scene (so an agent's or another tab's
  // entries are kept) and saved, one save at a time in the order made. Each change is a pure transform, so applying it
  // again on a fresh copy is safe.
  const sceneQueue = useRef<Promise<unknown>>(Promise.resolve());
  const updateScene = useCallback(
    (transform: (scene: Scene3d) => Scene3d, persist = true): Promise<string | null> => {
      setScene3d((current) => transform(current ?? emptyScene3d(clip.id)));
      if (!persist) return Promise.resolve(null);
      const run = sceneQueue.current.then(async (): Promise<string | null> => {
        try {
          const next = transform(await fetchScene3d(clip.id));
          const outcome = await saveScene3d(next);
          if (outcome.kind === "saved") {
            // The render status and the grass refresh as after an edit save (a finished render is now stale).
            setSavedTick((value) => value + 1);
            return null;
          }
          setSceneTick((value) => value + 1);
          return outcome.kind === "invalid"
            ? `Not saved: ${outcome.problems[0]?.path ?? ""} ${outcome.problems[0]?.message ?? "is not valid"}`.trim()
            : `Not saved: ${outcome.message}`;
        } catch (error) {
          setSceneTick((value) => value + 1);
          return `Not saved: ${error instanceof Error ? error.message : String(error)}`;
        }
      });
      sceneQueue.current = run;
      return run;
    },
    [clip.id],
  );
  const styleMoment = useCallback(
    (moment: { from: number; to: number }, style: MomentStyle): Promise<string | null> => updateScene((scene) => withMomentStyle(scene, moment, style)),
    [updateScene],
  );
  // Bumped whenever a moment's tracking slice arrives (the 3D / Footage default reads it).
  const [slicesTick, setSlicesTick] = useState(0);
  const pieces3d = timeline.pieces.flatMap((piece) => (piece.kind === "3d" ? [`${piece.from}|${piece.to}`] : [])).join(",");
  useEffect(() => {
    let cancelled = false;
    for (const piece of timeline.pieces) {
      if (piece.kind !== "3d") continue;
      fetchTrackingSlice(clip.id, piece.from, piece.to).then(
        (tracking) => {
          if (cancelled) return;
          moments3d.setTracking(piece.from, piece.to, tracking);
          setSlicesTick((value) => value + 1);
        },
        () => undefined,
      );
    }
    return () => {
      cancelled = true;
    };
  }, [clip.id, pieces3d, trackedTick, moments3d]);
  const [clock] = useState(() => new EditorClock(timeline, clip.quality.fps));
  const [toolId, setToolId] = useState<ToolId>("select");
  const tool = toolById(toolId);
  const [newStyle, setNewStyle] = useState<Pick<Style, "color" | "dash">>({ color: "#ffd60a", dash: false });
  const [focusText, setFocusText] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  // The 3D preview's orbit mode (ticket scl-7rb.12): a hand-moved camera, and the shot "Use this angle" last wrote.
  const [freeCamera] = useState(() => new FreeCamera());
  const orbitVersion = useSyncExternalStore(freeCamera.subscribe, freeCamera.snapshot);
  const orbitOn = orbitVersion >= 0 && freeCamera.on;
  // The calibration tool's pin mode and pins: they belong to one calibration, so selecting another (or anything else) clears them.
  const [calibrationUi, setCalibrationUi] = useState<CalibrationUi>(NO_CALIBRATION_UI);
  const calibrationRef = selection?.kind === "pitch" ? selection.ref : null;
  useEffect(() => setCalibrationUi(NO_CALIBRATION_UI), [calibrationRef]);

  // The playhead, for React (the picture itself reads the clock every frame).
  // `source`: the picture's own source time (the 3D clock's inside a 3D moment); `shown`: where the timeline puts the playhead.
  const [now, setNow] = useState({ source: 0, shown: 0, output: 0, playing: false, outside: false, inThree: false });
  useEffect(() => {
    const update = () => {
      const moment = clock.moment();
      const next = { source: moment.source, shown: playheadSource(moment), output: moment.output, playing: clock.playing, outside: clock.outside, inThree: moment.three !== undefined };
      setNow((current) =>
        current.source === next.source && current.shown === next.shown && current.output === next.output && current.playing === next.playing && current.outside === next.outside && current.inThree === next.inThree
          ? current
          : next,
      );
    };
    update();
    return clock.subscribe(update);
  }, [clock]);
  useEffect(() => clock.setTimeline(timeline), [clock, timeline]);
  useEffect(() => () => clock.detach(), [clock]);
  const attachVideo = useCallback(
    (video: HTMLVideoElement | null) => {
      clock.detach();
      if (video !== null) clock.attach(video);
    },
    [clock],
  );

  // ---------- stage size: the largest box of the clip's aspect that fits ----------
  const wrapRef = useRef<HTMLDivElement>(null);
  const aspect = clip.quality.width !== null && clip.quality.height !== null && clip.quality.height > 0 ? clip.quality.width / clip.quality.height : 16 / 9;
  const [size, setSize] = useState({ width: 960, height: 540 });
  useLayoutEffect(() => {
    const element = wrapRef.current;
    if (element === null) return;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (width <= 0 || height <= 0) return;
      const fitWidth = Math.min(width, height * aspect);
      const next = { width: Math.round(fitWidth), height: Math.round(fitWidth / aspect) };
      setSize((current) => (current.width === next.width && current.height === next.height ? current : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [aspect]);

  // ---------- autosave ----------
  const [save, setSave] = useState<SaveState>({ status: "saved" });
  const savedRevision = useRef(0);
  const latest = useRef({ doc, revision: edit.revision });
  latest.current = { doc, revision: edit.revision };
  const [retry, setRetry] = useState(0);
  const [savedTick, setSavedTick] = useState(0);
  useEffect(() => {
    if (edit.revision === savedRevision.current) return;
    setSave((current) => (current.status === "error" ? current : { status: "pending" }));
    const revision = edit.revision;
    const timer = window.setTimeout(async () => {
      setSave({ status: "saving" });
      const outcome = await saveClipEdit(doc);
      if (outcome.kind === "saved") {
        savedRevision.current = Math.max(savedRevision.current, revision);
        setSave(latest.current.revision === revision ? { status: "saved" } : { status: "pending" });
        setSavedTick((value) => value + 1);
        return;
      }
      const message =
        outcome.kind === "invalid"
          ? `Not saved: ${outcome.problems[0]?.path ?? ""} ${outcome.problems[0]?.message ?? "is not valid"}`.trim()
          : `Not saved: ${outcome.message} Retrying...`;
      setSave({ status: "error", message });
      if (outcome.kind === "failed") window.setTimeout(() => setRetry((value) => value + 1), RETRY_MS);
    }, AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [edit.revision, retry]);
  // Each 3D moment's grass, as the render measures it from the footage through the saved calibration and tracking:
  // fetched again after every save and tracking run (the server answers from its cache unless either changed).
  useEffect(() => {
    let cancelled = false;
    for (const piece of timeline.pieces) {
      if (piece.kind !== "3d") continue;
      fetchGrass(clip.id, piece.from, piece.to).then(
        (grass) => {
          if (!cancelled) moments3d.setGrass(piece.from, piece.to, grass);
        },
        () => undefined,
      );
    }
    return () => {
      cancelled = true;
    };
  }, [clip.id, pieces3d, trackedTick, savedTick, moments3d]);
  /** Saves now (the render reads the saved document); false when the document does not save. */
  const flush = useCallback(async (): Promise<boolean> => {
    const { doc: current, revision } = latest.current;
    if (revision === savedRevision.current) return true;
    const outcome = await saveClipEdit(current);
    if (outcome.kind !== "saved") return false;
    savedRevision.current = Math.max(savedRevision.current, revision);
    if (latest.current.revision === revision) setSave({ status: "saved" });
    return true;
  }, []);
  // Leaving with unsaved changes still saves them.
  useEffect(() => {
    const flush = () => {
      if (latest.current.revision !== savedRevision.current) void saveClipEdit(latest.current.doc, true);
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  // ---------- actions ----------
  const at = round3(Math.min(duration, Math.max(0, now.source)));
  const flash = (message: string) => setNotice(message);
  useEffect(() => {
    if (notice === null) return;
    const timer = window.setTimeout(() => setNotice(null), 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // ---------- camera POVs (ticket scl-7rb.14): each 3D moment's shots, on the timeline's lane ----------
  /** The 3D moment under the playhead (its index in the clip edit's time effects), or -1. */
  const moment3dIndex = doc.time.findIndex((effect) => effect.kind === "3d" && now.source >= effect.from - 1e-6 && now.source <= effect.to + 1e-6);
  const found3d = moment3dIndex >= 0 ? doc.time[moment3dIndex] : undefined;
  const moment3d = found3d?.kind === "3d" ? found3d : undefined;
  /** A 3D moment's POVs in time order (its scene entry's shots). */
  const povsOf = useCallback(
    (moment: number): CameraShot[] => {
      const effect = doc.time[moment];
      return effect?.kind === "3d" ? [...(sceneFor(scene3d, effect)?.shots ?? [])].sort((a, b) => a.t - b.t) : [];
    },
    [doc.time, scene3d],
  );
  /** The output timeline's piece of a 3D moment (its range inside the trim; none when trimmed away). */
  const pieceOf = useCallback(
    (moment: number): Piece3d | undefined => {
      const effect = doc.time[moment];
      if (effect?.kind !== "3d") return undefined;
      return timeline.pieces.find((candidate): candidate is Piece3d => candidate.kind === "3d" && candidate.from >= effect.from - 1e-6 && candidate.to <= effect.to + 1e-6);
    },
    [doc.time, timeline],
  );
  /** The moment's range as the 3D draws it: inside the trim (the 3D's tracking and plans are keyed by it). */
  const drawnRange = useCallback(
    (moment: number): Range | null => {
      const effect = doc.time[moment];
      if (effect?.kind !== "3d") return null;
      const piece = pieceOf(moment);
      return piece === undefined ? { from: effect.from, to: effect.to } : { from: piece.from, to: piece.to };
    },
    [doc.time, pieceOf],
  );
  /** Selects a POV and puts the playhead where its camera has arrived (the start of its move when it is never reached). */
  const openPov = useCallback(
    (moment: number, index: number, shots?: CameraShot[]) => {
      const list = shots ?? povsOf(moment);
      const shot = list[index];
      if (shot === undefined) return;
      select({ kind: "pov", moment, index });
      const piece = pieceOf(moment);
      const arrival = piece === undefined ? null : moments3d.povPlan(piece.from, piece.to, shot)?.arrival;
      if (piece !== undefined && arrival !== null && arrival !== undefined) clock.seekOutput(piece.outFrom + arrival);
      else clock.seekSource(shot.t);
    },
    [povsOf, select, pieceOf, moments3d, clock],
  );
  /** Writes a moment's POVs as the person's (the preview at once; saved when `persist`), keeping POV `select` selected. */
  const writePovs = useCallback(
    (moment: number, shots: CameraShot[], options: { persist: boolean; select?: number | null } = { persist: true }): Promise<string | null> => {
      const effect = doc.time[moment];
      if (effect?.kind !== "3d") return Promise.resolve(null);
      if (options.select !== undefined) select(options.select === null ? { kind: "time", index: moment } : { kind: "pov", moment, index: options.select });
      return updateScene((scene) => withMomentStyle(scene, { from: effect.from, to: effect.to }, { shots: [...shots].sort((a, b) => a.t - b.t) }), options.persist);
    },
    [doc.time, select, updateScene],
  );
  /** A POV at the playhead (inside the 3D moment under it): the first free time at or after it, selected. */
  const addPov = () => {
    if (moment3d === undefined) {
      flash("Put the playhead inside a 3D moment to add a camera POV there.");
      return;
    }
    const shots = povsOf(moment3dIndex);
    const t = freeTime(shots, now.source, { from: moment3d.from, to: moment3d.to });
    if (t === null) {
      flash("No room for another camera POV here: move the playhead.");
      return;
    }
    const shot: CameraShot = { t, shot: "push-in" };
    const next = [...shots, shot].sort((a, b) => a.t - b.t);
    void writePovs(moment3dIndex, next, { persist: true, select: next.indexOf(shot) }).then((message) => {
      if (message !== null) flash(message);
    });
  };
  const removePov = (moment: number, index: number) => {
    const shots = povsOf(moment);
    if (shots[index] === undefined) return;
    void writePovs(
      moment,
      shots.filter((_, at) => at !== index),
      { persist: true, select: null },
    ).then((message) => {
      if (message !== null) flash(message);
    });
  };

  // A 3D moment that moves takes its POVs along; resizing drops (and clips) those left outside; deleting it deletes them.
  // Compared once the change has settled (a drag's end, an undo), against the ranges last synced; what a change drops is
  // remembered by the range it had, so an undo back to that range brings it back.
  const ranges3d: Range[] = doc.time.flatMap((effect) => (effect.kind === "3d" ? [{ from: effect.from, to: effect.to }] : [])).sort((a, b) => a.from - b.from);
  const rangesKey = JSON.stringify(ranges3d);
  const syncedRanges = useRef<Range[]>(ranges3d);
  const dropped = useRef(new Map<string, { shots: CameraShot[]; shotsBy: MomentScene["shotsBy"] }>());
  const latestScene = useRef(scene3d);
  latestScene.current = scene3d;
  const latestRanges = useRef(ranges3d);
  latestRanges.current = ranges3d;
  useEffect(() => {
    const sync = () => {
      const before = syncedRanges.current;
      const after = latestRanges.current;
      const scene = latestScene.current;
      if (scene === null) return;
      syncedRanges.current = after;
      const { changed, removed, added } = pairRanges(before, after);
      const transforms: ((scene: Scene3d) => Scene3d)[] = [];
      let lost = 0;
      let deleted = 0;
      let restored = 0;
      const restore = (range: Range, from: Range): boolean => {
        const kept = dropped.current.get(rangeKey(range));
        if (kept === undefined) return false;
        dropped.current.delete(rangeKey(range));
        transforms.push((current) => withMomentShots(current, from, range, kept.shots, { shotsBy: kept.shotsBy }));
        restored += 1;
        return true;
      };
      for (const [was, is] of changed) {
        if (restore(is, was)) continue;
        const entry = sceneFor(scene, was);
        const shots = entry?.shots ?? [];
        // Nothing to carry: no entry, or an agent's story without POVs (its range is the footage's, it stays).
        if (entry === undefined || (shots.length === 0 && !styleOnlyEntry(entry))) continue;
        const next = shotsAfterRangeChange(shots, was, is);
        if (next.dropped > 0) {
          dropped.current.set(rangeKey(was), { shots, shotsBy: entry.shotsBy });
          lost += next.dropped;
        }
        transforms.push((current) => withMomentShots(current, was, is, next.shots));
      }
      for (const range of removed) {
        const entry = sceneFor(scene, range);
        const shots = entry?.shots ?? [];
        if (shots.length === 0) continue;
        dropped.current.set(rangeKey(range), { shots, shotsBy: entry?.shotsBy });
        deleted += shots.length;
        transforms.push((current) => withMomentShots(current, range, range, []));
      }
      for (const range of added) {
        if ((sceneFor(scene, range)?.shots ?? []).length === 0) restore(range, range);
      }
      if (transforms.length === 0) return;
      void updateScene((current) => transforms.reduce((acc, transform) => transform(acc), current)).then((message) => {
        if (message !== null) flash(message);
      });
      const pov = (count: number) => `${count} camera POV${count === 1 ? "" : "s"}`;
      if (deleted > 0) flash(`The 3D moment's ${pov(deleted)} went with it. Undo brings ${deleted === 1 ? "it" : "them"} back.`);
      else if (lost > 0) flash(`${pov(lost)} outside the 3D moment ${lost === 1 ? "was" : "were"} dropped. Undo brings ${lost === 1 ? "it" : "them"} back.`);
      else if (restored > 0) flash("The 3D moment's camera POVs are back.");
    };
    if (edit.settled) {
      sync();
      return;
    }
    // A change stream nobody sealed still syncs once it has been quiet for a moment.
    const timer = window.setTimeout(sync, 1500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangesKey, edit.settled, scene3d === null]);

  // ---------- 3D or footage inside a 3D moment ----------
  // Each moment remembers the person's pick; by default it shows the 3D once tracked, else the footage (an untracked 3D is an empty pitch).
  const [viewPicks, setViewPicks] = useState<Record<string, "3d" | "footage">>({});
  const viewRange = moment3d === undefined ? null : drawnRange(moment3dIndex);
  const tracked3d = viewRange !== null && slicesTick >= 0 && moments3d.isTracked(viewRange.from, viewRange.to);
  const momentView: "3d" | "footage" = moment3d === undefined ? "3d" : (viewPicks[rangeKey(moment3d)] ?? (tracked3d ? "3d" : "footage"));
  const footagePicked = now.inThree && momentView === "footage";

  // ---------- the 3D preview's camera ----------
  const angleT = moment3d === undefined ? null : round3(Math.min(moment3d.to, Math.max(moment3d.from, now.source)));
  const shotHere = moment3d === undefined || angleT === null ? undefined : povsOf(moment3dIndex).find((shot) => Math.abs(shot.t - angleT) < MIN_GAP);
  /** "Use this angle": the orbit camera becomes a custom POV at the playhead (replacing a POV already there), selected. */
  const useAngle = () => {
    const view = freeCamera.captured();
    const effect = moment3d;
    if (view === null || effect === undefined) return;
    const t = round3(Math.min(effect.to, Math.max(effect.from, clock.moment().source)));
    const placed = withCustomAngle(povsOf(moment3dIndex), t, view);
    void writePovs(moment3dIndex, placed.shots, { persist: true, select: placed.index }).then((message) => {
      if (message !== null) flash(message);
    });
  };

  // ---------- the ball (ticket scl-7rb.15): each 3D moment's ball corrections, on the footage and the Ball lane ----------
  /** A 3D moment's ball corrections (its scene entry's), in time order. */
  const ballOf = useCallback(
    (moment: number): MomentBall => {
      const effect = doc.time[moment];
      return momentBallOf(effect?.kind === "3d" ? sceneFor(scene3d, effect) : undefined);
    },
    [doc.time, scene3d],
  );
  /**
   * Writes a moment's ball as the person's: every clicked key's spot solved from its picture point first (as the 3D
   * draws it), then into the scene like the POVs (the preview at once; saved when `persist`). Answers why it did not
   * save, or null.
   */
  const writeBall = useCallback(
    (moment: number, ball: MomentBall, options: { persist: boolean; select?: Selection } = { persist: true }): Promise<string | null> => {
      const effect = doc.time[moment];
      const range = drawnRange(moment);
      if (effect?.kind !== "3d" || range === null) return Promise.resolve(null);
      const solved = moments3d.resolveBall(range.from, range.to, ball);
      const off = solved.ball.find((key) => key.at[0] < -20 || key.at[0] > 125 || key.at[1] < -20 || key.at[1] > 88);
      if (off !== undefined) return Promise.resolve(`The ball at ${formatTime(off.t)} would land off the pitch: click the ball itself, or line up the pitch first.`);
      if (options.select !== undefined) select(options.select);
      return updateScene((scene) => withMomentBall(scene, { from: effect.from, to: effect.to }, solved), options.persist);
    },
    [doc.time, drawnRange, moments3d, select, updateScene],
  );
  const reportBall = (message: string | null) => {
    if (message !== null) flash(message);
  };
  const ballMode = toolId === "ball" && moment3d !== undefined && now.inThree;
  /** The Ball tool's player pick: the next click on the footage names who has the ball over this stretch. */
  const [ballPick, setBallPick] = useState<{ moment: number; from: number; to: number } | null>(null);
  useEffect(() => {
    if (!ballMode) setBallPick(null);
  }, [ballMode]);
  /** A click on the ball on the footage at the playhead: a key there (moving the one already on this frame). */
  const ballClick = (image: Vec2) => {
    if (moment3d === undefined) {
      flash("Put the playhead inside a 3D moment to correct its ball.");
      return;
    }
    const range = drawnRange(moment3dIndex);
    // The key belongs to the frame on screen: the browser shows the frame starting at or before the playhead, so snap down to it.
    const fps = clip.quality.fps;
    const source = clock.moment().source;
    const shown = fps === null || fps <= 0 ? source : Math.floor(source * fps + 1e-6) / fps;
    const t = round3(Math.min(moment3d.to, Math.max(moment3d.from, shown)));
    if (range === null || moments3d.ballOverlay(range.from, range.to, t) === null) {
      flash("This frame has no pitch camera yet: track the moment (or line up the pitch) first.");
      return;
    }
    const placed = withKeyAt(ballOf(moment3dIndex), t, image, [0, 0]);
    void writeBall(moment3dIndex, placed.ball, { persist: true, select: { kind: "ball", moment: moment3dIndex, part: "key", index: placed.index } }).then(reportBall);
  };
  /** A key dragged on the footage to where the ball really is (saved when the drag ends). */
  const ballDrag = (index: number, image: Vec2, persist: boolean) => {
    if (moment3d === undefined) return;
    const ball = ballOf(moment3dIndex);
    const key = ball.ball[index];
    if (key === undefined) return;
    const keys = ball.ball.map((other, at) => (at === index ? { ...other, image: [Math.round(image[0] * 1e4) / 1e4, Math.round(image[1] * 1e4) / 1e4] as Vec2 } : other));
    void writeBall(moment3dIndex, { ...ball, ball: keys }, { persist, select: { kind: "ball", moment: moment3dIndex, part: "key", index } }).then(reportBall);
  };
  /** The player picked on the footage for the pending stretch: the ball sits at their feet there. */
  const ballPickPlayer = (track: number) => {
    const pick = ballPick;
    if (pick === null) return;
    setBallPick(null);
    const placed = withStretch(ballOf(pick.moment), { kind: "with", from: pick.from, to: pick.to, with: track });
    void writeBall(pick.moment, placed.ball, { persist: true, select: { kind: "ball", moment: pick.moment, part: "with", index: placed.index } }).then(reportBall);
  };
  const removeBall = (moment: number, part: BallPart, index: number) => {
    void writeBall(moment, withoutPart(ballOf(moment), part, index), { persist: true, select: null }).then(reportBall);
  };
  const ballRange = ballMode ? drawnRange(moment3dIndex) : null;
  const ballOverlay = ballRange === null ? null : moments3d.ballOverlay(ballRange.from, ballRange.to, now.source);
  const ballPeople = ballRange === null || ballPick === null ? [] : moments3d.ballPeople(ballRange.from, ballRange.to, now.source);

  const addCamera = () => {
    const current = cameraAt(doc, at);
    const key: CameraKeyframe = { t: at, x: round4(current.x), y: round4(current.y), w: round4(current.w), ease: "ease" };
    const camera = [...doc.camera.filter((other) => Math.abs(other.t - at) >= 0.02), key].sort((a, b) => a.t - b.t);
    change({ ...doc, camera }, { selection: { kind: "camera", index: camera.indexOf(key) } });
  };
  /**
   * A freeze at the playhead. Within a frame of a 3D moment's edge it sits
   * exactly on that edge: at its start the footage holds and the 3D fades
   * in on that instant, at its end the footage holds after the 3D. A hair
   * inside instead would hold the 3D play (shared/clip-scene3d.ts
   * `footageFreezesIn`), which is never what a press next to the edge means.
   */
  const addFreeze = () => {
    const frame = clock.frame;
    const edge = doc.time
      .flatMap((effect) => (effect.kind === "3d" ? [effect.from, effect.to] : []))
      .filter((t) => Math.abs(t - at) <= frame + 1e-6)
      .sort((a, b) => Math.abs(a - at) - Math.abs(b - at))[0];
    const time = [...doc.time, { kind: "freeze" as const, at: edge ?? at, hold: 2 }];
    change({ ...doc, time }, { selection: { kind: "time", index: time.length - 1 } });
  };
  const addSlow = () => {
    const to = round3(Math.min(duration, at + 2));
    const overlaps = doc.time.some((effect) => effect.kind === "slow" && effect.from < to && at < effect.to);
    if (overlaps || to - at < 0.1) {
      flash("A slow stretch is already playing here - move the playhead past it.");
      return;
    }
    setNotice(null);
    const time = [...doc.time, { kind: "slow" as const, from: at, to, rate: SLOW_RATES[0] }];
    change({ ...doc, time }, { selection: { kind: "time", index: time.length - 1 } });
  };
  /**
   * A 3D moment from the playhead (ticket scl-45d.4). On a freeze (its
   * block, or within a frame of its moment) it starts exactly at the
   * freeze: the footage holds with its drawings, then the 3D fades in on
   * that instant. Freezes never block it; it fills the gap up to 3 s before
   * the next slow stretch or 3D moment, or the clip's end.
   */
  const add3d = () => {
    const frame = clock.frame;
    const onFreeze = doc.time
      .flatMap((effect) => (effect.kind === "freeze" && Math.abs(effect.at - now.source) <= frame + 1e-6 ? [effect.at] : []))
      .sort((a, b) => Math.abs(a - now.source) - Math.abs(b - now.source))[0];
    const from = onFreeze ?? at;
    const clashing = doc.time.filter((effect): effect is Exclude<TimeEffect, Freeze> => effect.kind !== "freeze");
    const inside = clashing.some((effect) => from >= effect.from - 1e-6 && from < effect.to - 1e-6);
    const next = clashing.reduce((limit, effect) => (effect.from > from + 1e-6 ? Math.min(limit, effect.from) : limit), duration);
    const to = round3(Math.min(from + 3, next, duration, from + MOMENT3D_SECONDS[1]));
    if (inside || to - from < MOMENT3D_SECONDS[0] - 1e-6) {
      flash("No room for a 3D moment here: it needs at least 1 second clear of slow stretches and other 3D moments.");
      return;
    }
    setNotice(null);
    const time = [...doc.time, { kind: "3d" as const, from, to }];
    change({ ...doc, time }, { selection: { kind: "time", index: time.length - 1 } });
  };
  const addNote = () => {
    const notes = [...doc.notes, { t: at, text: "", tags: [] }];
    change({ ...doc, notes }, { selection: { kind: "note", index: notes.length - 1 } });
    setFocusText((value) => value + 1);
  };
  const remove = () => {
    if (selection === null) return;
    switch (selection.kind) {
      case "item":
        change({ ...doc, items: doc.items.filter((item) => item.id !== selection.id) }, { selection: null });
        return;
      case "camera":
        change({ ...doc, camera: doc.camera.filter((_, index) => index !== selection.index) }, { selection: null });
        return;
      case "time":
        change(removeTimeEffect(doc, selection.index, duration), { selection: null });
        return;
      case "note":
        change({ ...doc, notes: doc.notes.filter((_, index) => index !== selection.index) }, { selection: null });
        return;
      case "pitch":
        change(withoutCalibration(doc, selection.ref), { selection: null });
        return;
      case "pov":
        removePov(selection.moment, selection.index);
        return;
      case "ball":
        removeBall(selection.moment, selection.part, selection.index);
        return;
      case "ball-span":
        select(null);
        return;
    }
  };
  const setTrim = (edge: "start" | "end") => {
    const trim = edge === "start" ? { start: Math.min(at, doc.trim.end - 0.5), end: doc.trim.end } : { start: doc.trim.start, end: Math.max(at, doc.trim.start + 0.5) };
    change({ ...doc, trim: { start: round3(Math.max(0, trim.start)), end: round3(Math.min(duration, trim.end)) } });
  };
  const keyframeSelected = () => {
    if (selection?.kind !== "item") {
      flash("Select a drawing first, then press K to keyframe it.");
      return;
    }
    change(updateItem(doc, selection.id, (item) => addKeyframeAt(item, at)));
  };
  const duplicate = () => {
    if (selection?.kind !== "item") return;
    const item = doc.items.find((candidate) => candidate.id === selection.id);
    if (item === undefined) return;
    const copy = duplicateItem(doc, item);
    change({ ...doc, items: [...doc.items, copy] }, { selection: { kind: "item", id: copy.id } });
  };
  /** A rail swatch: the colour of the next drawing, and of the selected one. */
  const pickColor = (color: string) => {
    setNewStyle((current) => ({ ...current, color }));
    if (selection?.kind === "item") change(updateItem(doc, selection.id, (item) => ({ ...item, style: { ...item.style, color } })));
  };
  const pickDash = (dash: boolean) => {
    setNewStyle((current) => ({ ...current, dash }));
    if (selection?.kind === "item") change(updateItem(doc, selection.id, (item) => ({ ...item, style: { ...item.style, dash } })));
  };
  const seek = useCallback((source: number) => clock.seekSource(source), [clock]);
  const seekOutput = useCallback((output: number) => clock.seekOutput(output), [clock]);
  // A drawing placed on the footage inside a 3D moment: back to Select, so the 3D shows again with it on the grass.
  const onPlaced = useCallback(() => {
    if (clock.moment().three !== undefined) setToolId("select");
  }, [clock]);
  const footageIn3d = now.inThree && (footagePicked || ballMode || (!now.playing && (tool.gesture !== "none" || selection?.kind === "camera" || selection?.kind === "pitch")));
  const stageFlag = now.outside
    ? "Outside the trim · not in the edited video"
    : ballMode
      ? ballPick !== null
        ? `Click the player who has the ball from ${formatTime(ballPick.from)} to ${formatTime(ballPick.to)} · Esc cancels`
        : ballOverlay === null
          ? `Ball at ${formatTime(now.source)}: this frame has no pitch camera yet · track this moment (Inspector) first`
          : `Ball at ${formatTime(now.source)} · white ring: the 3D ball${ballOverlay.now === null ? " (none here)" : ballOverlay.now.height >= 0.05 ? ` ${ballOverlay.now.height.toFixed(1)} m up` : ""} · click the real ball for a key`
    : footagePicked
      ? tool.gesture !== "none"
        ? `Drawing on the footage at ${formatTime(now.source)}`
        : tracked3d
          ? `The footage at ${formatTime(now.source)} · the edited video shows the 3D here`
          : `Not tracked yet: showing the footage at ${formatTime(now.source)} · track this moment (Inspector) to see it in 3D`
      : footageIn3d
      ? tool.gesture !== "none"
        ? `Drawing on the footage at ${formatTime(now.source)} · the 3D shows again once it is placed`
        : `Editing on the footage at ${formatTime(now.source)} · deselect to see the 3D`
      : null;

  // ---------- keyboard ----------
  const keys = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keys.current = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && isTyping(event.target)) {
      (event.target as HTMLElement).blur();
      return;
    }
    if (isTyping(event.target)) return;
    // A focused slider takes its own arrow keys (they would also step the playhead).
    if (event.target instanceof HTMLInputElement && event.target.type === "range" && event.key.startsWith("Arrow")) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (mod) {
      if (key === "z") event.shiftKey ? redo() : undo();
      else if (key === "y") redo();
      else if (key === "d") duplicate();
      else return;
      event.preventDefault();
      return;
    }
    if (event.altKey) return;
    switch (event.key) {
      case " ":
        clock.toggle();
        break;
      case "ArrowLeft":
        clock.step(event.shiftKey ? -Math.round(clip.quality.fps ?? 30) : -1);
        break;
      case "ArrowRight":
        clock.step(event.shiftKey ? Math.round(clip.quality.fps ?? 30) : 1);
        break;
      case "Delete":
      case "Backspace":
        remove();
        break;
      case "Escape":
        if (ballPick !== null) setBallPick(null);
        else if (selection !== null) select(null);
        else setToolId("select");
        break;
      default: {
        const toolHit = TOOLS.find((candidate) => candidate.key === key);
        if (toolHit !== undefined) setToolId(toolHit.id);
        else if (key === "k") keyframeSelected();
        else if (key === "c") addCamera();
        else if (key === "f") addFreeze();
        else if (key === "w") addSlow();
        else if (key === "3") add3d();
        else if (key === "n") addNote();
        else if (key === "i") setTrim("start");
        else if (key === "o") setTrim("end");
        else return;
      }
    }
    event.preventDefault();
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => keys.current(event);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const saveLabel =
    save.status === "saved" ? "Saved" : save.status === "saving" ? "Saving..." : save.status === "pending" ? "Unsaved changes" : (save.message ?? "Not saved");

  return (
    <div className="ce">
      <header className="ce-head">
        <button type="button" className="ce-back" onClick={() => navigate(browsePath({ kind: "clips" }))}>
          <Icon name="chevron-left" size={16} />
          Clips
        </button>
        <div className="ce-title">
          <h1>{clipTitle(clip)}</h1>
          <p>{[clip.match.competition.name, clip.match.minute, `${Math.round(duration)}s clip`].filter((part) => part !== null && part !== "").join(" · ")}</p>
        </div>
        <span className={`ce-save is-${save.status}`} role="status" aria-live="polite">
          {save.status === "saved" ? <Icon name="check" size={14} /> : null}
          {saveLabel}
        </span>
        <span className="ce-history">
          <button type="button" className="ce-icon-button" onClick={undo} disabled={!edit.canUndo} title="Undo (⌘Z)" aria-label="Undo">
            ↶
          </button>
          <button type="button" className="ce-icon-button" onClick={redo} disabled={!edit.canRedo} title="Redo (⇧⌘Z)" aria-label="Redo">
            ↷
          </button>
        </span>
        <RenderControl clipId={clip.id} flush={flush} savedTick={savedTick} />
      </header>

      <nav className="ce-rail" aria-label="Drawing tools">
        {TOOLS.map((candidate) => (
          <button
            key={candidate.id}
            type="button"
            className={`ce-tool${candidate.id === toolId ? " is-on" : ""}`}
            aria-pressed={candidate.id === toolId}
            title={`${candidate.label} (${candidate.key.toUpperCase()})`}
            aria-label={candidate.label}
            onClick={() => setToolId(candidate.id)}
          >
            <ToolGlyph id={candidate.id} />
          </button>
        ))}
      </nav>

      <main className="ce-main">
        <div className="ce-stage-wrap" ref={wrapRef}>
          <Stage
            doc={doc}
            timeline={timeline}
            clock={clock}
            playing={now.playing}
            now={now.source}
            inThree={now.inThree}
            duration={duration}
            size={size}
            src={clipVideoUrl(clip.id)}
            tool={tool}
            newStyle={newStyle}
            selection={selection}
            change={change}
            select={select}
            seal={seal}
            onPlacedText={() => setFocusText((value) => value + 1)}
            onPlaced={onPlaced}
            videoRef={attachVideo}
            moments3d={moments3d}
            clipSize={clipSize}
            calibrationUi={calibrationUi}
            setCalibrationUi={setCalibrationUi}
            freeCamera={freeCamera}
            footage={footagePicked || ballMode}
            ball={
              ballMode
                ? {
                    overlay: ballOverlay,
                    people: ballPeople,
                    picking: ballPick !== null,
                    selectedKey: selection?.kind === "ball" && selection.part === "key" && selection.moment === moment3dIndex ? selection.index : null,
                    click: ballClick,
                    drag: ballDrag,
                    pick: ballPickPlayer,
                    open: (index) => select({ kind: "ball", moment: moment3dIndex, part: "key", index }),
                  }
                : null
            }
          />
          {stageFlag !== null ? <span className="ce-stage-flag">{stageFlag}</span> : null}
          {now.inThree && moment3d !== undefined ? (
            <div className="ce-orbit-bar" role="toolbar" aria-label="3D moment view">
              <span className="ce-view-switch" role="radiogroup" aria-label="Show">
                {(["3d", "footage"] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={momentView === value}
                    className={momentView === value ? "is-on" : undefined}
                    onClick={() => {
                      setViewPicks((current) => ({ ...current, [rangeKey(moment3d)]: value }));
                      if (value === "footage") freeCamera.stop();
                    }}
                    title={value === "3d" ? "Show the 3D replay, as the edited video plays it" : "Show the clip's own footage at this instant"}
                  >
                    {value === "3d" ? "3D" : "Footage"}
                  </button>
                ))}
              </span>
              {footageIn3d ? null : (
                <>
                  <span className="ce-orbit-divider" aria-hidden />
                  <button
                    type="button"
                    className={orbitOn ? "is-on" : undefined}
                    aria-pressed={orbitOn}
                    onClick={() => (orbitOn ? freeCamera.stop() : freeCamera.start())}
                    title="Set the 3D camera by hand: drag to turn round, Shift-drag to pan, scroll or pinch to zoom (Alt + arrows, Alt + Shift + arrows, Alt + - / =)"
                  >
                    <Icon name="orbit" size={14} /> Orbit
                  </button>
                  {orbitOn ? (
                    <>
                      <button type="button" onClick={() => freeCamera.reset()} title="Back to the 3D's own camera at the playhead">
                        Reset
                      </button>
                      <button
                        type="button"
                        className="is-primary"
                        onClick={useAngle}
                        title={
                          shotHere === undefined
                            ? "Add a camera POV at the playhead that holds exactly this view"
                            : shotHere.shot === "custom"
                              ? "Store this view as the custom angle of the POV at the playhead"
                              : "Turn the POV at the playhead into exactly this view"
                        }
                      >
                        {shotHere?.shot === "custom" ? "Update angle" : "Use this angle"}
                      </button>
                      <span className="ce-orbit-hint">Drag to turn · Shift-drag to pan · scroll to zoom</span>
                    </>
                  ) : null}
                </>
              )}
            </div>
          ) : null}
          {notice !== null ? (
            <span className="ce-notice" role="status">
              {notice}
            </span>
          ) : null}
        </div>
        <div className="ce-transport">
          <button type="button" className="ce-icon-button" onClick={() => clock.step(-1)} title="Back one frame (←)" aria-label="Back one frame">
            <Icon name="chevron-left" size={16} />
          </button>
          <button type="button" className="ce-play" onClick={() => clock.toggle()} aria-label={now.playing ? "Pause" : "Play"} title="Play or pause (Space)">
            <Icon name={now.playing ? "pause" : "play"} size={18} />
          </button>
          <button type="button" className="ce-icon-button" onClick={() => clock.step(1)} title="Forward one frame (→)" aria-label="Forward one frame">
            <Icon name="chevron-right" size={16} />
          </button>
          <span className="ce-clock" title="Edited video time / its length · the clip's own (source) time">
            {now.outside ? <>--:--.-</> : formatTime(now.output)} <span>/ {formatTime(timeline.duration)} edited</span>
            <span className="ce-clock-source"> · source {formatTime(now.shown)}</span>
          </span>
          <span className="ce-transport-style" aria-label="Colour and line of new drawings (and of the selected one)">
            <Swatches value={newStyle.color} onChange={pickColor} />
            <button
              type="button"
              className={`ce-dash${newStyle.dash ? " is-on" : ""}`}
              onClick={() => pickDash(!newStyle.dash)}
              title={newStyle.dash ? "Dashed: a run (click for solid)" : "Solid: a pass (click for dashed)"}
              aria-label={newStyle.dash ? "Dashed line" : "Solid line"}
            >
              <svg width="22" height="8" viewBox="0 0 22 8" aria-hidden>
                <path d="M1 4h20" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeDasharray={newStyle.dash ? "4 4" : undefined} />
              </svg>
            </button>
          </span>
          <span className="ce-transport-hint">{tool.hint}</span>
        </div>
      </main>

      <aside className="ce-inspector">
        <Inspector
          doc={doc}
          selection={selection}
          now={at}
          duration={duration}
          outputDuration={timeline.duration}
          tool={tool}
          focusText={focusText}
          change={change}
          select={select}
          seal={seal}
          seek={seek}
          actions={{ addCamera, addFreeze, addSlow, add3d, addNote, remove }}
          clipId={clip.id}
          scene={scene3d}
          moments3d={moments3d}
          onTracked={onTracked}
          onDirected={onDirected}
          styleMoment={styleMoment}
          aspect={clipSize.width / clipSize.height}
          calibrationUi={calibrationUi}
          setCalibrationUi={setCalibrationUi}
          freeCamera={freeCamera}
          povs={{ of: povsOf, range: drawnRange, write: writePovs, open: openPov, add: addPov, remove: removePov }}
          ball={{
            of: ballOf,
            range: drawnRange,
            write: writeBall,
            remove: removeBall,
            pick: (pending) => {
              setBallPick(pending);
              if (pending !== null) {
                setToolId("ball");
                if (clock.moment().source < pending.from - 1e-6 || clock.moment().source > pending.to + 1e-6) clock.seekSource(pending.from);
              }
            },
            picking: ballPick,
            ballTool: toolId === "ball",
            useBallTool: () => setToolId("ball"),
          }}
        />
      </aside>

      <section className="ce-timeline-wrap" aria-label="Timeline">
        <Timeline
          doc={doc}
          duration={duration}
          now={now.shown}
          output={now.output}
          outside={now.outside}
          playing={now.playing}
          timeline={timeline}
          selection={selection}
          change={change}
          select={select}
          seal={seal}
          seek={seek}
          seekOutput={seekOutput}
          scene={scene3d}
          onPovOpen={openPov}
          onPovMove={(moment, shots, index, persist) => {
            void writePovs(moment, shots, { persist, select: index }).then((message) => {
              if (message !== null) flash(message);
            });
          }}
          onPovAdd={addPov}
          ballOf={ballOf}
          onBallOpen={(moment, part, index) => {
            select({ kind: "ball", moment, part, index });
            const ball = ballOf(moment);
            const t = part === "key" ? ball.ball[index]?.t : part === "with" ? ball.ballWith[index]?.from : ball.ballAir[index]?.from;
            if (t !== undefined) clock.seekSource(t);
          }}
          onBallSpan={(moment, from, to) => select({ kind: "ball-span", moment, from, to })}
        />
      </section>
    </div>
  );
};
