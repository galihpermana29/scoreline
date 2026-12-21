import { round3 } from "../../shared/clip-edit";
import { rangesOverlap, type BallAir, type BallWith } from "../../shared/clip-ball";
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

/** Two keys closer than this (seconds) are the same key: a click on a frame that already has one moves it. */
export const SAME_KEY = 0.02;
/** The shortest stretch the scene format takes, seconds. */
export const MIN_STRETCH = 0.04;

export type BallPart = "key" | "with" | "air";

/** The ball with a key at `t` (replacing one within SAME_KEY of it), the clicked picture point kept. Answers the new ball and the key's index. */
export const withKeyAt = (ball: MomentBall, t: number, image: Vec2, at: Vec2): { ball: MomentBall; index: number } => {
  const key = { t: round3(t), at, image: [round4(image[0]), round4(image[1])] as Vec2 };
  const keys = [...ball.ball.filter((other) => Math.abs(other.t - key.t) >= SAME_KEY), key].sort((a, b) => a.t - b.t);
  return { ball: { ...ball, ball: keys }, index: keys.indexOf(key) };
};

export const withoutPart = (ball: MomentBall, part: BallPart, index: number): MomentBall =>
  part === "key"
    ? { ...ball, ball: ball.ball.filter((_, at) => at !== index) }
    : part === "with"
      ? { ...ball, ballWith: ball.ballWith.filter((_, at) => at !== index) }
      : { ...ball, ballAir: ball.ballAir.filter((_, at) => at !== index) };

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

const round4 = (value: number): number => Math.round(value * 10000) / 10000;
