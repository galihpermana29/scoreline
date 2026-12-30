/**
 * Every place a 3D scene names a track of the clip's tracking (ticket
 * scl-hyt.1), with the time it uses it there. Two readers: tracking a
 * stretch again keeps the ids and joined tracks the scene names
 * (server/tracking/), and the planner lists the players a story still names but the tracking no
 * longer has (`missingPlayers`, server/clip-plan.ts).
 *
 * Pure functions only: imported by the server and the app.
 */

import type { MomentScene, Ref } from "./clip-scene3d.js";
import type { TimeRange } from "./clip-tracking.js";

/**
 * One use of a track. `from`..`to`: the source seconds it is used in.
 * `whole`: it is said of the track as a whole (an identity without times,
 * a hidden or merged track, a pass's receiver), not of who it was at a certain time.
 */
export type TrackUse = TimeRange & {
  track: number;
  whole: boolean;
  /** What does not show without the track: "the pass at 0:40.1". */
  shows: string;
  kind: "identity" | "event" | "callout" | "ring" | "measurement" | "mark" | "shot" | "ball" | "hide" | "merge";
};

const NAMED = "their name, number and team";

/** 40.19 -> "0:40.1", as the editor's clock writes it. */
const clock = (seconds: number): string => {
  const tenths = Math.floor(seconds * 10 + 1e-6);
  return `${Math.floor(tenths / 600)}:${((tenths % 600) / 10).toFixed(1).padStart(4, "0")}`;
};

const span = ({ from, to }: TimeRange): string => `${clock(from)} to ${clock(to)}`;

/** Every use of a track in one scene entry. */
export const trackUses = (entry: MomentScene): TrackUse[] => {
  const uses: TrackUse[] = [];
  const add = (kind: TrackUse["kind"], track: number, range: TimeRange, shows: string, whole = false): void => {
    uses.push({ kind, track, from: range.from, to: range.to, shows, whole });
  };
  /** A place that follows a person uses them all the time it shows; one with its own `at` only then. */
  const place = (kind: TrackUse["kind"], at: Ref | undefined, range: TimeRange, shows: string): void => {
    if (at === undefined || !("track" in at)) return;
    add(kind, at.track, at.at === undefined ? range : { from: at.at, to: at.at }, shows);
  };

  for (const identity of entry.identities ?? []) {
    const timed = identity.from !== undefined || identity.to !== undefined;
    const range = { from: identity.from ?? entry.from, to: identity.to ?? entry.to };
    add("identity", identity.track, range, timed ? `${NAMED} from ${span(range)}` : NAMED, !timed);
  }
  for (const event of entry.events ?? []) {
    const at = { from: event.t, to: event.t };
    const shows = `the ${event.kind} at ${clock(event.t)}`;
    if (event.by !== null) add("event", event.by, at, shows);
    // A receiver need not be in the picture yet when the ball is played.
    if (event.to !== undefined) add("event", event.to, entry, shows, true);
  }
  for (const callout of entry.callouts ?? []) add("callout", callout.track, callout, `the callout from ${span(callout)}`);
  for (const ring of entry.rings ?? []) add("ring", ring.track, ring, `the ring from ${span(ring)}`);
  for (const measurement of entry.measurements ?? []) {
    if (measurement.kind === "distance") {
      const shows = `the distance from ${span(measurement)}`;
      place("measurement", measurement.a, measurement, shows);
      place("measurement", measurement.b, measurement, shows);
    } else add("measurement", measurement.track, measurement, `the ${measurement.kind === "run" ? "run line" : "speed"} from ${span(measurement)}`);
  }
  for (const mark of entry.marks ?? []) {
    const shows = `the ${mark.kind} from ${span(mark)}`;
    for (const point of mark.points ?? []) place("mark", point, mark, shows);
    place("mark", mark.at, mark, shows);
  }
  const shots = [...(entry.shots ?? [])].sort((a, b) => a.t - b.t);
  shots.forEach((shot, index) => {
    if (shot.target === undefined || !("track" in shot.target)) return;
    place("shot", shot.target, { from: shot.t, to: Math.max(shot.t, shots[index + 1]?.t ?? entry.to) }, `the camera on them at ${clock(shot.t)}`);
  });
  const corrections = entry.corrections ?? {};
  for (const stretch of corrections.ballWith ?? []) add("ball", stretch.with, stretch, `the ball at their feet from ${span(stretch)}`);
  for (const key of corrections.ball ?? []) if (key.by !== undefined) add("ball", key.by, { from: key.t, to: key.t }, `their touch of the ball at ${clock(key.t)}`);
  for (const track of corrections.hide ?? []) add("hide", track, entry, "", true);
  for (const pair of corrections.merge ?? []) for (const track of pair) add("merge", track, entry, "", true);
  return uses;
};

