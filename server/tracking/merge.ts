/**
 * Merges a new tracking of a clip into its existing tracking document. A
 * run over one stretch (a 3D moment plus its margin, ticket scl-99s.2)
 * replaces everything measured inside the stretch and keeps everything
 * outside it; `ranges` lists what is covered afterwards. A whole-clip run
 * replaces it all (absent `ranges`).
 *
 * People keep their track ids (ticket scl-hyt.1): the new tracks are matched
 * to the old ones on the frames both measured (server/tracking/match.ts)
 * before anything old is dropped, and a match takes the old id. A track that
 * also lived outside the stretch is then one track again with its new part,
 * unless a cut lies between them. A new track without a match gets an id no
 * track of this clip ever had.
 *
 * Where a person measured before is still in the picture but goes by another
 * number now (one of the two runs swapped two players and the boxes cannot say
 * which), the document records it (`renumbered`): from the tracking alone it
 * would look the same as a person who left the picture.
 *
 * An old shot the stretch cuts through is split in two at it, so shots never
 * overlap. Team labels stay consistent: the new run's "team-a"/"team-b" are
 * swapped when its kit colours match the old document's the other way round.
 */

import { highestNamedTrack } from "../../shared/clip-scene3d-tracks.js";
import type { MomentScene } from "../../shared/clip-scene3d.js";
import type { ClipTracking, Shot, Track, TrackRole } from "../../shared/clip-tracking.js";
import { iou } from "./detect.js";
import { BOX_OVERLAP, matchTracks, SWAPPED_FRAMES, type Matched } from "./match.js";

type Range = { from: number; to: number };

const r2 = (value: number): number => Math.round(value * 100) / 100;

