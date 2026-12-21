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
import { Scene3dView } from "../scene3d/view";

/**
 * The Shot list of a 3D moment (ticket scl-7rb.11): the person directs the
 * 3D camera shot by shot - add a shot at the playhead, pick its framing from
 * live thumbnails of the moment, its target (a player, the ball, a drawn
 * shape), how the camera gets there and how long it takes; reorder and
 * delete. Every change is written into the moment's scene entry (marked as
 * the person's, so the director agent keeps it) and the preview follows at
 * once. A `custom` shot (ticket scl-7rb.12) is an angle the person set by
 * hand in the 3D preview's orbit mode ("Use this angle"); its row re-opens
 * that angle in the preview and re-captures it ("Update angle").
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

/** Shots in time order, each at least this far after the one before (the scene format's rule). */
export const MIN_GAP = 0.06;

/**
 * The shot list with a hand-set angle at scene time `t` ("Use this angle"):
 * a shot already at that time (within MIN_GAP) becomes the custom angle,
 * keeping its time, move and seconds; otherwise a new custom shot is added.
 * Answers the sorted list and the new shot's time.
 */
export const withCustomAngle = (shots: CameraShot[], t: number, view: ShotView): { shots: CameraShot[]; t: number } => {
  const sorted = [...shots].sort((a, b) => a.t - b.t);
  const near = sorted.findIndex((shot) => Math.abs(shot.t - t) < MIN_GAP);
  if (near >= 0) {
    const old = sorted[near]!;
    const next = withField({ t: old.t, shot: "custom", view, ...(old.transition !== undefined ? { transition: old.transition } : {}), ...(old.duration !== undefined ? { duration: old.duration } : {}) }, {});
    return { shots: sorted.map((shot, index) => (index === near ? next : shot)), t: old.t };
  }
  return { shots: [...sorted, { t, shot: "custom" as const, view }].sort((a, b) => a.t - b.t), t };
};