/** The track a person is kept under, by the entries' merged tracks (chains resolved), as the 3D draws them: `[keep, other]` are one person. */
export const mergedInto = (entries: readonly MomentScene[]): ((track: number) => number) => {
  const kept = new Map(entries.flatMap((entry) => (entry.corrections?.merge ?? []).map(([keep, other]) => [other, keep] as const)));
  return (track) => {
    let at = track;
    for (let guard = 0; guard < 50 && kept.has(at); guard += 1) at = kept.get(at)!;
    return at;
  };
};

/** The highest track id a scene names (0: none), so a new track never takes an id the story still uses. */
export const highestNamedTrack = (entries: readonly MomentScene[]): number =>
  Math.max(0, ...entries.flatMap((entry) => trackUses(entry).map((use) => use.track)));

/** Where one track can be drawn: the stretches of its samples with a pitch position. */
export type TrackSpans = { id: number; spans: TimeRange[] };

/** A player the story names who is not in the tracking when the story uses them, or only up to a point. */
export type MissingPlayer = {
  track: number;
  /**
   * The source second from which they go by another number, because tracking again split them off (ticket scl-hyt.5);
   * null when they are missing altogether.
   */
  from: number | null;
  /** Their label in the story, else their shirt number; null when the story gives neither. */
  name: string | null;
  /** What will not show, in time order. */
  lost: string[];
  /** What may show although the story corrects it, or null. */
  extra: string | null;
};

/** How far from a time a sample still counts as being there (the drawing reaches one analysis frame). */
const NEAR = 0.1;

/** Share of the time a story uses a player from which they count as there: someone running out of the picture at the end is not missing. */
const ENOUGH = 0.5;

const touches = (spans: readonly TimeRange[], range: TimeRange, slack: number): boolean =>
  spans.some((other) => other.from <= range.to + slack && other.to >= range.from - slack);

/** The share of `parts` the spans cover (an instant counts as covered when a sample is near it). */
const covered = (spans: readonly TimeRange[], parts: readonly TimeRange[]): number => {
  const length = parts.reduce((sum, part) => sum + part.to - part.from, 0);
  if (length <= 2 * NEAR) return parts.some((part) => touches(spans, part, NEAR)) ? 1 : 0;
  const there = parts.flatMap((part) => spans.map((other) => Math.max(0, Math.min(part.to, other.to) - Math.max(part.from, other.from))));
  return there.reduce((sum, value) => sum + value, 0) / length;
};

/** The parts of a range the spans leave open. */
const without = (range: TimeRange, spans: readonly TimeRange[]): TimeRange[] => {
  const gaps: TimeRange[] = [];
  let reached = range.from;
  for (const other of [...spans].sort((a, b) => a.from - b.from)) {
    if (other.from > reached) gaps.push({ from: reached, to: Math.min(other.from, range.to) });
    reached = Math.max(reached, other.to);
  }
  if (reached < range.to) gaps.push({ from: reached, to: range.to });
  return gaps.filter((gap) => gap.to > gap.from);
};

const nameOf = (entry: MomentScene, track: number): string | null => {
  const identities = (entry.identities ?? []).filter((identity) => identity.track === track);
  const labels = [...new Set(identities.flatMap((identity) => identity.label ?? []))];
  if (labels.length > 0) return labels.join(" / ");
  const numbers = [...new Set(identities.flatMap((identity) => identity.number ?? []))];
  return numbers.length > 0 ? `No. ${numbers.join(" / ")}` : null;
};

/**
 * The players a moment's story names who are missing from the tracking.
 * Derived from the saved documents alone, so it holds until one of them is
 * put right. `cameras`: the stretches with a pitch camera; a use outside
 * them or outside the moment draws nothing whoever it names, and is not the
 * player's fault (the plan asks for Tracking there). `renumbered`: where the
 * tracking says a person goes by another number than before: someone the
 * story uses there loses their number part of the way, which leaving the
 * picture does not do.
 */
