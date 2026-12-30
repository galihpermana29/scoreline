/**
 * Gives the people of a stretch that is tracked again their old track ids
 * (ticket scl-hyt.1). Both runs looked at the same pixels with the same
 * detector, so the same person has nearly the same box on every frame both
 * runs detected them: measured on the owner's clips, the boxes of a true
 * match coincide exactly. What can differ is the tracker's bookkeeping:
 * where it loses a person, or swaps two at a collision.
 *
 * It must never put a name on the wrong person, so a new track without
 * clear evidence stays unmatched and gets a new id:
 *
 * - only detected samples count; predicted ones are guesses;
 * - a frame agrees when the two boxes overlap by `BOX_OVERLAP`;
 * - a pair needs `MIN_AGREEING` agreeing frames, on at least `MIN_SHARE` of
 *   the frames where both were detected;
 * - pairs are one-to-one, by the best total over the whole stretch, and each
 *   must beat every other candidate of either track by `CLEAR_MARGIN`
 *   (tracks the 3D scene joins as one person are no rivals of each other: the
 *   new run may well follow that person in one piece);
 * - a matched track keeps the id only while it is that person: from where it
 *   sits on somebody else's old boxes (one of the two runs swapped them, and
 *   the boxes cannot say which), that part goes by another id.
 */

import { mergedInto } from "../../shared/clip-scene3d-tracks.js";
import type { MomentScene } from "../../shared/clip-scene3d.js";
import type { Track } from "../../shared/clip-tracking.js";
import { iou } from "./detect.js";
import { assignMax } from "./tracker.js";

/** Intersection over union from which two boxes on one frame are the same person. */
export const BOX_OVERLAP = 0.5;
/** Agreeing frames a match needs. */
export const MIN_AGREEING = 5;
/** Share of the frames with both detected that must agree. */
export const MIN_SHARE = 0.6;
/** How many times the agreeing frames of the next best candidate a match needs. */
export const CLEAR_MARGIN = 1.5;
/** Frames in a row on another person's old boxes from which a matched track is no longer the person it was matched to. */
export const SWAPPED_FRAMES = 3;

/** What two tracks have in common: on every frame where both were detected, whether their boxes agree. */
type Shared = { frames: Map<number, boolean>; agreeing: number };

const compare = (old: ReadonlyMap<number, Track["samples"][number]>, next: Track): Shared => {
  const frames = new Map<number, boolean>();
  let agreeing = 0;
  for (const sample of next.samples) {
    const before = sample.predicted === true ? undefined : old.get(sample.f);
    if (before === undefined) continue;
    const agrees = iou(before.box, sample.box) >= BOX_OVERLAP;
    frames.set(sample.f, agrees);
    if (agrees) agreeing += 1;
  }
  return { frames, agreeing };
};

/**
 * A part of a matched track that is somebody else by the old boxes:
 * `other` is that old track, `frames` where it starts and ends.
 */
type Swapped = { other: number; first: number; last: number };

/** Where a new track matched to old track `row` sits on another person's old boxes instead (`column`: its comparison with every old track). */
const swappedParts = (track: Track, column: readonly Shared[], row: number, strangers: readonly number[]): Swapped[] => {
  const parts: (Swapped & { seen: number })[] = [];
  let away = false;
  for (const { f } of track.samples) {
    const other = column[row]!.frames.get(f) === true ? undefined : strangers.find((at) => column[at]!.frames.get(f) === true);
    if (column[row]!.frames.get(f) === true) away = false;
    else if (other !== undefined && !(away && parts[parts.length - 1]!.other === other)) {
      parts.push({ other, first: f, last: f, seen: 0 });
      away = true;
    }
    if (!away) continue;
    // Frames without evidence (hidden, or never measured before) go with the person seen last.
    const part = parts[parts.length - 1]!;
    part.last = f;
    if (other !== undefined) part.seen += 1;
  }
  return parts.filter((part) => part.seen >= SWAPPED_FRAMES);
};

/** The new tracks (one split where it swaps persons) and, by new id, the old id each continues. */
export type Matched = { tracks: Track[]; ids: Map<number, number> };

/**
 * Matches the tracks of a new run to the clip's old ones. `old`: the
 * clip's tracks before the run (samples outside the stretch never coincide
 * with a new one). `scene`: the entries of the clip's 3D scene, for the
 * tracks they join as one person.
 */
export const matchTracks = (old: readonly Track[], next: readonly Track[], scene: readonly MomentScene[]): Matched => {
  const ids = new Map<number, number>();
  if (old.length === 0 || next.length === 0) return { tracks: [...next], ids };
  const personOf = mergedInto(scene);
  const shared = old.map((track) => {
    const seen = new Map(track.samples.flatMap((sample) => (sample.predicted === true ? [] : [[sample.f, sample] as const])));
    return next.map((candidate) => compare(seen, candidate));
  });
  for (const { row, col, weight } of assignMax(shared.map((line) => line.map((pair) => pair.agreeing)))) {
    const person = personOf(old[row]!.id);
    const rival = Math.max(
      0,
      ...shared[row]!.filter((_, at) => at !== col).map((other) => other.agreeing),
      ...shared.filter((_, at) => personOf(old[at]!.id) !== person).map((line) => line[col]!.agreeing),
    );
    if (weight < MIN_AGREEING || weight < shared[row]![col]!.frames.size * MIN_SHARE || weight < rival * CLEAR_MARGIN) continue;
    ids.set(next[col]!.id, old[row]!.id);
  }
  // A person followed in one piece now goes by the id the scene keeps them under, unless another new track has it.
  const taken = new Set(ids.values());
  for (const [id, before] of ids) {
    const kept = personOf(before);
    const row = old.findIndex((track) => track.id === kept);
    const col = next.findIndex((track) => track.id === id);
    if (kept === before || taken.has(kept) || row < 0 || shared[row]![col]!.agreeing < MIN_AGREEING) continue;
    ids.set(id, kept);
    taken.delete(before);
    taken.add(kept);
  }

  let free = Math.max(...next.map((track) => track.id)) + 1;
  const tracks = next.flatMap((track, col): Track[] => {
    const before = ids.get(track.id);
    if (before === undefined) return [track];
    const column = shared.map((line) => line[col]!);
    // The matched person's own old tracks count as one; everyone else is a stranger.
    const own = old.flatMap((candidate, at) => (personOf(candidate.id) === personOf(before) ? [at] : []));
    const mine: Shared = { agreeing: 0, frames: new Map(own.flatMap((at) => [...column[at]!.frames].filter(([, agrees]) => agrees))) };
    const parts = swappedParts(track, [...column, mine], column.length, old.flatMap((_, at) => (own.includes(at) ? [] : [at])));
    const cut = (samples: Track["samples"], id: number): Track => ({ ...track, id, samples, firstFrame: samples[0]!.f, lastFrame: samples[samples.length - 1]!.f });
    const within = (f: number, part: Swapped) => f >= part.first && f <= part.last;
    const swapped = parts.map((part): Track => {
      const id = free++;
      // An old track nobody else continues: the new run joined what the old one kept apart, and that part keeps its own id.
      const other = old[part.other]!.id;
      if (!taken.has(other)) {
        ids.set(id, other);
        taken.add(other);
      }
      return cut(track.samples.filter((sample) => within(sample.f, part)), id);
    });
    return [cut(track.samples.filter((sample) => !parts.some((part) => within(sample.f, part))), track.id), ...swapped];
  });
  return { tracks, ids };
};