/** A shot with one field set or cleared, keeping only the fields its kind uses. */
const withField = (shot: CameraShot, field: Partial<CameraShot>): CameraShot => {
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

export const ShotList = ({
  from,
  to,
  now,
  entry,
  moments3d,
  aspect,
  save,
  seek,
  freeCamera,
  focus,
}: {
  from: number;
  to: number;
  /** The playhead (source seconds). */
  now: number;
  entry: MomentScene | undefined;
  moments3d: Moments3d;
  aspect: number;
  /** Writes the shot list into the moment's entry; resolves to an error message, or null when saved. */
  save: (shots: CameraShot[]) => Promise<string | null>;
  seek: (source: number) => void;
  /** The 3D preview's orbit mode: a custom shot re-opens its angle there and re-captures it. */
  freeCamera: FreeCamera;
  /** Bumped by "Use this angle" in the preview: opens the shot it wrote (at scene time `t`). */
  focus: { t: number; serial: number } | null;
}) => {
  const saved = useMemo(() => [...(entry?.shots ?? [])].sort((a, b) => a.t - b.t), [entry?.shots]);
  const [shots, setShots] = useState<CameraShot[]>(saved);
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const savedKey = JSON.stringify(saved);
  const lastWritten = useRef(savedKey);
  // The saved list wins whenever it changes from outside (the agent, another tab, a reload).
  useEffect(() => {
    if (savedKey !== lastWritten.current) {
      setShots(saved);
      lastWritten.current = savedKey;
    }
  }, [savedKey, saved]);
  const orbitVersion = useSyncExternalStore(freeCamera.subscribe, freeCamera.snapshot);
  const orbitOn = orbitVersion >= 0 && freeCamera.on;
  // "Use this angle" in the preview wrote a shot: open it once the saved list shows it.
  const opened = useRef<number | null>(null);
  useEffect(() => {
    if (focus === null || opened.current === focus.serial) return;
    const index = shots.findIndex((shot) => Math.abs(shot.t - focus.t) < 1e-6);
    if (index < 0) return;
    opened.current = focus.serial;
    setOpen(index);
  }, [focus, shots]);
  const targets = useMemo(() => moments3d.shotTargets(from, to), [moments3d, from, to, entry]);
  const selected = open !== null ? (shots[open] ?? null) : null;
  const thumbs = useThumbs(moments3d, from, to, selected, aspect);

  const write = (next: CameraShot[]) => {
    const sorted = [...next].sort((a, b) => a.t - b.t);
    for (let index = 1; index < sorted.length; index += 1) {
      if (sorted[index]!.t - sorted[index - 1]!.t < MIN_GAP - 1e-9) {
        setError(`Two shots at ${round3(sorted[index]!.t)} s: shots must be at least ${MIN_GAP} s apart.`);
        return;
      }
    }
    setError(null);
    setShots(sorted);
    lastWritten.current = JSON.stringify(sorted);
    void save(sorted).then((message) => setError(message));
  };
  const change = (index: number, field: Partial<CameraShot>) => write(shots.map((shot, at) => (at === index ? withField(shot, field) : shot)));

  const add = () => {
    let t = round3(Math.min(to, Math.max(from, now)));
    while (shots.some((shot) => Math.abs(shot.t - t) < MIN_GAP) && t + MIN_GAP <= to) t = round3(t + 0.1);
    if (shots.some((shot) => Math.abs(shot.t - t) < MIN_GAP)) {
      setError("No room for another shot here: move the playhead.");
      return;
    }
    const shot: CameraShot = { t, shot: "push-in" };
    const next = [...shots, shot].sort((a, b) => a.t - b.t);
    setOpen(next.indexOf(shot));
    write(next);
  };
  /** Swaps two shots' framings, each keeping its time: reordering the beats. */
  const swap = (a: number, b: number) => {
    const first = shots[a]!;
    const second = shots[b]!;
    const next = shots.map((shot, index) => (index === a ? withField({ ...second, t: first.t }, {}) : index === b ? withField({ ...first, t: second.t }, {}) : shot));
    setOpen(b);
    write(next);
  };
  const remove = (index: number) => {
    setOpen(null);
    write(shots.filter((_, at) => at !== index));
  };

  const targetName = (target: ShotTarget | undefined): string => {
    if (target === undefined) return "the players' middle";
    if ("ball" in target) return "the ball";
    if ("drawing" in target) return `shape ${target.drawing}`;
    if ("point" in target) return `point ${target.point.map((v) => Math.round(v)).join(", ")}`;
    return targets.people.find((person) => person.track === target.track)?.label ?? `#${target.track}`;
  };

  return (
    <div className="ce-shots">
      <h3 className="ce-subhead">Shots</h3>
      <p className="ce-help">
        {shots.length === 0
          ? "The 3D camera holds one analysis view. Add shots to change the angle at each beat: move the playhead to a beat and add a shot there, or turn on Orbit in the 3D preview, set the angle by hand and press Use this angle."
          : "Each shot changes the camera at its time. Click a shot to go there and change it."}
        {entry?.shotsBy === "person" ? " The agent keeps your shots unless a note inside the moment asks it to redo the camera." : ""}
      </p>
      {shots.length > 0 ? (
        <ol className="ce-shot-list">
          {shots.map((shot, index) => (
            <li key={`${shot.t}-${index}`} className={open === index ? "ce-shot is-open" : "ce-shot"}>
              <div className="ce-shot-row">
                <button
                  type="button"
                  className="ce-shot-name"
                  aria-expanded={open === index}
                  onClick={() => {
                    setOpen(open === index ? null : index);
                    seek(shot.t);
                  }}
                >
                  <span className="ce-shot-time">{shot.t.toFixed(2)} s</span>
                  <span>
                    {SHOT_LABELS[shot.shot]}
                    {shot.shot === "broadcast-hold" || shot.shot === "custom" ? "" : ` · ${targetName(shot.target)}`}
                  </span>
                </button>
                <button type="button" className="ce-mini" aria-label={`Move shot ${index + 1} earlier`} disabled={index === 0} onClick={() => swap(index, index - 1)}>
                  ↑
                </button>
                <button
                  type="button"
                  className="ce-mini"
                  aria-label={`Move shot ${index + 1} later`}
                  disabled={index === shots.length - 1}
                  onClick={() => swap(index, index + 1)}
                >
                  ↓
                </button>
                <button type="button" className="ce-mini is-destructive" aria-label={`Delete shot ${index + 1}`} onClick={() => remove(index)}>
                  ✕
                </button>
              </div>
              {open === index ? (
                <div className="ce-shot-detail">
                  <div className="ce-shot-grid" role="radiogroup" aria-label="Shot">
                    {(shot.shot === "custom" ? [...PICKABLE, "custom" as const] : PICKABLE).map((name) => (
                      <button
                        key={name}
                        type="button"
                        role="radio"
                        aria-checked={shot.shot === name}
                        className={shot.shot === name ? "ce-shot-pick is-on" : "ce-shot-pick"}
                        title={SHOT_HELP[name]}
                        onClick={() => change(index, { shot: name })}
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
                          seek(shot.t);
                          freeCamera.start(shot.view ?? null);
                        }}
                      >
                        {orbitOn ? "Back to this angle" : "Adjust in preview"}
                      </button>
                      <button
                        type="button"
                        className="ce-wide"
                        disabled={!orbitOn}
                        title={orbitOn ? "Store the preview's camera as this shot's angle" : "Turn on Orbit in the 3D preview (or Adjust in preview) first"}
                        onClick={() => {
                          const view = freeCamera.captured();
                          if (view !== null) change(index, { view });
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
                        aria-label="Shot time (seconds)"
                        min={from}
                        max={to}
                        step={0.1}
                        defaultValue={round3(shot.t)}
                        key={shot.t}
                        onBlur={(event) => {
                          const value = Number(event.target.value);
                          if (!Number.isFinite(value) || Math.abs(value - shot.t) < 1e-4) return;
                          const t = round3(Math.min(to, Math.max(from, value)));
                          const next = shots.map((candidate, at) => (at === index ? { ...candidate, t } : candidate)).sort((a, b) => a.t - b.t);
                          setOpen(next.findIndex((candidate) => candidate.t === t));
                          write(next);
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
                        <select className="ce-select" value={targetKey(shot.target)} onChange={(event) => change(index, { target: targetOf(event.target.value) })}>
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
                          onChange={(event) => change(index, { goal: event.target.value === "" ? undefined : (event.target.value as (typeof GOALS)[number]) })}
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
                            if (Number.isFinite(value) && value !== 0 && value !== (shot.degrees ?? DEFAULT_ORBIT_DEGREES)) change(index, { degrees: Math.max(-720, Math.min(720, value)) });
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
                        onChange={(event) => change(index, { transition: event.target.value === "" ? undefined : (event.target.value as ShotTransition) })}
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
                          if (value !== shot.duration) change(index, { duration: value });
                        }}
                      />
                      <span className="ce-help">s</span>
                    </span>
                  </label>
                </div>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}
      {error !== null ? (
        <p className="ce-help is-error" role="alert">
          {error}
        </p>
      ) : null}
      <button type="button" className="ce-wide" onClick={add}>
        Add shot at {round3(Math.min(to, Math.max(from, now))).toFixed(2)} s
      </button>
    </div>
  );
};
