import { useState, type ReactNode } from "react";
import { round3 } from "../../shared/clip-edit";
import { MAX_PEAK, arcHeight } from "../../shared/clip-ball";
import type { MomentBall } from "../../shared/clip-scene3d";
import type { Moments3d } from "../scene3d/runtime";
import { MIN_STRETCH, withStretch, type BallPart } from "./ball";
import type { Selection } from "./editState";
import type { Range } from "./povs";
import { formatTime } from "./Timeline";

/**
 * The Inspector's side of the editor's Ball mode (ticket scl-7rb.15): a
 * selected ball key, a stretch at a player's feet, a stretch in the air, or
 * a stretch picked on the Ball lane (to put the ball at a player's feet or
 * in the air there), plus the ball's summary in the 3D moment's panel.
 */

/** What the Inspector does with a 3D moment's ball; `moment` is the 3D moment's index in the clip edit's `time`. */
export type BallApi = {
  of: (moment: number) => MomentBall;
  /** The moment's range as the 3D draws it (inside the trim). */
  range: (moment: number) => Range | null;
  write: (moment: number, ball: MomentBall, options: { persist: boolean; select?: Selection }) => Promise<string | null>;
  remove: (moment: number, part: BallPart, index: number) => void;
  /** Starts (or, with null, cancels) picking on the footage the player who has the ball over a stretch. */
  pick: (pending: { moment: number; from: number; to: number } | null) => void;
  picking: { moment: number; from: number; to: number } | null;
  /** Whether the Ball tool is on, and a way to turn it on. */
  ballTool: boolean;
  useBallTool: () => void;
};

type Common = {
  moment: number;
  ball: BallApi;
  moments3d: Moments3d;
  seek: (source: number) => void;
  select: (selection: Selection) => void;
  head: (title: string, onDelete?: () => void) => ReactNode;
};

const useError = (): [string | null, (message: Promise<string | null>) => void] => {
  const [error, setError] = useState<string | null>(null);
  return [error, (message) => void message.then(setError)];
};

const ErrorLine = ({ error }: { error: string | null }) =>
  error === null ? null : (
    <p className="ce-help is-error" role="alert">
      {error}
    </p>
  );

/** The players of a moment for the "with a player" pick: the scene's names first, then track ids. */
const PlayerSelect = ({ moments3d, range, value, onChange }: { moments3d: Moments3d; range: Range; value: number | null; onChange: (track: number) => void }) => {
  const people = moments3d.shotTargets(range.from, range.to).people;
  return (
    <select
      className="ce-select"
      value={value === null ? "" : String(value)}
      onChange={(event) => {
        if (event.target.value !== "") onChange(Number(event.target.value));
      }}
      aria-label="Player"
    >
      {value === null ? <option value="">Choose a player...</option> : null}
      {value !== null && !people.some((person) => person.track === value) ? <option value={value}>#{value}</option> : null}
      {people.map((person) => (
        <option key={person.track} value={person.track}>
          {person.label === `#${person.track}` ? `#${person.track}` : `${person.label} (#${person.track})`}
        </option>
      ))}
    </select>
  );
};

const Times = ({ from, to, range, onChange }: { from: number; to: number; range: Range; onChange: (from: number, to: number, persist: boolean) => void }) => (
  <div className="ce-ball-times">
    <label className="ce-field">
      <span className="ce-field-label">From</span>
      <span className="ce-field-control">
        <input
          className="ce-number"
          type="number"
          step={0.04}
          min={range.from}
          max={round3(to - MIN_STRETCH)}
          value={round3(from)}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (Number.isFinite(next)) onChange(round3(Math.max(range.from, Math.min(to - MIN_STRETCH, next))), to, false);
          }}
          onBlur={() => onChange(from, to, true)}
        />
      </span>
    </label>
    <label className="ce-field">
      <span className="ce-field-label">To</span>
      <span className="ce-field-control">
        <input
          className="ce-number"
          type="number"
          step={0.04}
          min={round3(from + MIN_STRETCH)}
          max={range.to}
          value={round3(to)}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (Number.isFinite(next)) onChange(from, round3(Math.min(range.to, Math.max(from + MIN_STRETCH, next))), false);
          }}
          onBlur={() => onChange(from, to, true)}
        />
      </span>
    </label>
  </div>
);

