import { round3 } from "../../shared/clip-edit";
import { BALL_LEAD, MAX_BALL_HEIGHT, rangesOverlap, TOUCH_DISAGREE, TOUCH_NEAR, TOUCH_TOP, type BallAir, type BallKey, type BallWith, type FlightRefusal, type KeyState } from "../../shared/clip-ball";
import type { MomentBall } from "../../shared/clip-scene3d";
import type { Vec2 } from "../../shared/clip-pitch";

/**
 * The editor's Ball mode (ticket scl-7rb.15): pure edits of one 3D moment's
 * ball (its scene entry's `corrections.ball`, `ballWith` and `ballAir`,
 * docs/clip-scene3d-format.md "Corrections"). The person clicks the ball on
 * the footage for a key, picks a player for a stretch the ball sits at their
 * feet, and marks a stretch in the air; ClipEditor writes the result like
 * the camera POVs.
 */

/**
 * Two keys closer than this (seconds) are the same key: a click on a frame that already has one moves it. Under half
 * a frame even at 60 fps, so the next frame's click is a new key (at 50 fps one frame is 0.02 s, and 29.44 - 29.42
 * is a hair under 0.02 in floating point: a limit of one frame made the next frame's click replace this one's key).
 */
export const SAME_KEY = 0.008;
/** The shortest stretch the scene format takes, seconds. */
export const MIN_STRETCH = 0.04;

export type BallPart = "key" | "with" | "air";

/**
 * The Ball tool's pending player pick: who has the ball over a stretch, (`kick`) who kicks it on the frame the next
 * click is made on, or (`touch`: the touch key's time) who touched the ball at a touch key.
 */
export type BallPick = { moment: number; from: number; to: number } | { moment: number; kick: true } | { moment: number; touch: number };

/** A click inside a flight that puts the ball lower than this (metres) is the ball touching the grass: the flight ends there. */
export const TOUCH_HEIGHT = 0.3;

/** Seconds the ball sits at a kicker's feet before the frame they are picked on (the kick): a stretch the flight then starts from. */
export const KICK_TOUCH = 0.2;

/** What the person is told an in-air key still needs. */
export const FLIGHT_HINTS: Record<FlightNeeds | "both", string> = {
  start: "click the ball where it was kicked (up to 2 s before the 3D bar works too), or pick who kicked it",
  end: "click the ball where it lands",
  both: "click the ball where it was kicked and where it lands",
};

/** Why a clicked point cannot be the ball on its flight, for the person. */
export const refusalMessage = (t: number, refusal: FlightRefusal): string => {
  const at = `The ball at ${formatSeconds(t)}`;
  if (refusal.reason === "too-high")
    return `${at} cannot be where you clicked: on its flight it would be ${Math.round(refusal.height ?? MAX_BALL_HEIGHT)} m up (higher than ${MAX_BALL_HEIGHT} m). Click the ball itself.`;
  return `${at} cannot be where you clicked: its flight lies behind the camera there. Click the ball itself.`;
};

/**
 * The flight a change set up for in-air keys that were waiting (a landing or a kick keyed after them), as the
 * notice says it, or null when it set up none.
 */
export const flightSetMessage = (before: MomentBall, after: MomentBall): string | null => {
  const was = settleAir(before).ballAir;
  const now = settleAir(after);
  const fresh = now.ballAir.find(
    (stretch) =>
      !was.some((other) => Math.abs(other.from - stretch.from) < 1e-6 && Math.abs(other.to - stretch.to) < 1e-6) &&
      now.ball.some((key) => key.air === true && key.t > stretch.from + 1e-6 && key.t < stretch.to - 1e-6),
  );
  return fresh === undefined ? null : `In the air from ${formatSeconds(fresh.from)} to ${formatSeconds(fresh.to)}: the waiting keys fly on it now`;
};

/**
 * How a touch key is placed, for the person (the notice after a click or a pick, and the Inspector): on whom and how
 * high, whether the click disagrees with that player, or what is missing.
 */
