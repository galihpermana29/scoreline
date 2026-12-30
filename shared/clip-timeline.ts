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
 * - A 3D moment [from, to] (ticket scl-99s.2) replaces that stretch with its
 *   3D scene: one piece whose length is the moment's own pacing (fade in,
 *   fly in, the play with its slow motion and freezes, fly out, fade out -
 *   shared/clip-scene3d.ts `momentBeats`); the footage then continues from
 *   `to`. A moment crossing a trim edge is cut there; one shorter than half a
 *   second after the cut plays as footage.
 * - A 3D moment without usable tracking (`cameras`, the stretches with a
 *   measured pitch camera, has nothing inside it; ticket scl-hyt.4) plays as
 *   footage as a whole, exactly as if it were not marked: freezes inside it
 *   hold the footage, and it keeps its sound, zoom, crop and drawings. This
 *   is the only place that decides it, so the preview, the render, the
 *   length and the notes agree.
 * - A freeze strictly inside a 3D moment (ticket scl-45d.4) holds the 3D
 *   play at its instant for its hold (`footageFreezesIn`); a freeze exactly
 *   at a moment's `from` holds the footage before the 3D fades in, one at
 *   its `to` holds the footage after it fades out.
 */

import type { ClipEdit, Moment3d, Slow } from "./clip-edit.js";
import { hasPitchCamera, type TimeRange } from "./clip-tracking.js";
import { beatAt, footageFreezesIn, localAtScene, momentBeats, SAME_INSTANT, sceneFor, type BeatMoment, type Beats, type Scene3d } from "./clip-scene3d.js";

export type TimelinePiece =
  | { kind: "play"; srcFrom: number; srcTo: number; rate: number; outFrom: number; outTo: number }
  | { kind: "hold"; at: number; outFrom: number; outTo: number }
  /** `index`: which 3D moment of the edit (in time order); `beats`: its pacing in its own output seconds. */
  | { kind: "3d"; index: number; from: number; to: number; beats: Beats; outFrom: number; outTo: number };

export type Timeline = { pieces: TimelinePiece[]; duration: number; trim: { start: number; end: number } };

/** Inside a 3D moment: which one, where in its own output, and its beat. */
export type ThreeMoment = { index: number; from: number; to: number; beats: Beats; at: BeatMoment };

/**
 * Where the output is at one output time. `held` = seconds into the hold(s)
 * at this instant (a footage freeze, or a freeze of a 3D moment's play), 0
 * while playing and during a 3D moment's fades and flights.
 * `three` is set inside a 3D moment; `source` is then the 3D scene's clock (the footage
 * frame the cross-fades blend with, and the inset's frame).
 */
export type Moment = { source: number; output: number; held: number; frozen: boolean; rate: number; three?: ThreeMoment };

const EPSILON = 1e-6;
const MIN_MOMENT = 0.5;