/** A stretch picked on the Ball lane: put the ball at a player's feet there, or in the air. */
export const BallSpanPanel = ({ moment, from, to, ball, moments3d, select, seek, head }: Common & { from: number; to: number }) => {
  const range = ball.range(moment);
  const [error, report] = useError();
  if (range === null) return null;
  const current = ball.of(moment);
  const picking = ball.picking !== null && ball.picking.moment === moment;
  const make = (stretch: Parameters<typeof withStretch>[1]) => {
    const placed = withStretch(current, stretch);
    report(ball.write(moment, placed.ball, { persist: true, select: { kind: "ball", moment, part: stretch.kind, index: placed.index } }));
  };
  const replaced = [...current.ballWith, ...current.ballAir].filter((other) => other.from < to - 1e-6 && from < other.to - 1e-6).length;
  return (
    <div className="ce-panel">
      {head("Ball stretch")}
      <p className="ce-stat">
        {formatTime(from)} to {formatTime(to)} · {(to - from).toFixed(2)} s
      </p>
      <Times from={from} to={to} range={range} onChange={(a, b) => select({ kind: "ball-span", moment, from: a, to: b })} />
      <h3 className="ce-subhead">With a player</h3>
      <p className="ce-help">The ball sits at the player's feet over this stretch, a little in front of them the way they face: a carry, a dribble, a duel.</p>
      <PlayerSelect moments3d={moments3d} range={range} value={null} onChange={(track) => make({ kind: "with", from, to, with: track })} />
      <button
        type="button"
        className={`ce-wide${picking ? " is-on" : ""}`}
        aria-pressed={picking}
        onClick={() => {
          if (picking) ball.pick(null);
          else {
            ball.pick({ moment, from, to });
            seek(from);
          }
        }}
      >
        {picking ? "Click the player on the footage... (Esc cancels)" : "Pick the player on the footage"}
      </button>
      <h3 className="ce-subhead">In the air</h3>
      <p className="ce-help">
        The ball flies an arc from {formatTime(from)} to {formatTime(to)} instead of rolling: a lofted pass, a cross, a clearance. Its height is automatic from how long it
        flies; a key clicked inside it lines up with the ball on the footage at that height.
      </p>
      <button type="button" className="ce-wide" onClick={() => make({ kind: "air", from, to })}>
        Mark in the air
      </button>
      {replaced > 0 ? <p className="ce-help">This replaces the part of {replaced === 1 ? "the stretch" : `${replaced} stretches`} already here.</p> : null}
      <ErrorLine error={error} />
    </div>
  );
};