export const touchMessage = (state: Extract<KeyState, { kind: "air" }>, name: (track: number) => string): string => {
  if (state.unseen === true) return "Touch: the player you named is not tracked on this frame, so the ball is not placed on them. Pick who touched it.";
  const toucher = state.toucher;
  if (toucher === undefined)
    return `Touch: no player near this touch (${state.alone != null ? `your click's line of sight passes ${state.alone.toFixed(1)} m from the nearest player at a volley's to a header's height` : "your click's line of sight passes over nobody at a volley's to a header's height"}) - pick who touched it.`;
  const who = name(toucher.track);
  const suggested = toucher.how === "suggested" ? " Suggested: your click passes closest over them. Pick who touched it to name someone else." : "";
  const disagree = toucher.off > TOUCH_DISAGREE ? ` Your click passes ${toucher.off.toFixed(1)} m from them along the ground${toucher.off > TOUCH_NEAR ? ": is it the right player?" : "."}` : "";
  const clamped = toucher.clamped ? ` The click's line of sight is not between the grass and ${TOUCH_TOP} m over them, so the ball is held at ${toucher.height.toFixed(1)} m.` : "";
  return `Touch by ${who}: the ball on them ${toucher.height.toFixed(1)} m up.${suggested}${disagree}${clamped}`;
};

