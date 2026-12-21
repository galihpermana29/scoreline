import { useState, type ReactNode } from "react";
import { round3 } from "../../shared/clip-edit";
import { BALL_LEAD, MAX_PEAK, type Flight } from "../../shared/clip-ball";
import type { MomentBall } from "../../shared/clip-scene3d";
import type { Moments3d } from "../scene3d/runtime";
import { TOUCH_DISAGREE, type KeyState } from "../../shared/clip-ball";
import { FLIGHT_HINTS, flightNeeds, inAirStretch, MIN_STRETCH, touchMessage, withKeyAir, withKeyToucher, withKeyTouch, withStretch, type BallPart, type BallPick } from "./ball";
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
  /** Starts (or, with null, cancels) picking on the footage the player who has the ball over a stretch, or who kicks it. */
  pick: (pending: BallPick | null) => void;
  picking: BallPick | null;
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

/** A player as the panel names them: the scene's name and track id, or the track id alone. */
const playerName = (moments3d: Moments3d, range: Range, track: number): string => {
  const person = moments3d.shotTargets(range.from, range.to).people.find((candidate) => candidate.track === track);
  return person === undefined || person.label === `#${track}` ? `#${track}` : `${person.label} (#${track})`;
};

/**
 * Who touched the ball at a touch key (ticket scl-7rb.22): the ball is placed on that player. Without a name the
 * player the click passes closest over is suggested and used; the person names someone from the list or by clicking
 * them on the footage, or goes back to the suggestion.
 */
