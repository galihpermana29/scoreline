import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { groundTarget, orbitAngleOf, poseFromOrbit, type Orbit } from "../../shared/clip-camera3d";
import type { Scene3d } from "../../shared/clip-scene3d";
import { buildTimeline, momentAtOutput } from "../../shared/clip-timeline";
import { fetchClipEdit } from "../api/clipEdit";
import { clipTitle, fetchPlan, listClips } from "../api/clips";
import type { ClipPlan } from "../../shared/clip-plan";
import { fetchGrass, fetchScene3d, fetchTrackingSlice } from "../api/scene3d";
import { Icon } from "../components/icons";
import { Notice } from "../components/ui";
import { browsePath, navigate } from "../lib/router";
import { useAsync } from "../lib/useAsync";
import { Moments3d } from "../scene3d/runtime";
import { ensureSceneFont, formatClock, Scene3dView } from "../scene3d/view";
import { ensurePlayerModel } from "../scene3d/players";

/**
 * `/clips/<id>/3d`: the 3D moments of one clip on their own, for checking a
 * scene entry or a tracking (ticket scl-99s.2). Each 3D moment of the clip
 * edit can be scrubbed or played through its whole output - fades,
 * flights, play, freezes and replays - with the same drawing the editor
 * preview and the render use; "Free camera" swaps the moment's camera for
 * one the pointer orbits (drag to turn, Shift-drag to raise, wheel to zoom).
 * The inset stays black here: this view has no footage. Desktop only.
 */

type Loaded = { title: string; width: number; height: number; fps: number; channel: string; edit: Awaited<ReturnType<typeof fetchClipEdit>>; scene: Scene3d; plan: ClipPlan };

export const Clip3dScreen = ({ id, phone, tv }: { id: string; phone: boolean; tv: boolean }) => {
  const desktop = !phone && !tv;
  const back = { label: "Back to the editor", onClick: () => navigate(browsePath({ kind: "clip-edit", id })) };
  const { state, reload } = useAsync(`clip-3d:${id}:${desktop ? "load" : "skip"}`, async (): Promise<Loaded | null> => {
    if (!desktop) return null;
    const [listing, edit, scene, plan] = await Promise.all([listClips(), fetchClipEdit(id), fetchScene3d(id), fetchPlan(id)]);
    const clip = listing.clips.find((candidate) => candidate.id === id);
    if (clip === undefined) throw new Error("This clip is no longer in the library.");
    return {
      title: clipTitle(clip),
      width: clip.quality.width ?? 1280,
      height: clip.quality.height ?? 720,
      fps: clip.quality.fps ?? 30,
      channel: clip.channel.label ?? "clip",
      edit,
      scene,
      plan,
    };
  });
  if (!desktop)
    return (
      <div className="screen screen-padded">
        <Notice icon="🖥️" title="The 3D viewer needs a computer" body="Open this clip's 3D moments on a computer." action={back} />
      </div>
    );
  if (state.status === "loading" || (state.status === "ready" && state.data === null)) return <div className="screen ce-screen ce-loading" aria-busy="true" />;
  if (state.status === "error")
    return (
      <div className="screen screen-padded">
        <Notice icon="🎞️" title="Couldn't open the 3D viewer" body={state.message} action={{ label: "Try Again", onClick: reload }} />
      </div>
    );
  return (
    <div className="screen ce-screen">
      <Viewer id={id} loaded={state.data!} />
    </div>
  );
};

