/**
 * Merges a range tracking (one 3D moment plus its margin, ticket
 * scl-99s.2) into a clip's existing tracking document: everything the old
 * document measured inside the new stretch is replaced, everything outside
 * it stays. `ranges` lists what is covered afterwards (absent = the whole
 * clip, as a whole-clip run writes).
 *
 * Ids never collide: the new run's track ids are moved above the old ones.
 * An old shot (or track) the new stretch cuts through is split in two at
 * it, so shots never overlap and no track jumps over the stretch; the
 * after-half of a split track gets a fresh id above all others.
 * Team labels stay consistent: the new run's "team-a"/"team-b" are swapped
 * when its kit colours match the old document's the other way round.
 */

import type { ClipTracking, Shot, TrackRole } from "../../shared/clip-tracking.js";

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

export const mergeTracking = (old: ClipTracking | null, next: ClipTracking): ClipTracking => {
  const range = next.ranges?.[0];
  if (old === null || range === undefined || old.analysis.fps !== next.analysis.fps || old.clipId !== next.clipId) return next;
  const fps = next.analysis.fps;
  const lo = Math.round(range.from * fps);
  const hi = Math.round(range.to * fps);
  const outside = (f: number) => f < lo || f > hi;

  // ---- the old document, minus the new stretch ----
  // A shot the new stretch cuts through becomes two shots (before and after it), and so does a
  // track that lived on both sides: a shot and a track never jump over the replaced stretch.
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

  // The new run's ids move above the old ones; the after-halves of split tracks go above both.
  const idShift = Math.max(0, ...old.tracks.map((track) => track.id)) + 1;
  let spare = Math.max(idShift, ...next.tracks.map((track) => track.id + idShift + 1));
  const oldTracks = old.tracks.flatMap((track) => {
    const halves = ([0, 1] as const)
      .map((part) => track.samples.filter((sample) => outside(sample.f) && side(sample.f) === part))
      .filter((samples) => samples.length > 0);
    return halves.map((samples, index) => ({
      ...track,
      id: index === 0 ? track.id : spare++,
      samples,
      firstFrame: samples[0]!.f,
      lastFrame: samples.at(-1)!.f,
      shot: oldShotOf(track.shot, samples[0]!.f),
    }));
  });

  // ---- team labels: keep the old document's meaning of team-a / team-b ----
  const oa = hexToRgb(old.teams["team-a"]);
  const ob = hexToRgb(old.teams["team-b"]);
  const na = hexToRgb(next.teams["team-a"]);
  const nb = hexToRgb(next.teams["team-b"]);
  const swap = oa !== null && ob !== null && na !== null && nb !== null && distance(na, ob) + distance(nb, oa) < distance(na, oa) + distance(nb, ob);
  const role = (value: TrackRole): TrackRole => (!swap ? value : value === "team-a" ? "team-b" : value === "team-b" ? "team-a" : value);

  const newShot = (shot: number) => shotIndex.get(`new:${shot}`) ?? 0;
  const frames = [...oldFrames.map((frame) => ({ ...frame, shot: oldShotOf(frame.shot, frame.i) })), ...next.frames.map((frame) => ({ ...frame, shot: newShot(frame.shot) }))].sort(
    (a, b) => a.i - b.i,
  );
  const tracks = [...oldTracks, ...next.tracks.map((track) => ({ ...track, id: track.id + idShift, role: role(track.role), shot: newShot(track.shot) }))];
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
    cuts: [...old.cuts.filter((cut) => outside(Math.round(cut * fps))), ...next.cuts].sort((a, b) => a - b),
    shots,
    frames,
    teams: oa !== null && ob !== null ? old.teams : next.teams,
    tracks,
    ball: {
      samples: ballSamples,
      note:
        detected === 0
          ? "No ball was found: the detector saw no consistent sports-ball candidates."
          : `Ball found in ${detected} of ${frames.length} frames (${Math.round((detected / Math.max(1, frames.length)) * 100)}%), ${ballSamples.length - detected} more interpolated across gaps up to 12 frames. Pitch positions assume the ball is on the ground.`,
    },
  };
};
