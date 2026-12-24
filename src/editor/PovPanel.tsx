import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { round3 } from "../../shared/clip-edit";
import {
  DEFAULT_ORBIT_DEGREES,
  DEFAULT_ORBIT_SECONDS,
  GOALS,
  SHOT_NAMES,
  SHOT_TRANSITIONS,
  type CameraShot,
  type MomentScene,
  type ShotName,
  type ShotTarget,
  type ShotTransition,
  type ShotView,
} from "../../shared/clip-scene3d";
import type { FreeCamera } from "./freeCamera";
import type { Moments3d } from "../scene3d/runtime";
import { ensurePlayerModel } from "../scene3d/players";
import { ensureSceneFont, Scene3dView } from "../scene3d/view";
import { freeTime, withCustomAngle, type Range } from "./povs";
import { PovCone, viewOfPose } from "./PovCone";

/**
 * One camera POV of a 3D moment (ticket scl-7rb.14; the shots of tickets
 * scl-7rb.11 and .12): the panel the Inspector shows when a POV marker on
 * the timeline's Camera POV lane is selected. On top, the POV from above -
 * the pitch, the players where they are when its camera has arrived, and
 * the camera with its view cone (PovCone): dragging the cone turns the POV
 * into a `custom` shot holding exactly that camera, and hovering a framing
 * in the shot grid draws where that shot would stand. Then the framing
 * (live thumbnails of the moment), its target, its move and seconds, and
 * its time. Every change is written into the moment's scene entry (marked
 * as the person's, so the director agent keeps it) and the preview follows
 * at once.
 */

export const SHOT_LABELS: Record<ShotName, string> = {
  "broadcast-hold": "Broadcast",
  "push-in": "Push in",
  "tactical-high": "Tactical high",
  "behind-goal": "Behind goal",
  "player-level": "Player level",
  "pull-back": "Pull back",
  "behind-player": "Behind player",
  follow: "Follow",
  orbit: "Orbit",
  "side-on": "Side-on",
  "top-down": "Top-down",
  reverse: "Reverse",
  custom: "Custom angle",
};

const SHOT_HELP: Record<ShotName, string> = {
  "broadcast-hold": "Exactly what the footage showed at this instant.",
  "push-in": "Close and low on the target, from the broadcast side.",
  "tactical-high": "High above, looking steeply down at the teams' shape.",
  "behind-goal": "Behind a goal, looking up the pitch at the target.",
  "player-level": "At eye height beside the target.",
  "pull-back": "Wide again, from the broadcast side.",
  "behind-player": "Over the target's shoulder, low, looking where they are going; follows them.",
  follow: "Keeps a moving target framed from the side the camera is on.",
  orbit: "Circles the target (best on a freeze).",
  "side-on": "Level with the target, square to the touchline: offside lines and back-line shape.",
  "top-down": "Straight above the target: a tactics-board view.",
  reverse: "The mirror of the broadcast angle, from the far touchline.",
  custom: "An angle you set by hand in the 3D preview: the camera holds exactly that view.",
};

/** The shots a person picks from the grid: a custom angle is made in the 3D preview instead ("Use this angle"). */
const PICKABLE = SHOT_NAMES.filter((name) => name !== "custom");

const TRANSITION_LABELS: Record<ShotTransition, string> = { fly: "Fly", whip: "Whip", "zoom-blur": "Zoom blur", cut: "Cut", dissolve: "Dissolve" };

/** A target as the select's value. */
const targetKey = (target: ShotTarget | undefined): string => {
  if (target === undefined) return "";
  if ("ball" in target) return "ball";
  if ("drawing" in target) return `drawing:${target.drawing}`;
  if ("point" in target) return `point:${target.point.join(",")}`;
  return target.at === undefined ? `track:${target.track}` : `track:${target.track}@${target.at}`;
};

const targetOf = (key: string): ShotTarget | undefined => {
  if (key === "") return undefined;
  if (key === "ball") return { ball: true };
  if (key.startsWith("drawing:")) return { drawing: key.slice("drawing:".length) };
  if (key.startsWith("point:")) {
    const [x, y] = key.slice("point:".length).split(",").map(Number);
    return { point: [x ?? 52.5, y ?? 34] };
  }
  const [track, at] = key.slice("track:".length).split("@");
  return at === undefined ? { track: Number(track) } : { track: Number(track), at: Number(at) };
};