const Toucher = ({ moment, index, state, ball, moments3d, range, report }: { moment: number; index: number; state: KeyState; ball: BallApi; moments3d: Moments3d; range: Range; report: (message: Promise<string | null>) => void }) => {
  const current = ball.of(moment);
  const key = current.ball[index];
  if (key === undefined || key.touch !== true || state.kind !== "air") return null;
  const people = moments3d.shotTargets(range.from, range.to).people;
  const name = (track: number) => playerName(moments3d, range, track);
  // Who the suggestion is: this placement's when nobody is named, else what it would be with the name taken off.
  const suggestion = (): number | null => {
    if (key.by === undefined) return state.toucher?.how === "suggested" ? state.toucher.track : null;
    const unnamed = moments3d.resolveBall(range.from, range.to, withKeyToucher(current, index, null)).states[index];
    return unnamed?.kind === "air" && unnamed.toucher !== undefined ? unnamed.toucher.track : null;
  };
  const suggested = suggestion();
  const picking = ball.picking !== null && ball.picking.moment === moment && "touch" in ball.picking;
  const write = (track: number | null) => report(ball.write(moment, withKeyToucher(current, index, track), { persist: true, select: { kind: "ball", moment, part: "key", index } }));
  const flagged = state.toucher === undefined || state.toucher.off > TOUCH_DISAGREE || state.toucher.clamped;
  return (
    <>
      <label className="ce-field">
        <span className="ce-field-label">Who touched it</span>
        <span className="ce-field-control">
          <select
            className="ce-select"
            value={key.by === undefined ? "" : String(key.by)}
            onChange={(event) => write(event.target.value === "" ? null : Number(event.target.value))}
            aria-label="Who touched the ball"
          >
            <option value="">{suggested !== null ? `Suggested: ${name(suggested)}` : "Suggested: nobody"}</option>
            {key.by !== undefined && !people.some((person) => person.track === key.by) ? <option value={key.by}>#{key.by}</option> : null}
            {people.map((person) => (
              <option key={person.track} value={person.track}>
                {person.label === `#${person.track}` ? `#${person.track}` : `${person.label} (#${person.track})`}
              </option>
            ))}
          </select>
        </span>
      </label>
      <button
        type="button"
        className={`ce-wide${picking ? " is-on" : ""}`}
        aria-pressed={picking}
        onClick={() => {
          if (picking) ball.pick(null);
          else ball.pick({ moment, touch: key.t });
        }}
      >
        {picking ? "Click the player who touched it... (Esc cancels)" : "Pick who touched it on the footage"}
      </button>
      <p className={`ce-help${flagged ? " is-pending" : ""}`} role="status">
        {touchMessage(state, name)}
      </p>
    </>
  );
};

/** A picture residual (picture heights) in pixels of a 1080-line frame. */
const pixels = (residual: number): number => Math.round(residual * 1080);

/** How a solved flight came about, for the person: its kick, how it was solved, where it ends. */
const flightStory = (flight: Flight, moments3d: Moments3d, range: Range): string => {
  const who = (track: number) => playerName(moments3d, range, track);
  const kick = flight.kicker === null ? `It leaves the ground at ${formatTime(flight.kick)}` : `${who(flight.kicker)} kicks it at ${formatTime(flight.kick)}`;
  const aim =
    flight.aim === null
      ? ""
      : flight.aim.by === "receiver" && flight.aim.track !== undefined
        ? `${who(flight.aim.track)}, who receives it`
        : flight.aim.by === "end"
          ? "where you keyed it coming down"
          : flight.aim.by === "touch"
            ? flight.aim.track !== undefined
              ? `the touch you keyed on ${who(flight.aim.track)}`
              : "the touch you keyed"
            : "the ball on the ground at the stretch's end";
  const drag = flight.segments.some((segment) => segment.drag > 0) ? " with air drag" : "";
  const solved =
    flight.fit === "clicks"
      ? `The flight is a ball's under gravity${drag}, solved from the ${flight.clicks === 1 ? "click" : `${flight.clicks} clicks`} on the ball in the air.`
      : flight.fit === "aimed"
        ? `With fewer than two clicks on the ball in the air, the flight is aimed at ${aim}. Click the ball in flight on two frames or more to solve it from the footage.`
        : `No ball's flight through this camera meets the clicks closely, so the flight is solved from them ${aim === "" ? "as closely as it can" : `together with ${aim}`}.`;
  const touches = flight.segments.length - 1;
  const headed = touches > 0 ? ` A player touches it in the air ${touches === 1 ? "once" : `${touches} times`} (a header or a volley); each starts a new flight from there.` : "";
  const end =
    flight.landing !== null
      ? ` It comes down at ${flight.landing[0].toFixed(1)}, ${flight.landing[1].toFixed(1)} m at ${formatTime(flight.end)}.`
      : flight.endsBy === "player"
        ? ` A player takes it at ${formatTime(flight.end)}.`
        : ` A player touches it at ${formatTime(flight.end)}.`;
  return `${kick}. ${solved}${headed}${end} The drawing bends a little off the flight to meet each click (the broadcast camera's own error).`;
};

/** The times a ball stretch may take: the moment, and the BALL_LEAD before it (a long ball's kick just before the 3D bar). */
const reachOf = (range: Range): Range => ({ from: round3(range.from - BALL_LEAD), to: range.to });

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
  const picking = ball.picking !== null && ball.picking.moment === moment && "from" in ball.picking;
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
      <Times from={from} to={to} range={reachOf(range)} onChange={(a, b) => select({ kind: "ball-span", moment, from: a, to: b })} />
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
    const resolved = moments3d.resolveBall(range.from, range.to, current);
    const state = resolved.states[index] ?? { kind: "ground" as const };
    const at = resolved.ball.ball[index]?.at ?? key.at;
    const flying = key.air === true || inAirStretch(current, key.t);
    const needs = state.kind === "pending" ? (flightNeeds(current, key.t) ?? "both") : null;
    const kickPicking = ball.picking !== null && ball.picking.moment === moment && "kick" in ball.picking;
    const flight = moments3d.ballArcs(range.from, range.to).find((arc) => key.t > arc.from && key.t < arc.to);
    return (
      <div className="ce-panel">
        {head(`Ball key ${index + 1} of ${current.ball.length}`, remove)}
        <p className="ce-stat">
          {formatTime(key.t)} ·{" "}
          {state.kind === "pending"
            ? "in the air, waiting for its flight"
            : state.kind === "air"
              ? `in the air ${state.height.toFixed(1)} m above ${at[0].toFixed(1)}, ${at[1].toFixed(1)} m`
              : `on the pitch at ${at[0].toFixed(1)}, ${at[1].toFixed(1)} m`}
          {state.kind === "air" && state.toucher !== undefined
            ? ` · on ${playerName(moments3d, range, state.toucher.track)}`
            : state.kind === "air" && state.residual !== undefined
              ? ` · ${pixels(state.residual)} px off the flight`
              : ""}
        </p>
        {state.kind === "air" && state.misfit === true ? (
          <p className="ce-help is-pending" role="status">
            The solved flight passes {pixels(state.residual ?? 0)} px from this click, more than a ball's flight through this camera should miss by. Check the click is on the ball; if a player headed or volleyed it here, turn Touch on.
          </p>
        ) : null}
        {state.kind === "ground" && state.midAir !== undefined ? (
          <p className="ce-help is-pending" role="status">
            The flight passes {state.midAir.toFixed(1)} m above this key: by the clicks on the ball in the air, it was not on the grass here. Turn In the air on, or move the key to where the ball comes down.
          </p>
        ) : null}
        {needs !== null ? (
          <p className="ce-help is-pending" role="status">
            In the air: {FLIGHT_HINTS[needs]}. Until then this key is kept but draws nothing.
          </p>
        ) : null}
        <p className="ce-help">
          {key.image === undefined
            ? "The director agent's key: the ball's spot on the ground."
            : state.kind === "air" && flight?.flight !== undefined
              ? `Clicked on the ball in flight from ${formatTime(flight.from)} to ${formatTime(flight.to)}: the flight is solved from the kick and every click under gravity, and passes ${state.residual === undefined ? "near" : `${pixels(state.residual)} px from`} this one, ${state.height.toFixed(1)} m up.`
              : state.kind === "air"
                ? `Clicked on the footage inside an air stretch: the ball sits on the arc where that point's camera ray reaches its height (${state.height.toFixed(1)} m up); its spot is the grass beneath it.`
                : state.kind === "pending"
                  ? "Clicked on the ball in flight: its height comes from the flight between the kick and the landing."
                  : "Clicked on the footage: the ball's spot on the grass through this frame's camera. Drag the yellow dot on the footage to move it."}{" "}
          Between keys the ball glides; the keys replace the tracked ball from the first to the last.
        </p>
        {key.image !== undefined ? (
          <label className="ce-field">
            <span className="ce-field-label">In the air</span>
            <span className="ce-field-control">
              <button
                type="button"
                role="switch"
                aria-checked={flying}
                aria-label="The ball is in the air at this key"
                className={`ce-switch${flying ? " is-on" : ""}`}
                onClick={() => report(ball.write(moment, withKeyAir(current, index, !flying), { persist: true, select: { kind: "ball", moment, part: "key", index } }))}
              >
                <span />
              </button>
            </span>
            <span className="ce-field-hint">
              {flying ? "Off: the ball touches the grass here (a landing or a bounce)." : "On the grass. On: the ball was in the air here (a lofted ball over the stands is found that way by itself)."}
            </span>
          </label>
        ) : null}
        {key.image !== undefined && flying ? (
          <label className="ce-field">
            <span className="ce-field-label">Touch</span>
            <span className="ce-field-control">
              <button
                type="button"
                role="switch"
                aria-checked={key.touch === true}
                aria-label="A player touches the ball in the air at this key"
                className={`ce-switch${key.touch === true ? " is-on" : ""}`}
                onClick={() => report(ball.write(moment, withKeyTouch(current, index, key.touch !== true), { persist: true, select: { kind: "ball", moment, part: "key", index } }))}
              >
                <span />
              </button>
            </span>
            <span className="ce-field-hint">
              {key.touch === true ? "A header, chest or volley here: the ball sits on the player who touched it and starts a new flight from there." : "On: a player heads, chests or volleys the ball here, and it starts a new flight."}
            </span>
          </label>
        ) : null}
        {key.image !== undefined && flying && key.touch === true ? <Toucher moment={moment} index={index} state={state} ball={ball} moments3d={moments3d} range={range} report={report} /> : null}
        {needs === "start" || needs === "both" ? (
          <button
            type="button"
            className={`ce-wide${kickPicking ? " is-on" : ""}`}
            aria-pressed={kickPicking}
            onClick={() => {
              if (kickPicking) ball.pick(null);
              else ball.pick({ moment, kick: true });
            }}
          >
            {kickPicking ? "Go to the kick and click the kicker... (Esc cancels)" : "Pick who kicked it"}
          </button>
        ) : null}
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
        <Times from={stretch.from} to={stretch.to} range={reachOf(range)} onChange={(from, to, persist) => write({ ...stretch, from, to }, persist)} />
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
        {formatTime(stretch.from)} to {formatTime(stretch.to)} · {(arc?.flight !== undefined ? arc.peak : shown).toFixed(1)} m high
        {arc?.flight?.landing != null ? ` · lands at ${arc.flight.landing[0].toFixed(1)}, ${arc.flight.landing[1].toFixed(1)} m` : ""}
      </p>
      {arc?.flight !== undefined ? (
        <p className="ce-help">{flightStory(arc.flight, moments3d, range)}</p>
      ) : (
        <p className="ce-help">The ball flies an arc between these times, its shadow on the grass below it. Click the ball in flight inside it to solve its real flight from the footage.</p>
      )}
      {arc?.flight !== undefined ? null : (
        <>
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
        </>
      )}
      <Times from={stretch.from} to={stretch.to} range={reachOf(range)} onChange={(from, to, persist) => write({ ...stretch, from, to }, persist)} />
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