const hexToRgb = (hex: string | null): [number, number, number] | null => {
  if (hex === null || !/^#[0-9a-f]{6}$/i.test(hex)) return null;
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

const distance = (a: [number, number, number] | null, b: [number, number, number] | null): number =>
  a === null || b === null ? 0 : Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** The ranges covered by `ranges` minus `cut`, then plus `cut`, sorted and joined. */
const coverAfter = (ranges: Range[], cut: Range): Range[] => {
  const out: Range[] = [];
  for (const range of ranges) {
    if (range.to <= cut.from || range.from >= cut.to) out.push(range);
    else {
      if (range.from < cut.from) out.push({ from: range.from, to: cut.from });
      if (range.to > cut.to) out.push({ from: cut.to, to: range.to });
    }
  }
  out.push(cut);
  out.sort((a, b) => a.from - b.from);
  const joined: Range[] = [];
  for (const range of out) {
    const last = joined.at(-1);
    if (last !== undefined && range.from <= last.to + 0.05) last.to = Math.max(last.to, range.to);
    else joined.push({ ...range });
  }
  return joined.map((range) => ({ from: r2(range.from), to: r2(range.to) }));
};

/** The tracks with their new samples and their parts outside the stretch, under stable ids. */
const joinedTracks = (old: readonly Track[], next: readonly Track[], matches: ReadonlyMap<number, number>, outside: (f: number) => boolean, cutFrames: readonly number[], firstFree: number): Track[] => {
  let free = firstFree;
  const cutBetween = (a: number, b: number): boolean => cutFrames.some((cut) => cut > a && cut <= b);
  const built = (base: Track, id: number, samples: Track["samples"]): Track => ({ ...base, id, samples, firstFrame: samples[0]!.f, lastFrame: samples[samples.length - 1]!.f });
  const continued = new Map([...matches].map(([id, before]) => [before, next.find((track) => track.id === id)!]));
  const out: Track[] = [];
  for (const track of old) {
    const now = continued.get(track.id);
    const kept = track.samples.filter((sample) => outside(sample.f));
    // Role and colour come from the part that saw more of the person.
    const base = now === undefined || kept.length > now.samples.length ? track : now;
    const samples = now === undefined ? kept : [...kept, ...now.samples].sort((a, b) => a.f - b.f);
    const pieces: Track["samples"][] = [];
    for (const sample of samples) {
      const piece = pieces[pieces.length - 1];
      if (piece === undefined || cutBetween(piece[piece.length - 1]!.f, sample.f)) pieces.push([sample]);
      else piece.push(sample);
    }
    // Across a cut nobody is followed: the piece just measured keeps the id (else the first one), any other gets a new one.
    const keeps = now === undefined ? pieces[0] : pieces.find((piece) => piece.some((sample) => sample.f === now.firstFrame));
    for (const piece of pieces) out.push(built(piece === keeps ? base : track, piece === keeps ? track.id : free++, piece));
  }
  for (const track of next) if (!matches.has(track.id)) out.push({ ...track, id: free++ });
  return out.sort((a, b) => a.id - b.id);
};

/**
 * The stretches where an old track's person is still seen, but under another
 * id: on each of these frames nobody has the old id any more, and somebody
 * else's box sits where the old one was. `to` is where that somebody ends.
 */
const renumberedAfter = (old: ClipTracking, tracks: readonly Track[], inside: (f: number) => boolean): NonNullable<ClipTracking["renumbered"]> => {
  const { fps } = old.analysis;
  const byFrame = new Map<number, { id: number; box: Track["samples"][number]["box"] }[]>();
  const framesOf = new Map<number, Set<number>>();
  for (const track of tracks) {
    framesOf.set(track.id, new Set(track.samples.map((sample) => sample.f)));
    for (const sample of track.samples) {
      if (sample.predicted === true || !inside(sample.f)) continue;
      const seen = byFrame.get(sample.f) ?? [];
      seen.push({ id: track.id, box: sample.box });
      byFrame.set(sample.f, seen);
    }
  }
  const found = [...(old.renumbered ?? [])];
  for (const track of old.tracks) {
    const has = framesOf.get(track.id);
    const runs: { other: number; first: number; seen: number }[] = [];
    let open: (typeof runs)[number] | null = null;
    for (const sample of track.samples) {
      if (!inside(sample.f) || sample.predicted === true) continue;
      const other = has?.has(sample.f) === true ? undefined : byFrame.get(sample.f)?.find((candidate) => iou(candidate.box, sample.box) >= BOX_OVERLAP)?.id;
      if (has?.has(sample.f) === true) open = null;
      if (other === undefined) continue;
      if (open === null || open.other !== other) runs.push((open = { other, first: sample.f, seen: 0 }));
      open.seen += 1;
    }
    for (const { other, first, seen } of runs) {
      if (seen < SWAPPED_FRAMES) continue;
      // Up to where the old id comes back, or the other number ends.
      const last = Math.min(tracks.find((candidate) => candidate.id === other)!.lastFrame, ...[...(has ?? [])].filter((f) => f > first).map((f) => f - 1));
      found.push({ track: track.id, from: r2(first / fps), to: r2(last / fps) });
    }
  }
  // One entry per stretch however often it was tracked again.
  const out: typeof found = [];
  for (const entry of found.sort((a, b) => a.track - b.track || a.from - b.from)) {
    const last = out[out.length - 1];
    if (last !== undefined && last.track === entry.track && entry.from <= last.to + 0.05) last.to = Math.max(last.to, entry.to);
    else out.push({ ...entry });
  }
  return out;
};

const withRenumbered = (list: NonNullable<ClipTracking["renumbered"]>): Pick<ClipTracking, "renumbered"> => (list.length === 0 ? {} : { renumbered: list });

/** `scene`: the entries of the clip's 3D scene: the tracks they join as one person, and the ids they still name. */
export const mergeTracking = (old: ClipTracking | null, next: ClipTracking, scene: readonly MomentScene[] = []): ClipTracking => {
  // The highest id this clip ever gave: one the story still names must never come back as someone else.
  const highest = (...known: ClipTracking[]): number => Math.max(highestNamedTrack(scene), ...known.map((doc) => Math.max(doc.lastTrackId ?? 0, ...doc.tracks.map((track) => track.id))));
  if (old === null || old.clipId !== next.clipId) {
    // Nothing to match with. A story left from a tracking that is gone must not land on whoever gets its numbers now.
    const named = highestNamedTrack(scene);
    return named === 0 ? next : { ...next, tracks: next.tracks.map((track) => ({ ...track, id: track.id + named })) };
  }
  const comparable = old.analysis.fps === next.analysis.fps;
  const matched: Matched = comparable ? matchTracks(old.tracks, next.tracks, scene) : { tracks: next.tracks, ids: new Map() };
  const range = next.ranges?.[0];
  if (range === undefined || !comparable) {
    const tracks = joinedTracks(old.tracks, matched.tracks, matched.ids, () => false, [], highest(old) + 1);
    return { ...next, tracks, lastTrackId: highest(old, { ...next, tracks }), ...withRenumbered(comparable ? renumberedAfter(old, tracks, () => true) : []) };
  }
  const fps = next.analysis.fps;
  const lo = Math.round(range.from * fps);
  const hi = Math.round(range.to * fps);
  const outside = (f: number) => f < lo || f > hi;

  // ---- the old document, minus the new stretch ----
  // A shot the new stretch cuts through becomes two shots (before and after it): each keeps the calibrations it was measured with.
  const oldFrames = old.frames.filter((frame) => outside(frame.i));
  const side = (f: number): 0 | 1 => (f < lo ? 0 : 1);
  const partKey = (shot: number, part: 0 | 1) => `${shot}|${part}`;
  const parts = new Map<string, { shot: Shot; part: 0 | 1; frames: number[] }>();
  const oldShot = new Map(old.shots.map((shot) => [shot.index, shot]));
  for (const frame of oldFrames) {
    const shot = oldShot.get(frame.shot);
    if (shot === undefined) continue;
    const key = partKey(frame.shot, side(frame.i));
    const entry = parts.get(key) ?? { shot, part: side(frame.i), frames: [] };
    entry.frames.push(frame.i);
    parts.set(key, entry);
  }
  const nextFirst = new Map(next.shots.map((shot) => [shot.index, shot.firstFrame]));
  type Slot = { key: string; first: number; make: (index: number) => Shot };
  const slots: Slot[] = [
    ...[...parts.entries()].map(([key, entry]): Slot => {
      const firstFrame = Math.min(...entry.frames);
      const lastFrame = Math.max(...entry.frames);
      return {
        key: `old:${key}`,
        first: firstFrame,
        make: (index) => ({ ...entry.shot, index, firstFrame, lastFrame, from: r2(firstFrame / fps), to: r2(lastFrame / fps) }),
      };
    }),
    ...next.shots.map((shot): Slot => ({ key: `new:${shot.index}`, first: nextFirst.get(shot.index) ?? shot.firstFrame, make: (index) => ({ ...shot, index }) })),
  ].sort((a, b) => a.first - b.first);
  const shotIndex = new Map(slots.map((slot, index) => [slot.key, index]));
  const shots: Shot[] = slots.map((slot, index) => slot.make(index));
  const oldShotOf = (shot: number, f: number) => shotIndex.get(`old:${partKey(shot, side(f))}`) ?? 0;

  // ---- team labels: keep the old document's meaning of team-a / team-b ----
  const oa = hexToRgb(old.teams["team-a"]);
  const ob = hexToRgb(old.teams["team-b"]);
  const na = hexToRgb(next.teams["team-a"]);
  const nb = hexToRgb(next.teams["team-b"]);
  const swap = oa !== null && ob !== null && na !== null && nb !== null && distance(na, ob) + distance(nb, oa) < distance(na, oa) + distance(nb, ob);
  const role = (value: TrackRole): TrackRole => (!swap ? value : value === "team-a" ? "team-b" : value === "team-b" ? "team-a" : value);

  // A cut on the stretch's first frame can only be seen from the frame before it, which the new run may not have read.
  const newCuts = new Set(next.cuts.map((cut) => Math.round(cut * fps)));
  const keepsCut = (f: number): boolean => outside(f) || (f === lo && !newCuts.has(f));
  const cuts = [...old.cuts.filter((cut) => keepsCut(Math.round(cut * fps))), ...next.cuts].sort((a, b) => a - b);
  const newShot = (shot: number) => shotIndex.get(`new:${shot}`) ?? 0;
  const frames = [...oldFrames.map((frame) => ({ ...frame, shot: oldShotOf(frame.shot, frame.i) })), ...next.frames.map((frame) => ({ ...frame, shot: newShot(frame.shot) }))].sort(
    (a, b) => a.i - b.i,
  );
  const shotAt = new Map(frames.map((frame) => [frame.i, frame.shot]));
  const tracks = joinedTracks(
    old.tracks,
    matched.tracks.map((track) => ({ ...track, role: role(track.role) })),
    matched.ids,
    outside,
    cuts.map((cut) => Math.round(cut * fps)),
    highest(old) + 1,
  ).map((track) => ({ ...track, shot: shotAt.get(track.firstFrame) ?? track.shot }));
  const ballSamples = [...old.ball.samples.filter((sample) => outside(sample.f)), ...next.ball.samples].sort((a, b) => a.f - b.f);
  const detected = ballSamples.filter((sample) => sample.source === "detected").length;
  const calibrations = [...old.analysis.calibrations.filter((calibration) => !next.analysis.calibrations.some((other) => other.at === calibration.at)), ...next.analysis.calibrations].sort(
    (a, b) => a.at - b.at,
  );
  const covered = old.ranges ?? [{ from: 0, to: old.source.durationSeconds }];
  return {
    ...next,
    analysis: { ...next.analysis, frames: frames.length, calibrations },
    ranges: coverAfter(covered, range),
    cuts,
    shots,
    frames,
    teams: oa !== null && ob !== null ? old.teams : next.teams,
    tracks,
    lastTrackId: Math.max(highest(old), ...tracks.map((track) => track.id)),
    ...withRenumbered(renumberedAfter(old, tracks, (f) => !outside(f))),
    ball: {
      samples: ballSamples,
      note:
        detected === 0
          ? "No ball was found: the detector saw no consistent sports-ball candidates."
          : `Ball found in ${detected} of ${frames.length} frames (${Math.round((detected / Math.max(1, frames.length)) * 100)}%), ${ballSamples.length - detected} more interpolated across gaps up to 12 frames. Pitch positions assume the ball is on the ground.`,
    },
  };
};