/** A selected ball key, feet stretch or air stretch. */
export const BallPartPanel = ({ moment, part, index, ball, moments3d, seek, select, head }: Common & { part: BallPart; index: number }) => {
  const range = ball.range(moment);
  const [error, report] = useError();
  const current = ball.of(moment);
  if (range === null) return null;
  const remove = () => ball.remove(moment, part, index);
  if (part === "key") {
    const key = current.ball[index];
    if (key === undefined) return null;
    const next = current.ball[index + 1];
    const arc = moments3d.ballArcs(range.from, range.to).find((candidate) => key.t > candidate.from && key.t < candidate.to);
    // A clicked key inside an air stretch sits on the arc, this high above its spot.
    const lift = arc !== undefined && key.image !== undefined ? arcHeight(arc, key.t) : null;
    return (
      <div className="ce-panel">
        {head(`Ball key ${index + 1} of ${current.ball.length}`, remove)}
        <p className="ce-stat">
          {formatTime(key.t)} · {lift !== null ? `in the air ${lift.toFixed(1)} m above` : "on the pitch at"}{" "}
          {key.at[0].toFixed(1)}, {key.at[1].toFixed(1)} m
        </p>
        <p className="ce-help">
          {key.image === undefined
            ? "The director agent's key: the ball's spot on the ground."
            : lift !== null
              ? `Clicked on the footage inside an air stretch: the ball sits on the arc where that point's camera ray reaches its height (${lift.toFixed(1)} m up); its spot is the grass beneath it.`
              : "Clicked on the footage: the ball's spot on the grass through this frame's camera. Drag the yellow dot on the footage to move it."}{" "}
          Between keys the ball glides; the keys replace the tracked ball from the first to the last.
        </p>
        <button type="button" className="ce-wide" onClick={() => seek(key.t)}>
          Go to this key
        </button>
        {next !== undefined ? (
          <button type="button" className="ce-wide" onClick={() => select({ kind: "ball-span", moment, from: key.t, to: next.t })}>
            Pick the stretch to the next key ({formatTime(next.t)})
          </button>
        ) : null}
        <ErrorLine error={error} />
      </div>
    );
  }
  if (part === "with") {
    const stretch = current.ballWith[index];
    if (stretch === undefined) return null;
    const write = (next: typeof stretch, persist: boolean) => {
      const others = { ...current, ballWith: current.ballWith.filter((_, at) => at !== index) };
      const placed = withStretch(others, { kind: "with", ...next });
      report(ball.write(moment, placed.ball, { persist, select: { kind: "ball", moment, part: "with", index: placed.index } }));
    };
    return (
      <div className="ce-panel">
        {head("Ball with a player", remove)}
        <p className="ce-stat">
          {formatTime(stretch.from)} to {formatTime(stretch.to)}
        </p>
        <p className="ce-help">The ball sits at this player's feet, 0.4 m in front of them the way they face, easing in and out over 0.2 s at the ends.</p>
        <label className="ce-field">
          <span className="ce-field-label">Player</span>
          <span className="ce-field-control">
            <PlayerSelect moments3d={moments3d} range={range} value={stretch.with} onChange={(track) => write({ ...stretch, with: track }, true)} />
          </span>
        </label>
        <Times from={stretch.from} to={stretch.to} range={range} onChange={(from, to, persist) => write({ ...stretch, from, to }, persist)} />
        <ErrorLine error={error} />
      </div>
    );
  }
  const stretch = current.ballAir[index];
  if (stretch === undefined) return null;
  const arc = moments3d.ballArcs(range.from, range.to).find((candidate) => Math.abs(candidate.from - stretch.from) < 1e-6 && Math.abs(candidate.to - stretch.to) < 1e-6);
  const shown = stretch.peak ?? arc?.peak ?? 1;
  const write = (next: typeof stretch, persist: boolean) => {
    const others = { ...current, ballAir: current.ballAir.filter((_, at) => at !== index) };
    const placed = withStretch(others, { kind: "air", ...next });
    report(ball.write(moment, placed.ball, { persist, select: { kind: "ball", moment, part: "air", index: placed.index } }));
  };
  return (
    <div className="ce-panel">
      {head("Ball in the air", remove)}
      <p className="ce-stat">
        {formatTime(stretch.from)} to {formatTime(stretch.to)} · {shown.toFixed(1)} m high
      </p>
      <p className="ce-help">
        The ball flies an arc between these times, its shadow on the grass below it. Keys clicked inside it sit on the arc where they line up with the footage.
      </p>
      <label className="ce-field">
        <span className="ce-field-label">Height</span>
        <span className="ce-field-control">
          <span className="ce-segmented" role="radiogroup" aria-label="Height">
            <button type="button" role="radio" aria-checked={stretch.peak === undefined} className={stretch.peak === undefined ? "is-on" : ""} onClick={() => write({ from: stretch.from, to: stretch.to }, true)}>
              Auto
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={stretch.peak !== undefined}
              className={stretch.peak !== undefined ? "is-on" : ""}
              onClick={() => write({ ...stretch, peak: Math.round(shown * 10) / 10 }, true)}
            >
              Set
            </button>
          </span>
        </span>
      </label>
      {stretch.peak !== undefined ? (
        <label className="ce-field">
          <span className="ce-field-label">Peak</span>
          <span className="ce-field-control">
            <input
              type="range"
              min={0.1}
              max={MAX_PEAK}
              step={0.1}
              value={stretch.peak}
              onChange={(event) => write({ ...stretch, peak: Number(event.target.value) }, false)}
              onPointerUp={() => write(stretch, true)}
              onKeyUp={() => write(stretch, true)}
            />
            <span className="ce-value">{stretch.peak.toFixed(1)} m</span>
          </span>
        </label>
      ) : (
        <p className="ce-help">Automatic: {shown.toFixed(1)} m, what a ball in the air for {(stretch.to - stretch.from).toFixed(2)} s reaches (at most half the distance it travels).</p>
      )}
      <Times from={stretch.from} to={stretch.to} range={range} onChange={(from, to, persist) => write({ ...stretch, from, to }, persist)} />
      <ErrorLine error={error} />
    </div>
  );
};

/** The ball in the 3D moment's own panel: what the person set, and the way into Ball mode. */
export const BallSummary = ({ moment, from, to, now, ball, seek }: { moment: number; from: number; to: number; now: number; ball: BallApi; seek: (source: number) => void }) => {
  const current = ball.of(moment);
  const [error, report] = useError();
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const any = current.ball.length + current.ballWith.length + current.ballAir.length > 0;
  return (
    <div className="ce-shots">
      <h3 className="ce-subhead">Ball</h3>
      <p className="ce-help">
        {any
          ? `${count(current.ball.length, "key")}, ${count(current.ballWith.length, "stretch")} at a player's feet, ${count(current.ballAir.length, "stretch")} in the air. They sit on the Ball lane under the 3D bar; the director agent keeps them unless a note asks it to redo the ball.`
          : "The ball follows the tracking (it misses frames and treats every ball as rolling). With the Ball tool (B) on the footage, click the real ball for a key; on the Ball lane, pick a stretch to put the ball at a player's feet or in the air."}
      </p>
      <button
        type="button"
        className="ce-wide"
        onClick={() => {
          ball.useBallTool();
          if (now < from - 1e-6 || now > to + 1e-6) seek(from);
        }}
      >
        {ball.ballTool ? "Ball tool is on: click the ball on the footage" : "Correct the ball (Ball tool)"}
      </button>
      {any ? (
        <button type="button" className="ce-wide" onClick={() => report(ball.write(moment, { ball: [], ballWith: [], ballAir: [] }, { persist: true }))}>
          Clear the ball corrections
        </button>
      ) : null}
      <ErrorLine error={error} />
    </div>
  );
};
