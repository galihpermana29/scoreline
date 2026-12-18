/**
 * The output timeline of a clip edit: what plays when, once trim, freezes
 * and slow stretches apply. One pure mapping shared by the editor preview
 * and the server render, so both play the same video.
 *
 * Source time is the clip's own seconds (what every time in the document
 * is written in); output time is the edited video's seconds, from 0.
 *
 * Rules:
 * - Only the trimmed stretch [trim.start, trim.end] plays.
 * - A slow stretch plays its source seconds at `rate` (0.5 = twice as long).
 * - A freeze at `at` holds that picture for `hold` output seconds, then
 *   playback continues. Several freezes at one time add up. Effects outside
 *   the trim are ignored; a slow stretch crossing a trim edge is cut there.
 */

import type { ClipEdit, Slow } from "./clip-edit.js";

export type TimelinePiece =
  | { kind: "play"; srcFrom: number; srcTo: number; rate: number; outFrom: number; outTo: number }
  | { kind: "hold"; at: number; outFrom: number; outTo: number };

export type Timeline = { pieces: TimelinePiece[]; duration: number; trim: { start: number; end: number } };

/** Where the output is at one output time. `held` = seconds into a freeze, 0 while playing. */
export type Moment = { source: number; output: number; held: number; frozen: boolean; rate: number };

const EPSILON = 1e-6;

export const buildTimeline = (edit: Pick<ClipEdit, "trim" | "time">): Timeline => {
  const start = edit.trim.start;
  const end = Math.max(start, edit.trim.end);
  const slows = edit.time
    .filter((effect): effect is Slow => effect.kind === "slow")
    .map((slow) => ({ from: Math.max(start, slow.from), to: Math.min(end, slow.to), rate: slow.rate }))
    .filter((slow) => slow.to - slow.from > EPSILON)
    .sort((a, b) => a.from - b.from);
  const freezes = edit.time
    .flatMap((effect) => (effect.kind === "freeze" && effect.at >= start - EPSILON && effect.at <= end + EPSILON ? [effect] : []))
    .map((freeze) => ({ at: Math.min(end, Math.max(start, freeze.at)), hold: freeze.hold }))
    .sort((a, b) => a.at - b.at);

  // Every source time where the rate may change or a hold is inserted.
  const cuts = new Set<number>([start, end]);
  for (const slow of slows) cuts.add(slow.from).add(slow.to);
  for (const freeze of freezes) cuts.add(freeze.at);
  const points = [...cuts].sort((a, b) => a - b);

  const rateAt = (from: number, to: number): number => {
    const mid = (from + to) / 2;
    return slows.find((slow) => mid >= slow.from && mid <= slow.to)?.rate ?? 1;
  };

  const pieces: TimelinePiece[] = [];
  let out = 0;
  let freezeIndex = 0;
  const holdsAt = (at: number) => {
    while (freezeIndex < freezes.length && Math.abs(freezes[freezeIndex]!.at - at) <= EPSILON) {
      const hold = freezes[freezeIndex]!.hold;
      pieces.push({ kind: "hold", at, outFrom: out, outTo: out + hold });
      out += hold;
      freezeIndex += 1;
    }
  };
  for (let index = 0; index < points.length; index += 1) {
    const at = points[index]!;
    holdsAt(at);
    const next = points[index + 1];
    if (next === undefined || next - at <= EPSILON) continue;
    const rate = rateAt(at, next);
    const length = (next - at) / rate;
    pieces.push({ kind: "play", srcFrom: at, srcTo: next, rate, outFrom: out, outTo: out + length });
    out += length;
  }
  return { pieces, duration: out, trim: { start, end } };
};

/** The moment at an output time (clamped to the output's length). */
export const momentAtOutput = (timeline: Timeline, output: number): Moment => {
  const t = Math.min(Math.max(0, output), timeline.duration);
  for (const piece of timeline.pieces) {
    if (t > piece.outTo + EPSILON) continue;
    if (piece.kind === "hold") return { source: piece.at, output: t, held: t - piece.outFrom, frozen: true, rate: 0 };
    return { source: piece.srcFrom + (t - piece.outFrom) * piece.rate, output: t, held: 0, frozen: false, rate: piece.rate };
  }
  return { source: timeline.trim.end, output: t, held: 0, frozen: false, rate: 1 };
};

/**
 * The output time at which a source time shows: "first" = the first output
 * moment showing it (the START of a freeze there), "last" = the last (the
 * END of a freeze there). Source times before the trim map to 0 and after
 * it to the output's end.
 */
export const outputAtSource = (timeline: Timeline, source: number, which: "first" | "last" = "first"): number => {
  if (source <= timeline.trim.start) {
    if (which === "first" || source < timeline.trim.start - EPSILON) return 0;
  }
  if (source >= timeline.trim.end + EPSILON) return timeline.duration;
  let found: number | null = null;
  for (const piece of timeline.pieces) {
    if (piece.kind === "hold") {
      if (Math.abs(piece.at - source) <= EPSILON) {
        if (which === "first") return found ?? piece.outFrom;
        found = piece.outTo;
      }
      continue;
    }
    if (source >= piece.srcFrom - EPSILON && source <= piece.srcTo + EPSILON) {
      const at = piece.outFrom + (Math.min(Math.max(source, piece.srcFrom), piece.srcTo) - piece.srcFrom) / piece.rate;
      if (which === "first") return found ?? at;
      found = at;
    } else if (found !== null && which === "last") break;
  }
  return found ?? timeline.duration;
};

/** The moment shown when the source playhead is at `source` (the first output time showing it). */
export const momentAtSource = (timeline: Timeline, source: number): Moment => {
  const output = outputAtSource(timeline, source, "first");
  const moment = momentAtOutput(timeline, output);
  // Outside the trim the editor still wants the exact source frame.
  return { ...moment, source };
};