export const missingPlayers = (
  entry: MomentScene | undefined,
  moment: TimeRange,
  tracks: readonly TrackSpans[],
  cameras: readonly TimeRange[],
  renumbered: readonly (TimeRange & { track: number })[],
): MissingPlayer[] => {
  if (entry === undefined) return [];
  const spansOf = new Map(tracks.map((track) => [track.id, track.spans]));
  // Merged tracks are one person: any of them being there is that person being there.
  const root = mergedInto([entry]);
  const personSpans = (track: number): TimeRange[] => [...spansOf].filter(([id]) => root(id) === root(track)).flatMap(([, spans]) => spans);
  const hidden = new Set(entry.corrections?.hide ?? []);

  const shownPart = (use: TrackUse): TimeRange[] => {
    // The ball's corrections reach before the moment: a kick just before it sends the ball into it.
    const bounds = use.kind === "ball" ? { from: Math.min(entry.from, moment.from), to: Math.max(entry.to, moment.to) } : moment;
    return cameras.flatMap((camera) => {
      const from = Math.max(use.from, bounds.from, camera.from);
      const to = Math.min(use.to, bounds.to, camera.to);
      return to >= from ? [{ from, to }] : [];
    });
  };

  const missing = new Map<number, { lost: { at: number; shows: string }[]; extra: string | null }>();
  const at = (track: number) => {
    const known = missing.get(track) ?? { lost: [], extra: null };
    missing.set(track, known);
    return known;
  };
  for (const use of trackUses(entry)) {
    const parts = shownPart(use);
    if (parts.length === 0) continue;
    const exists = spansOf.has(use.track);
    if (use.kind === "hide") {
      if (!exists) at(use.track).extra = "The story hides this track; under a new number it may show again.";
    } else if (use.kind === "merge") {
      // The two tracks may simply be one now: then the one left is there for the whole moment.
      const there = personSpans(use.track);
      const whole = parts.every((part) => there.some((other) => other.from <= part.from + NEAR && other.to >= part.to - NEAR));
      if (!exists && !whole) at(use.track).extra = "The story joins this track to another one; that player may be missing for a part, or show twice.";
    } else if (!hidden.has(use.track) && !(exists && (use.whole ? parts.some((part) => touches(personSpans(use.track), part, NEAR)) : covered(personSpans(use.track), parts) >= ENOUGH))) {
      at(use.track).lost.push({ at: use.from, shows: use.shows });
    }
  }
  // Who goes by another number for a part the story uses them in, and nobody the story gives the same name stands in.
  const from = new Map<number, number>();
  const uses = trackUses(entry)
    .filter((use) => use.kind !== "hide" && use.kind !== "merge" && !hidden.has(use.track) && spansOf.has(use.track))
    // A name without times is drawn through the whole moment, also where it was made longer than its story.
    .map((use) => (use.kind === "identity" && use.whole ? { ...use, from: Math.min(use.from, moment.from), to: Math.max(use.to, moment.to) } : use));
  for (const use of uses) {
    const name = nameOf(entry, use.track);
    const namesakes = name === null ? [] : [...spansOf].filter(([id]) => nameOf(entry, id) === name).flatMap(([, spans]) => spans);
    const there = [...personSpans(use.track), ...namesakes];
    for (const part of shownPart(use)) {
      for (const stretch of renumbered) {
        if (root(stretch.track) !== root(use.track)) continue;
        const gone = without({ from: Math.max(part.from, stretch.from), to: Math.min(part.to, stretch.to) }, there).find((gap) => gap.to - gap.from > NEAR);
        if (gone !== undefined) from.set(use.track, Math.min(from.get(use.track) ?? Infinity, gone.from));
      }
    }
  }
  for (const track of from.keys()) at(track);
  /** An identity split at a time is one loss when every part of it is lost. */
  const identityLost = (track: number, lost: { shows: string }[]): boolean => {
    const parts = trackUses(entry).filter((use) => use.kind === "identity" && use.track === track && shownPart(use).length > 0);
    return parts.length > 1 && parts.every((part) => lost.some(({ shows }) => shows === part.shows));
  };
  return [...missing]
    .sort(([a], [b]) => a - b)
    .map(([track, { lost, extra }]) => ({
      track,
      from: from.get(track) ?? null,
      name: nameOf(entry, track) ?? nameOf(entry, root(track)),
      // In time order; the same words once (an arrow with several points on the same player).
      lost: [...new Set(lost.sort((a, b) => a.at - b.at).map(({ shows }) => (shows.startsWith(NAMED) && identityLost(track, lost) ? NAMED : shows)))],
      extra,
    }));
};