/** A shot with one field set or cleared, keeping only the fields its kind uses. */
export const withField = (shot: CameraShot, field: Partial<CameraShot>): CameraShot => {
  const next: CameraShot = { ...shot, ...field };
  for (const key of Object.keys(next) as (keyof CameraShot)[]) if (next[key] === undefined) delete next[key];
  if (next.shot === "broadcast-hold" || next.shot === "custom") delete next.target;
  if (next.shot !== "custom") delete next.view;
  if (next.shot !== "behind-goal") delete next.goal;
  if (next.shot !== "orbit") delete next.degrees;
  if (next.duration !== undefined) next.duration = Math.min(next.shot === "orbit" ? 20 : 5, Math.max(next.shot === "orbit" ? 0.5 : 0.2, next.duration));
  return next;
};

const THUMB_W = 192;
const THUMB_H = 108;
let thumbView: Scene3dView | null = null;

/** Live thumbnails of every shot framing one target at one time, drawn with the preview's own 3D view code. */
const useThumbs = (moments3d: Moments3d, from: number, to: number, base: CameraShot | null, aspect: number): Partial<Record<ShotName, string>> => {
  const [thumbs, setThumbs] = useState<Partial<Record<ShotName, string>>>({});
  const key = base === null ? "" : JSON.stringify([from, to, base.t, base.target ?? null, base.goal ?? null, base.degrees ?? null, base.view ?? null]);
  useEffect(() => {
    if (base === null) return;
    let cancelled = false;
    const height = THUMB_H;
    const width = Math.round(height * aspect) || THUMB_W;
    const timer = window.setTimeout(() => {
      const next: Partial<Record<ShotName, string>> = {};
      thumbView ??= new Scene3dView(width, height);
      thumbView.resize(width, height);
      for (const name of base.shot === "custom" ? [...PICKABLE, "custom" as const] : PICKABLE) {
        if (cancelled) return;
        const state = moments3d.shotStill(from, to, withField(base, { shot: name }));
        if (state === null) continue;
        thumbView.render(state);
        next[name] = thumbView.canvas.toDataURL("image/jpeg", 0.75);
      }
      if (!cancelled) setThumbs(next);
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moments3d, key, aspect]);
  return thumbs;
};

const MONITOR_WIDTH = 480;

/**
 * The POV panel's live camera monitor: the moment as this POV's camera
 * shows it at the instant the camera has arrived (or the POV's own time
 * before any move), drawn at 480 px with the same 3D view the render uses.
 * It follows every cone or Height change; the editor's main preview is
 * only part of the layout, so this is the surface to compose the shot on.
 */
const PovMonitor = ({
  moments3d,
  from,
  to,
  shot,
  aspect,
  view,
}: {
  moments3d: Moments3d;
  from: number;
  to: number;
  shot: CameraShot;
  aspect: number;
  /** The camera as a custom view (for the readout), when the POV has one. */
  view: ShotView | null;
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const viewRef = useRef<Scene3dView | null>(null);
  const [ready, setReady] = useState(false);
  const ratio = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9;
  const height = Math.max(1, Math.round(MONITOR_WIDTH / ratio));
  useEffect(() => {
    let cancelled = false;
    // One extra draw once the rig and the clip font are in, so the first frame is never stick figures or fallback text.
    void Promise.all([ensurePlayerModel(), ensureSceneFont()]).then(
      () => {
        if (!cancelled) setReady(true);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    if (viewRef.current === null) viewRef.current = new Scene3dView(MONITOR_WIDTH, height, canvas);
    else viewRef.current.resize(MONITOR_WIDTH, height);
    const state = moments3d.povStill(from, to, shot);
    if (state !== null) viewRef.current.render(state);
  }, [moments3d, from, to, shot, aspect, height, ready]);
  useEffect(
    () => () => {
      viewRef.current?.dispose();
      viewRef.current = null;
    },
    [],
  );
  const readout =
    view === null
      ? null
      : `${view.height < 10 ? view.height.toFixed(1) : Math.round(view.height)} m up · ${Math.round(Math.hypot(view.distance, view.height))} m · ${Math.round(view.fov)}°`;
  return (
    <div className="ce-pov-monitor">
      <div className="ce-pov-monitor-frame">
        <canvas
          ref={canvasRef}
          className="ce-pov-monitor-canvas"
          width={MONITOR_WIDTH}
          height={height}
          role="img"
          aria-label={`Live view through the ${SHOT_LABELS[shot.shot].toLowerCase()} camera`}
        />
        <svg className="ce-pov-monitor-grid" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
          <path d="M33.333 0V100M66.667 0V100M0 33.333H100V66.667H0" />
          <path className="is-cross" d="M48.75 50H51.25M50 48.75V51.25" />
        </svg>
        <span className="ce-pov-monitor-badge">Live camera</span>
        {readout !== null ? <span className="ce-pov-monitor-readout">{readout}</span> : null}
      </div>
    </div>
  );
};


export const PovPanel = ({
  range,
  shots,
  index,
  entry,
  moments3d,
  aspect,
  write,
  open,
  seek,
  align,
  freeCamera,
}: {
  /** The 3D moment as the 3D draws it (its range inside the trim). */
  range: Range;
  /** The moment's POVs in time order. */
  shots: CameraShot[];
  /** The selected POV. */
  index: number;
  entry: MomentScene | undefined;
  moments3d: Moments3d;
  aspect: number;
  /** Writes the moment's POVs: the preview takes them at once, `persist` saves them; `select` is the POV to keep selected. */
  write: (shots: CameraShot[], options: { persist: boolean; select: number }) => Promise<string | null>;
  /** Selects a POV and puts the playhead where its camera has arrived. */
  open: (index: number) => void;
  seek: (source: number) => void;
  /** Puts the playhead where this POV's camera has arrived (before a cone or Height drag makes the main preview show it). */
  align: () => void;
  /** The 3D preview's orbit mode: a custom POV re-opens its angle there and re-captures it. */
  freeCamera: FreeCamera;
}) => {
  const shot = shots[index]!;
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState<ShotName | null>(null);
  const orbitVersion = useSyncExternalStore(freeCamera.subscribe, freeCamera.snapshot);
  const orbitOn = orbitVersion >= 0 && freeCamera.on;
  const targets = useMemo(() => moments3d.shotTargets(range.from, range.to), [moments3d, range.from, range.to, entry]);
  const monitorAspect = moments3d.previewAspect(range.from, range.to);
  const thumbs = useThumbs(moments3d, range.from, range.to, shot, aspect);
  const plan = moments3d.povPlan(range.from, range.to, shot);
  const view = shot.shot === "custom" && shot.view !== undefined ? shot.view : plan === null ? null : viewOfPose(plan.pose);
  const ghostPlan = hover === null || hover === shot.shot ? null : moments3d.povPlan(range.from, range.to, withField(shot, { shot: hover }));
  const ghost = ghostPlan === null ? null : viewOfPose(ghostPlan.pose);

  const save = (next: CameraShot[], select: number, persist = true) => {
    setError(null);
    void write(next, { persist, select }).then((message) => {
      if (persist) setError(message);
    });
  };
  const change = (field: Partial<CameraShot>) => save(shots.map((candidate, at) => (at === index ? withField(candidate, field) : candidate)), index);

  // A cone gesture: live steps preview (one per animation frame), its end saves.
  const pending = useRef<{ view: ShotView; frame: number } | null>(null);
  useEffect(() => () => window.cancelAnimationFrame(pending.current?.frame ?? 0), []);
  const coneChange = (next: ShotView, done: boolean) => {
    const placed = withCustomAngle(shots, shot.t, next);
    if (done) {
      window.cancelAnimationFrame(pending.current?.frame ?? 0);
      pending.current = null;
      save(placed.shots, placed.index);
      return;
    }
    if (pending.current !== null) {
      pending.current.view = next;
      return;
    }
    pending.current = {
      view: next,
      frame: window.requestAnimationFrame(() => {
        const latest = pending.current;
        pending.current = null;
        if (latest === null) return;
        const step = withCustomAngle(shots, shot.t, latest.view);
        save(step.shots, step.index, false);
      }),
    };
  };

  const targetName = (target: ShotTarget | undefined): string => {
    if (target === undefined) return "the players' middle";
    if ("ball" in target) return "the ball";
    if ("drawing" in target) return `shape ${target.drawing}`;
    if ("point" in target) return `point ${target.point.map((v) => Math.round(v)).join(", ")}`;
    return targets.people.find((person) => person.track === target.track)?.label ?? `#${target.track}`;
  };
  const focus = shot.target !== undefined && "track" in shot.target ? shot.target.track : null;
  const pickable = shot.shot === "custom" ? [...PICKABLE, "custom" as const] : PICKABLE;

  return (
    <div className="ce-pov">
      <PovMonitor moments3d={moments3d} from={range.from} to={range.to} shot={shot} aspect={monitorAspect} view={view} />
      <p className="ce-help">
        From {shot.t.toFixed(2)} s the 3D camera moves to {SHOT_LABELS[shot.shot].toLowerCase()}
        {shot.shot === "broadcast-hold" || shot.shot === "custom" ? "" : ` on ${targetName(shot.target)}`}, and holds it until the next POV.
        {entry?.shotsBy === "person" ? " The agent keeps your POVs unless a note inside the moment asks it to redo the camera." : ""}
      </p>
      <PovCone plan={plan} view={view} ghost={ghost} aspect={aspect} focus={focus} onChange={coneChange} onStart={align} />
      <p className="ce-help">
        {shot.shot === "custom"
          ? "Drag the camera to where it stands, the cross to what it looks at, the dot on the cone's edge to zoom."
          : "Drag the camera, the cross or the cone's edge to set the angle by hand: the POV becomes a custom angle holding exactly that camera."}
      </p>
      {plan !== null && plan.arrival === null ? (
        <p className="ce-help is-warning" role="status">
          The camera never gets here: the moves before this POV run past the end of the 3D play, so the edited video skips it. Move it earlier or shorten the moves
          before it.
        </p>
      ) : null}
      <h3 className="ce-subhead">Shot</h3>
      <div className="ce-shot-grid" role="radiogroup" aria-label="Shot" onPointerLeave={() => setHover(null)}>
        {pickable.map((name) => (
          <button
            key={name}
            type="button"
            role="radio"
            aria-checked={shot.shot === name}
            className={shot.shot === name ? "ce-shot-pick is-on" : "ce-shot-pick"}
            title={SHOT_HELP[name]}
            onPointerEnter={() => setHover(name)}
            onFocus={() => setHover(name)}
            onBlur={() => setHover(null)}
            onClick={() => change({ shot: name })}
          >
            {thumbs[name] !== undefined ? <img src={thumbs[name]} alt="" /> : <span className="ce-shot-thumb-empty" aria-hidden />}
            <span>{SHOT_LABELS[name]}</span>
          </button>
        ))}
      </div>
      <p className="ce-help">{SHOT_HELP[shot.shot]}</p>
      {shot.shot === "custom" ? (
        <div className="ce-shot-angle">
          <button
            type="button"
            className="ce-wide"
            onClick={() => {
              open(index);
              freeCamera.start(shot.view ?? null);
            }}
          >
            {orbitOn ? "Back to this angle" : "Adjust in preview"}
          </button>
          <button
            type="button"
            className="ce-wide"
            disabled={!orbitOn}
            title={orbitOn ? "Store the preview's camera as this POV's angle" : "Turn on Orbit in the 3D preview (or Adjust in preview) first"}
            onClick={() => {
              const captured = freeCamera.captured();
              if (captured !== null) change({ view: captured });
            }}
          >
            Update angle
          </button>
        </div>
      ) : null}
      <label className="ce-field">
        <span className="ce-field-label">At</span>
        <span className="ce-field-control">
          <input
            className="ce-number"
            type="number"
            aria-label="POV time (seconds)"
            min={range.from}
            max={range.to}
            step={0.1}
            defaultValue={round3(shot.t)}
            key={shot.t}
            onBlur={(event) => {
              const value = Number(event.target.value);
              if (!Number.isFinite(value) || Math.abs(value - shot.t) < 1e-4) return;
              const others = shots.filter((_, at) => at !== index);
              const t = freeTime(others, value, range);
              if (t === null) {
                setError("No room for this POV there: another POV is too close.");
                return;
              }
              const moved = { ...shot, t };
              const next = [...others, moved].sort((a, b) => a.t - b.t);
              save(next, next.indexOf(moved));
              seek(t);
            }}
          />
          <span className="ce-help">s</span>
        </span>
      </label>
      {shot.shot === "broadcast-hold" || shot.shot === "custom" ? null : (
        <label className="ce-field">
          <span className="ce-field-label">Target</span>
          <span className="ce-field-control">
            <select className="ce-select" value={targetKey(shot.target)} onChange={(event) => change({ target: targetOf(event.target.value) })}>
              <option value="">The players' middle</option>
              <option value="ball">The ball</option>
              {targets.people.length > 0 ? (
                <optgroup label="Players">
                  {targets.people.map((person) => (
                    <option key={person.track} value={`track:${person.track}`}>
                      {person.label}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {targets.drawings.length > 0 ? (
                <optgroup label="Shapes">
                  {targets.drawings.map((drawing) => (
                    <option key={drawing.id} value={`drawing:${drawing.id}`}>
                      {drawing.text !== null ? `${drawing.kind}: ${drawing.text}` : `${drawing.kind} ${drawing.id}`}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              {shot.target !== undefined && !("ball" in shot.target) && !("drawing" in shot.target) && ("point" in shot.target || shot.target.at !== undefined) ? (
                <option value={targetKey(shot.target)}>{targetName(shot.target)} (as written)</option>
              ) : null}
            </select>
          </span>
        </label>
      )}
      {shot.shot === "behind-goal" ? (
        <label className="ce-field">
          <span className="ce-field-label">Goal</span>
          <span className="ce-field-control">
            <select
              className="ce-select"
              value={shot.goal ?? ""}
              onChange={(event) => change({ goal: event.target.value === "" ? undefined : (event.target.value as (typeof GOALS)[number]) })}
            >
              <option value="">The nearer goal</option>
              <option value="left">Left goal</option>
              <option value="right">Right goal</option>
            </select>
          </span>
        </label>
      ) : null}
      {shot.shot === "orbit" ? (
        <label className="ce-field">
          <span className="ce-field-label">Degrees</span>
          <span className="ce-field-control">
            <input
              className="ce-number"
              type="number"
              aria-label="Orbit degrees"
              min={-720}
              max={720}
              step={15}
              defaultValue={shot.degrees ?? DEFAULT_ORBIT_DEGREES}
              key={`deg-${shot.t}-${shot.degrees ?? ""}`}
              onBlur={(event) => {
                const value = Math.round(Number(event.target.value));
                if (Number.isFinite(value) && value !== 0 && value !== (shot.degrees ?? DEFAULT_ORBIT_DEGREES)) change({ degrees: Math.max(-720, Math.min(720, value)) });
              }}
            />
          </span>
        </label>
      ) : null}
      <label className="ce-field">
        <span className="ce-field-label">Move</span>
        <span className="ce-field-control">
          <select
            className="ce-select"
            value={shot.transition ?? ""}
            onChange={(event) => change({ transition: event.target.value === "" ? undefined : (event.target.value as ShotTransition) })}
          >
            <option value="">Default</option>
            {SHOT_TRANSITIONS.map((transition) => (
              <option key={transition} value={transition}>
                {TRANSITION_LABELS[transition]}
              </option>
            ))}
          </select>
        </span>
      </label>
      <label className="ce-field">
        <span className="ce-field-label">{shot.shot === "orbit" ? "Circle" : "Seconds"}</span>
        <span className="ce-field-control">
          <input
            className="ce-number"
            type="number"
            aria-label={shot.shot === "orbit" ? "Orbit seconds" : "Move seconds"}
            min={shot.shot === "orbit" ? 0.5 : 0.2}
            max={shot.shot === "orbit" ? 20 : 5}
            step={0.1}
            placeholder={shot.shot === "orbit" ? String(DEFAULT_ORBIT_SECONDS) : "Default"}
            defaultValue={shot.duration ?? ""}
            key={`dur-${shot.t}-${shot.duration ?? ""}`}
            onBlur={(event) => {
              const raw = event.target.value.trim();
              const value = raw === "" ? undefined : Number(raw);
              if (value !== undefined && !Number.isFinite(value)) return;
              if (value !== shot.duration) change({ duration: value });
            }}
          />
          <span className="ce-help">s</span>
        </span>
      </label>
      {error !== null ? (
        <p className="ce-help is-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="ce-shot-angle">
        <button type="button" className="ce-wide" disabled={index === 0} onClick={() => open(index - 1)}>
          ← Previous POV
        </button>
        <button type="button" className="ce-wide" disabled={index === shots.length - 1} onClick={() => open(index + 1)}>
          Next POV →
        </button>
      </div>
    </div>
  );
};