/** `cameras`: `pitchCameraRanges` of the clip's tracking (empty when it was never tracked). */
export const buildTimeline = (edit: Pick<ClipEdit, "trim" | "time">, scene: Scene3d | null, cameras: readonly TimeRange[]): Timeline => {
  const start = edit.trim.start;
  const end = Math.max(start, edit.trim.end);
  const moments = edit.time
    .filter((effect): effect is Moment3d => effect.kind === "3d")
    .sort((a, b) => a.from - b.from)
    .map((moment, index) => ({ index, from: Math.max(start, moment.from), to: Math.min(end, moment.to), entry: sceneFor(scene, moment) }))
    .filter((moment) => moment.to - moment.from >= MIN_MOMENT && hasPitchCamera(cameras, moment));
  const insideMoment = (t: number): boolean => moments.some((moment) => t > moment.from + EPSILON && t < moment.to - EPSILON);
  const slows = edit.time
    .filter((effect): effect is Slow => effect.kind === "slow")
    .map((slow) => ({ from: Math.max(start, slow.from), to: Math.min(end, slow.to), rate: slow.rate }))
    .filter((slow) => slow.to - slow.from > EPSILON)
    .sort((a, b) => a.from - b.from);
  // A freeze inside a 3D moment holds its 3D play instead (momentBeats).
  const freezes = edit.time
    .flatMap((effect) => (effect.kind === "freeze" && effect.at >= start - EPSILON && effect.at <= end + EPSILON && !insideMoment(effect.at) ? [effect] : []))
    .map((freeze) => ({ at: Math.min(end, Math.max(start, freeze.at)), hold: freeze.hold }))
    .sort((a, b) => a.at - b.at);

  // Every source time where the rate may change or a hold is inserted.
  const cuts = new Set<number>([start, end]);
  for (const slow of slows) cuts.add(slow.from).add(slow.to);
  for (const freeze of freezes) cuts.add(freeze.at);
  for (const moment of moments) cuts.add(moment.from).add(moment.to);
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
    const moment = moments.find((candidate) => Math.abs(candidate.from - at) <= EPSILON);
    if (moment !== undefined) {
      const beats = momentBeats(moment, moment.entry, footageFreezesIn(edit.time, moment));
      pieces.push({ kind: "3d", index: moment.index, from: moment.from, to: moment.to, beats, outFrom: out, outTo: out + beats.duration });
      out += beats.duration;
      continue;
    }
    if (insideMoment((at + next) / 2)) continue;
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
  let holdsFrom = 0;
  let previous: TimelinePiece | null = null;
  for (const piece of timeline.pieces) {
    // Several freezes at one instant follow each other: `held` counts from the first.
    if (piece.kind === "hold" && !(previous?.kind === "hold" && Math.abs(previous.at - piece.at) <= EPSILON)) holdsFrom = piece.outFrom;
    previous = piece;
    if (t > piece.outTo + EPSILON) continue;
    if (piece.kind === "hold") return { source: piece.at, output: t, held: t - holdsFrom, frozen: true, rate: 0 };
    if (piece.kind === "3d") {
      const at = beatAt(piece.beats, t - piece.outFrom);
      return {
        source: at.scene,
        output: t,
        held: at.beat.kind === "hold" ? at.local - at.beat.outFrom : 0,
        frozen: at.frozen,
        rate: at.rate,
        three: { index: piece.index, from: piece.from, to: piece.to, beats: piece.beats, at },
      };
    }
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
    if (piece.kind === "3d") {
      if (source >= piece.from - EPSILON && source <= piece.to + EPSILON) {
        // The first time the scene shows it; the end of the moment for "last" (the footage continues from `to`).
        if (which === "first") return found ?? piece.outFrom + localAtScene(piece.beats, source);
        found = Math.abs(source - piece.to) <= EPSILON ? piece.outTo : piece.outFrom + localAtScene(piece.beats, source);
      } else if (found !== null && which === "last") break;
      continue;
    }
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

/**
 * The output time at which the holds at a source instant start: the first
 * footage freeze there, or the freeze of a 3D moment's play there (the
 * main play, not a replay); null when nothing holds that instant. The
 * editor's timeline uses it to walk its playhead through a freeze block.
 */
export const holdStartAt = (timeline: Timeline, source: number): number | null => {
  for (const piece of timeline.pieces) {
    if (piece.kind === "hold" && Math.abs(piece.at - source) <= SAME_INSTANT) return piece.outFrom;
    if (piece.kind === "3d" && source > piece.from && source < piece.to) {
      const hold = piece.beats.beats.find((beat) => beat.kind === "hold" && Math.abs(beat.at - source) <= SAME_INSTANT);
      if (hold !== undefined) return piece.outFrom + hold.outFrom;
    }
  }
  return null;
};

/**
 * The source time the editor's timeline shows for a moment: the moment's
 * own, except during a 3D moment's replay (which runs the scene back over
 * seconds already played), where it stays at the moment's end so the
 * playhead never runs backwards.
 */
export const playheadSource = (moment: Moment): number => {
  const beat = moment.three?.at.beat;
  return beat?.kind === "play" && beat.replay ? moment.three!.to : moment.source;
};