const Viewer = ({ id, loaded }: { id: string; loaded: Loaded }) => {
  const timeline = useMemo(() => buildTimeline(loaded.edit, loaded.scene, loaded.plan.cameras), [loaded]);
  const pieces = timeline.pieces.flatMap((piece) => (piece.kind === "3d" ? [piece] : []));
  const [index, setIndex] = useState(0);
  const piece = pieces[Math.min(index, pieces.length - 1)];
  const [local, setLocal] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [free, setFree] = useState<Orbit | null>(null);
  const [tracked, setTracked] = useState<"loading" | "yes" | "no">("loading");
  const holderRef = useRef<HTMLDivElement>(null);
  const [moments] = useState(() => new Moments3d({ width: loaded.width, height: loaded.height, fps: loaded.fps, insetLabel: `Original · ${loaded.channel}` }));
  const [view, setView] = useState<Scene3dView | null>(null);
  const [fontReady, setFontReady] = useState(false);
  const [rigReady, setRigReady] = useState(false);
  const [sliceTick, setSliceTick] = useState(0);

  useEffect(() => {
    moments.setDocs(loaded.edit, loaded.scene, timeline);
  }, [moments, loaded, timeline]);
  useEffect(() => {
    void ensureSceneFont().then(() => setFontReady(true));
    // The rig loads once; redraw when it lands so the stick figures give way to the solid players.
    ensurePlayerModel().then(() => setRigReady(true), () => undefined);
    const created = new Scene3dView(loaded.width, loaded.height);
    holderRef.current?.replaceChildren(created.canvas);
    setView(created);
    return () => created.dispose();
  }, [loaded.width, loaded.height]);
  useEffect(() => {
    if (piece === undefined) return;
    let cancelled = false;
    setTracked("loading");
    fetchTrackingSlice(id, piece.from, piece.to).then(
      (tracking) => {
        if (cancelled) return;
        moments.setTracking(piece.from, piece.to, tracking);
        setTracked(tracking === null ? "no" : "yes");
        setSliceTick((value) => value + 1);
      },
      () => setTracked("no"),
    );
    fetchGrass(id, piece.from, piece.to).then(
      (grass) => {
        if (cancelled) return;
        moments.setGrass(piece.from, piece.to, grass);
        setSliceTick((value) => value + 1);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [id, piece?.from, piece?.to, moments]);

  // Playing advances the moment's output on the wall clock.
  useEffect(() => {
    if (!playing || piece === undefined) return;
    let frame = 0;
    let last = performance.now();
    const loop = (now: number) => {
      const step = (now - last) / 1000;
      last = now;
      setLocal((current) => {
        const next = current + step;
        if (next >= piece.beats.duration) {
          setPlaying(false);
          return piece.beats.duration;
        }
        return next;
      });
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [playing, piece]);

  const sceneState = useMemo(() => {
    if (piece === undefined) return null;
    // A millisecond in: the moment's very first instant is also the end of the
    // footage before it, which momentAtOutput answers with that footage (no 3D).
    const moment = momentAtOutput(timeline, piece.outFrom + Math.min(Math.max(local, 1e-3), piece.beats.duration - 1e-3));
    return moments.stateAt(moment);
  }, [piece, local, timeline, moments, sliceTick]);

  useEffect(() => {
    if (view === null || sceneState === null) return;
    // This page has no footage to show in the inset, so it leaves the inset out
    // instead of drawing an empty black box.
    const state = { ...sceneState, inset: { ...sceneState.inset, show: false } };
    view.render(free === null ? state : { ...state, pose: poseFromOrbit(free), effect: null }, null);
  }, [view, sceneState, free, fontReady, rigReady]);

  // Free camera: starts where the moment's camera is.
  const startFree = () => {
    if (sceneState === null) return;
    const target = groundTarget(sceneState.pose) ?? [52.5, 34];
    const [x, , z] = sceneState.pose.position;
    const ground: [number, number] = [x + 52.5, z + 34];
    setFree({ target, distance: Math.max(8, Math.hypot(ground[0] - target[0], ground[1] - target[1])), height: Math.max(2, sceneState.pose.position[1]), angle: orbitAngleOf(sceneState.pose.position, target) });
  };
  const drag = useRef<{ x: number; y: number; orbit: Orbit; shift: boolean } | null>(null);
  const onDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (free === null) return;
    drag.current = { x: event.clientX, y: event.clientY, orbit: free, shift: event.shiftKey };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (current === null) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    setFree(
      current.shift
        ? { ...current.orbit, height: Math.max(1, current.orbit.height - dy * 0.1) }
        : { ...current.orbit, angle: current.orbit.angle - dx * 0.3, height: Math.max(1, current.orbit.height + dy * 0.08) },
    );
  };
  const onUp = () => {
    drag.current = null;
  };
  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (free === null) return;
    setFree({ ...free, distance: Math.min(140, Math.max(4, free.distance * Math.exp(event.deltaY * 0.001))) });
  };

  if (piece === undefined)
    return (
      <div className="screen-padded">
        <Notice
          icon="🧊"
          title={loaded.plan.moments.length > 0 ? "Nothing plays in 3D yet" : "No 3D moment in this clip edit"}
          body={
            loaded.plan.moments.length > 0
              ? "This clip's 3D moments play as footage until they are tracked with a pitch calibration. The editor's Render dialog lists what each one needs."
              : "Mark a 3D moment in the editor (the 3 key, or 3D moment under Add at the playhead), then open this viewer again."
          }
          action={{ label: "Back to the editor", onClick: () => navigate(browsePath({ kind: "clip-edit", id })) }}
        />
      </div>
    );

  const at = sceneState === null ? undefined : momentAtOutput(timeline, piece.outFrom + Math.min(Math.max(local, 1e-3), piece.beats.duration - 1e-3)).three?.at;
  return (
    <div className="c3d">
      <header className="c3d-head">
        <button type="button" className="ce-back" onClick={() => navigate(browsePath({ kind: "clip-edit", id }))}>
          Editor
        </button>
        <h1>{loaded.title} · 3D</h1>
        <span className="ce-segmented" role="radiogroup" aria-label="3D moment">
          {pieces.map((candidate, candidateIndex) => (
            <button
              key={candidate.index}
              type="button"
              role="radio"
              aria-checked={candidate === piece}
              className={candidate === piece ? "is-on" : ""}
              onClick={() => {
                setIndex(candidateIndex);
                setLocal(0);
                setPlaying(false);
              }}
            >
              {formatClock(candidate.from)} to {formatClock(candidate.to)}
            </button>
          ))}
        </span>
      </header>
      <div className={`c3d-stage${free !== null ? " is-free" : ""}`} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onWheel={onWheel}>
        <div ref={holderRef} className="c3d-canvas" style={{ ["--aspect" as string]: loaded.width / loaded.height }} />
      </div>
      <footer className="c3d-controls">
        <button type="button" className="ce-play" onClick={() => setPlaying((value) => (local >= piece.beats.duration ? (setLocal(0), true) : !value))} aria-label={playing ? "Pause" : "Play"}>
          {playing ? <Icon name="pause" size={16} /> : <Icon name="play" size={16} />}
        </button>
        <input
          type="range"
          min={0}
          max={piece.beats.duration}
          step={0.001}
          value={local}
          onChange={(event) => {
            setPlaying(false);
            setLocal(Number(event.target.value));
          }}
          aria-label="Moment time"
        />
        <span className="c3d-readout">
          {local.toFixed(2)}s / {piece.beats.duration.toFixed(2)}s · {at?.beat.kind ?? ""} · scene {at !== undefined ? formatClock(at.scene) : ""}
        </span>
        <span className="c3d-readout">{tracked === "loading" ? "Loading tracking..." : tracked === "yes" ? "Tracked" : "Not tracked: pitch only"}</span>
        <button type="button" className="ce-mini" onClick={() => (free === null ? startFree() : setFree(null))}>
          {free === null ? "Free camera" : "Moment camera"}
        </button>
      </footer>
    </div>
  );
};