const formatSeconds = (t: number): string => {
  const whole = Math.floor(t + 1e-6);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}.${Math.floor((t - whole + 1e-6) * 10)}`;
};

/**
 * The ball with a key at `t` (replacing one within SAME_KEY of it), the clicked picture point kept; `air` marks a ball
 * clicked in flight. Answers the new ball and the key's index.
 */
export const withKeyAt = (ball: MomentBall, t: number, image: Vec2, at: Vec2, air = false): { ball: MomentBall; index: number } => {
  const key: BallKey = { t: round3(t), at, image: [round4(image[0]), round4(image[1])] as Vec2, ...(air ? { air: true as const } : {}) };
  const keys = [...ball.ball.filter((other) => Math.abs(other.t - key.t) >= SAME_KEY), key].sort((a, b) => a.t - b.t);
  return { ball: { ...ball, ball: keys }, index: keys.indexOf(key) };
};

/**
 * The ball without one key or stretch. A ground key that ends a keyed flight (an air stretch holding in-air keys)
 * takes that flight with it, so the flight is set up again between the ground keys that are left (`settleAir`).
 */
export const withoutPart = (ball: MomentBall, part: BallPart, index: number): MomentBall =>
  part === "key"
    ? withoutKey(ball, index)
    : part === "with"
      ? { ...ball, ballWith: ball.ballWith.filter((_, at) => at !== index) }
      : { ...ball, ballAir: ball.ballAir.filter((_, at) => at !== index) };

const withoutKey = (ball: MomentBall, index: number): MomentBall => {
  const key = ball.ball[index];
  const keys = ball.ball.filter((_, at) => at !== index);
  if (key === undefined || key.air === true) return { ...ball, ball: keys };
  const keyed = (stretch: BallAir) => keys.some((other) => other.air === true && other.t > stretch.from + 1e-6 && other.t < stretch.to - 1e-6);
  const ends = (stretch: BallAir) => Math.abs(stretch.from - key.t) < SAME_KEY || Math.abs(stretch.to - key.t) < SAME_KEY;
  return { ...ball, ball: keys, ballAir: ball.ballAir.filter((stretch) => !(ends(stretch) && keyed(stretch))) };
};

/** A stretch's list with `range` cut out of every stretch it overlaps (pieces shorter than MIN_STRETCH go). */
const cutOut = <T extends { from: number; to: number }>(list: readonly T[], range: { from: number; to: number }): T[] =>
  list.flatMap((item) => {
    if (!rangesOverlap(item, range)) return [item];
    const pieces: T[] = [];
    if (range.from - item.from >= MIN_STRETCH) pieces.push({ ...item, to: round3(range.from) });
    if (item.to - range.to >= MIN_STRETCH) pieces.push({ ...item, from: round3(range.to) });
    return pieces;
  });

/**
 * The ball with a feet stretch or an air stretch over `range`: whatever
 * stretch of either kind lay there is cut back to make room (the two kinds
 * never overlap). Answers the ball and the new stretch's index in its list.
 */
export const withStretch = (ball: MomentBall, stretch: ({ kind: "with" } & BallWith) | ({ kind: "air" } & BallAir)): { ball: MomentBall; index: number } => {
  const range = { from: round3(stretch.from), to: round3(stretch.to) };
  const ballWith = cutOut(ball.ballWith, range);
  const ballAir = cutOut(ball.ballAir, range);
  if (stretch.kind === "with") {
    const added: BallWith = { ...range, with: stretch.with };
    const list = [...ballWith, added].sort((a, b) => a.from - b.from);
    return { ball: { ...ball, ballWith: list, ballAir }, index: list.indexOf(added) };
  }
  const added: BallAir = { ...range, ...(stretch.peak !== undefined ? { peak: stretch.peak } : {}) };
  const list = [...ballAir, added].sort((a, b) => a.from - b.from);
  return { ball: { ...ball, ballWith, ballAir: list }, index: list.indexOf(added) };
};

/**
 * The stretch the Ball lane picks for a click at `t` inside a moment: from
 * the key before it to the key after it (the moment's edges where there is
 * none), so a click between two keys picks the ball's travel between them.
 */
export const spanAround = (ball: MomentBall, t: number, range: { from: number; to: number }): { from: number; to: number } => {
  let from = range.from;
  let to = range.to;
  for (const key of ball.ball) {
    if (key.t <= t + 1e-6 && key.t > from) from = key.t;
    if (key.t > t + 1e-6 && key.t < to) to = key.t;
  }
  return { from: round3(from), to: round3(to) };
};

/**
 * Where a 3D moment's Ball lane starts: the moment's start, or earlier when
 * the ball has keys or stretches before it (up to BALL_LEAD: a kick keyed
 * just before the 3D bar).
 */
export const ballReachFrom = (ball: MomentBall, from: number): number => {
  let reach = from;
  const times = [...ball.ball.map((key) => key.t), ...[...ball.ballWith, ...ball.ballAir].map((range) => range.from)];
  for (const t of times) if (t >= from - BALL_LEAD - 1e-6 && t < reach) reach = t;
  return reach;
};

/** Whether t lies strictly inside one of the ball's air stretches. */
export const inAirStretch = (ball: MomentBall, t: number): boolean => ball.ballAir.some((stretch) => t > stretch.from + 1e-6 && t < stretch.to - 1e-6);

/** What an in-air key still needs before its flight is known: where it was kicked from, where it lands, or both. */
export type FlightNeeds = "start" | "end" | "both";

/**
 * The flight around an in-air key at `t`: from the last thing that places the ball on the ground before it (a ground
 * key, or the end of a stretch at a player's feet: the kick) to the first after it (a ground key, or the start of a
 * stretch at a player's feet: the landing or the first touch). Keys in the air (marked, or inside an air stretch)
 * place nothing on the ground. Null ends are not known yet.
 */
export const flightAround = (ball: MomentBall, t: number): { from: number | null; to: number | null } => {
  let from: number | null = null;
  let to: number | null = null;
  const before = (value: number) => {
    if (value < t - 1e-6 && (from === null || value > from)) from = value;
  };
  const after = (value: number) => {
    if (value > t + 1e-6 && (to === null || value < to)) to = value;
  };
  for (const key of ball.ball) {
    if (key.air === true || inAirStretch(ball, key.t)) continue;
    before(key.t);
    after(key.t);
  }
  for (const range of ball.ballWith) {
    before(range.to);
    after(range.from);
  }
  return { from, to };
};

/** What the in-air key at `t` still needs (null: its flight is known, or it sits inside an air stretch already). */
export const flightNeeds = (ball: MomentBall, t: number): FlightNeeds | null => {
  if (inAirStretch(ball, t)) return null;
  const { from, to } = flightAround(ball, t);
  return from === null && to === null ? "both" : from === null ? "start" : to === null ? "end" : null;
};

/**
 * The ball with an air stretch around every in-air key whose two ends are
 * known (ticket scl-7rb.17): a new flight cuts back whatever stretch lay
 * there and drops a set peak (the clicked keys decide the height), a flight
 * that is already exactly there is kept as it is. In-air keys whose ends
 * are not known yet are left pending, and keys inside a stretch already
 * stay in it.
 */
export const settleAir = (ball: MomentBall): MomentBall => {
  let next = ball;
  for (const key of ball.ball) {
    if (key.air !== true || inAirStretch(next, key.t)) continue;
    const { from, to } = flightAround(next, key.t);
    if (from === null || to === null || to - from < MIN_STRETCH) continue;
    next = withStretch(next, { kind: "air", from, to }).ball;
  }
  return next;
};

/**
 * The ball with key `index` put on the grass or in the air (the Inspector's
 * "In the air" switch). On the grass, a key inside an air stretch splits it
 * there (the ball touches the ground at that instant; of a keyed flight only
 * the pieces still holding keys stay); in the air, a flight is set up around
 * it as soon as its ends are known.
 */
export const withKeyAir = (ball: MomentBall, index: number, air: boolean): MomentBall => {
  const key = ball.ball[index];
  if (key === undefined) return ball;
  const { air: _was, touch: _touch, by: _by, ...rest } = key;
  const keys = ball.ball.map((other, at) =>
    at === index ? (air ? { ...rest, air: true as const, ...(key.touch === true ? { touch: true as const, ...(key.by !== undefined ? { by: key.by } : {}) } : {}) } : rest) : other,
  );
  if (air) return settleAir({ ...ball, ball: keys });
  const ballAir = ball.ballAir.flatMap((stretch) => {
    if (!(key.t > stretch.from + 1e-6 && key.t < stretch.to - 1e-6)) return [stretch];
    const holds = (from: number, to: number) => keys.some((other) => other.t > from + 1e-6 && other.t < to - 1e-6);
    // A flight the person keyed keeps only the pieces that still hold keys (the ball lands here and rolls on); a
    // stretch marked by hand, without keys, keeps both pieces.
    const keyed = holds(stretch.from, stretch.to);
    const pieces: BallAir[] = [];
    if (key.t - stretch.from >= MIN_STRETCH && (!keyed || holds(stretch.from, key.t))) pieces.push({ from: stretch.from, to: round3(key.t) });
    if (stretch.to - key.t >= MIN_STRETCH && (!keyed || holds(key.t, stretch.to))) pieces.push({ from: round3(key.t), to: stretch.to });
    return pieces;
  });
  return { ...ball, ball: keys, ballAir };
};

const round4 = (value: number): number => Math.round(value * 10000) / 10000;

/**
 * The ball key at `index` marked (or no longer marked) as a player touching the ball in the air there, a header or a
 * volley: the flight ends at it and a new one starts from that point. Only a clicked key in the air can be a touch.
 */
export const withKeyTouch = (ball: MomentBall, index: number, touch: boolean): MomentBall => {
  const key = ball.ball[index];
  if (key === undefined || key.image === undefined) return ball;
  const { touch: _was, by: _by, ...rest } = key;
  return { ...ball, ball: ball.ball.map((other, at) => (at === index ? (touch ? { ...rest, touch: true as const } : rest) : other)) };
};

/**
 * The touch key at `index` with who touched the ball named (`track`), or the name taken off (null: the editor's
 * suggestion is used again). Only a touch key names a player.
 */
export const withKeyToucher = (ball: MomentBall, index: number, track: number | null): MomentBall => {
  const key = ball.ball[index];
  if (key === undefined || key.touch !== true) return ball;
  const { by: _was, ...rest } = key;
  return { ...ball, ball: ball.ball.map((other, at) => (at === index ? (track === null ? rest : { ...rest, by: track }) : other)) };
};
