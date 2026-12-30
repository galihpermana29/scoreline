/**
 * Person tracker (docs/clip-tracking-format.md "Tracks"): ByteTrack-style
 * association with camera-motion compensation.
 *
 * - Every live track's box is first moved by the camera's frame-to-frame
 *   homography (a pan shifts every player at once), then by its own
 *   smoothed velocity.
 * - Confident detections (score >= 0.5) are matched first, against every
 *   track including lost ones; the leftover tracks, lost ones included,
 *   then try the weak detections (0.3..0.5) - the low-score second pass
 *   that keeps ids through partial occlusions and finds a hidden player
 *   again as they come back out.
 * - Similarity is the IoU of boxes enlarged by 30% (small far players
 *   barely overlap their own prediction otherwise), matched greedily from
 *   the best pair down. A lost track's box grows the longer it is lost (a
 *   player keeps moving behind the one hiding them), and it takes back only
 *   a detection whose shirt colour is close to its own: in a duel the
 *   player in front must not hand over the hidden one's id. A track lost
 *   for five frames or more then also searches the untaken detections by
 *   foot distance (in body heights, growing with the time lost) with a
 *   strict shirt-colour gate.
 * - On losing sight, a track travels at the median of its last ten foot
 *   steps (one merged box must not fling it), slowing by 5% per frame.
 * - A lost track is carried on by its prediction (marked predicted) for up
 *   to two seconds of being unseen inside the picture (an occlusion); out
 *   of the picture it is carried for as long as it stays out. Found again,
 *   its predicted boxes are corrected towards where it reappeared; never
 *   found again, it ends at its last detection - unless the shot (or the
 *   analysed stretch) ends first, when it stays alive to the end on its
 *   prediction (ticket scl-7rb.20).
 * - Tracks never cross a shot cut.
 * - `joinTracks` (re-identification) then joins a track that starts within
 *   two seconds of one ending, on the same team and near where the first
 *   one would be by then, under the FIRST track's id, filling the gap.
 */

import type { Mat3 } from "../../shared/clip-pitch.js";
import { project } from "./geometry.js";
import type { Detection } from "./detect.js";
import { labDistance, type Lab } from "./teams.js";

export type TrackedSample = { frame: number; detection: Detection | null; box: [number, number, number, number] };
export type RawTrack = { id: number; shot: number; samples: TrackedSample[] };

const HIGH = 0.5;
const MATCH_HIGH = 0.2;
const MATCH_LOW = 0.3;
/** How long (seconds) a lost track is carried on its prediction before it ends. */
export const LOST_SECONDS = 2;
const MIN_DETECTED = 8;
/** Per frame lost, a track's own velocity keeps this share (0.95: it travels on about 19 frames' worth of its last speed). */
const LOST_DECAY = 0.95;
/** How many recent steps a track's pace is the median of. */
const STEP_MEMORY = 10;
/** A weak box under this share of the track's height is the body partly hidden. */
const PARTIAL = 0.75;
const BUFFER = 0.3;
/** A lost track finds a detection whose feet are within this many body heights of its predicted feet, growing per frame lost up to the max. */
const LOST_REACH = 0.4;
const LOST_GROW = 0.03;
const LOST_REACH_MAX = 1.2;
const LOST_FAR = 5;
/** A lost track's box (for overlap) grows by this share of its size per frame lost, up to LOST_BUFFER_MAX. */
const LOST_BUFFER_GROW = 0.03;
const LOST_BUFFER_MAX = 1;
/** CIELAB distance above which a detection's shirt cannot be a lost track's (red vs blue kits are 50-60 apart). */
const COLOUR_GATE = 40;
/** Shirt colours a track remembers (their per-channel median is its colour). */
const COLOUR_MEMORY = 25;

type Live = {
  id: number;
  box: [number, number, number, number];
  vx: number;
  vy: number;
  lost: number;
  /** Frames lost while its predicted box was inside the picture (where it should have been seen). */
  unseen: number;
  samples: TrackedSample[];
  /** Boxes predicted while lost, kept until the track is found again. */
  pending: TrackedSample[];
  colours: Lab[];
  colour: Lab | null;
  /** Its last per-frame movements at the feet beyond the camera's (pixels), newest last. */
  steps: [number, number][];
};

const buffered = (box: readonly number[], share = BUFFER): [number, number, number, number] => {
  const w = (box[2]! - box[0]!) * share;
  const h = (box[3]! - box[1]!) * share;
  return [box[0]! - w, box[1]! - h, box[2]! + w, box[3]! + h];
};

const overlap = (a: readonly number[], b: readonly number[]): number => {
  const x1 = Math.max(a[0]!, b[0]!);
  const y1 = Math.max(a[1]!, b[1]!);
  const x2 = Math.min(a[2]!, b[2]!);
  const y2 = Math.min(a[3]!, b[3]!);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = (a[2]! - a[0]!) * (a[3]! - a[1]!) + (b[2]! - b[0]!) * (b[3]! - b[1]!) - inter;
  return union > 0 ? inter / union : 0;
};

/** Moves a pixel box by a normalised homography (its corners, then their bounding box, keeping its size steady). */
const warpBox = (box: readonly number[], motion: Mat3 | null, width: number, height: number): [number, number, number, number] => {
  if (motion === null) return [box[0]!, box[1]!, box[2]!, box[3]!];
  const cx = (box[0]! + box[2]!) / 2;
  const by = box[3]!;
  const moved = project(motion, [cx / width, by / height]);
  const top = project(motion, [cx / width, box[1]! / height]);
  if (moved === null || top === null) return [box[0]!, box[1]!, box[2]!, box[3]!];
  const h = (moved[1] - top[1]) * height;
  const scale = h > 0 ? h / (box[3]! - box[1]!) : 1;
  const w = (box[2]! - box[0]!) * scale;
  const x = moved[0] * width;
  const y = moved[1] * height;
  return [x - w / 2, y - h, x + w / 2, y];
};

const medianLab = (colours: Lab[]): Lab | null => {
  if (colours.length === 0) return null;
  const mid = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
  return [mid(colours.map((c) => c[0])), mid(colours.map((c) => c[1])), mid(colours.map((c) => c[2]))];
};

/**
 * Maximum-weight assignment (Hungarian) over an n x m weight matrix of
 * non-negative similarities; pairs with weight <= 0 are left unmatched.
 */
export const assignMax = (weights: number[][]): { row: number; col: number; weight: number }[] => {
  const rows = weights.length;
  if (rows === 0) return [];
  const cols = weights[0]!.length;
  if (cols === 0) return [];
  const size = Math.max(rows, cols);
  let top = 0;
  for (let i = 0; i < rows; i += 1) for (let j = 0; j < cols; j += 1) top = Math.max(top, weights[i]![j]!);
  const weight = (i: number, j: number): number => (i < rows && j < cols ? weights[i]![j]! : 0);
  const u = new Array<number>(size + 1).fill(0);
  const v = new Array<number>(size + 1).fill(0);
  const p = new Array<number>(size + 1).fill(0);
  const way = new Array<number>(size + 1).fill(0);
  for (let i = 1; i <= size; i += 1) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(size + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Array<boolean>(size + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0]!;
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      for (let j = 1; j <= size; j += 1) {
        if (used[j]) continue;
        const cur = top - weight(i0 - 1, j - 1) - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }
      for (let j = 0; j <= size; j += 1) {
        if (used[j]) {
          u[p[j]!] = (u[p[j]!] ?? 0) + delta;
          v[j] = (v[j] ?? 0) - delta;
        } else {
          minv[j] = (minv[j] ?? Infinity) - delta;
        }
      }
      j0 = j1;
    } while (p[j0]! !== 0);
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }
  const out: { row: number; col: number; weight: number }[] = [];
  for (let j = 1; j <= size; j += 1) {
    const i = p[j]!;
    if (i >= 1 && i <= rows && j <= cols) {
      const w = weights[i - 1]![j - 1]!;
      if (w > 0) out.push({ row: i - 1, col: j - 1, weight: w });
    }
  }
  return out;
};

/** Globally optimal assignment of scored track-detection pairs (once greedily best-first, now Hungarian). */
const pick = (pairs: { track: Live; detection: Detection; similarity: number }[]): [Live, Detection][] => {
  if (pairs.length === 0) return [];
  const tracks = [...new Set(pairs.map((pair) => pair.track))];
  const detections = [...new Set(pairs.map((pair) => pair.detection))];
  const weights = tracks.map(() => new Array<number>(detections.length).fill(0));
  for (const pair of pairs) {
    const r = tracks.indexOf(pair.track);
    const c = detections.indexOf(pair.detection);
    weights[r]![c] = Math.max(weights[r]![c]!, pair.similarity);
  }
  return assignMax(weights).map(({ row, col }) => [tracks[row]!, detections[col]!] as [Live, Detection]);
};

/**
 * Tracks to detections by the IoU of their enlarged boxes (at least `threshold`). A lost track's box
 * is enlarged more the longer it is lost, and it refuses a detection whose shirt colour is far from its own.
 */
const matchBoxes = (tracks: Live[], predicted: Map<Live, number[]>, detections: Detection[], threshold: number, colourOf: (detection: Detection) => Lab | null): [Live, Detection][] => {
  const pairs: { track: Live; detection: Detection; similarity: number }[] = [];
  for (const track of tracks) {
    const box = buffered(predicted.get(track)!, track.lost === 0 ? BUFFER : Math.min(LOST_BUFFER_MAX, BUFFER + LOST_BUFFER_GROW * track.lost));
    for (const detection of detections) {
      if (track.lost > 0 && !sameShirt(track, detection, colourOf, false)) continue;
      const similarity = overlap(box, buffered(detection.box));
      if (similarity >= threshold) pairs.push({ track, detection, similarity });
    }
  }
  return pick(pairs);
};

/** False when the detection's shirt colour is far from the track's own; `strict` also refuses an unreadable one. */
const sameShirt = (track: Live, detection: Detection, colourOf: (detection: Detection) => Lab | null, strict: boolean): boolean => {
  const colour = colourOf(detection);
  if (track.colour === null || colour === null) return !strict;
  return labDistance(colour, track.colour) <= COLOUR_GATE;
};

/**
 * The last chance of a track lost for a while (LOST_FAR frames or more), among detections no other
 * track took: by how far a detection's feet are from the prediction's, in body heights, within
 * LOST_REACH plus LOST_GROW per frame lost (a hidden player keeps moving), at most LOST_REACH_MAX.
 * Only a detection with a readable shirt close to the track's own colour.
 */
const matchLost = (tracks: Live[], predicted: Map<Live, number[]>, detections: Detection[], colourOf: (detection: Detection) => Lab | null): [Live, Detection][] => {
  const pairs: { track: Live; detection: Detection; similarity: number }[] = [];
  for (const track of tracks) {
    const box = predicted.get(track)!;
    const height = Math.max(1, box[3]! - box[1]!);
    const reach = Math.min(LOST_REACH_MAX, LOST_REACH + LOST_GROW * track.lost);
    for (const detection of detections) {
      if (!sameShirt(track, detection, colourOf, true)) continue;
      const ratio = (detection.box[3] - detection.box[1]) / height;
      if (ratio < 0.5 || ratio > 2) continue;
      const apart = Math.hypot((detection.box[0] + detection.box[2]) / 2 - (box[0]! + box[2]!) / 2, detection.box[3] - box[3]!) / height;
      if (apart <= reach) pairs.push({ track, detection, similarity: 1 - apart / reach });
    }
  }
  return pick(pairs);
};

/**
 * The predicted boxes of a track found again, moved towards where it reappeared: the miss
 * between its last prediction and the detection is spread over the gap, nothing at its start,
 * all of it at its end (the camera's motion in the boxes is kept).
 */
const corrected = (pending: TrackedSample[], last: readonly number[], found: readonly number[]): TrackedSample[] => {
  const miss = [found[0]! - last[0]!, found[1]! - last[1]!, found[2]! - last[2]!, found[3]! - last[3]!];
  return pending.map((sample, index) => {
    const share = (index + 1) / (pending.length + 1);
    return { ...sample, box: sample.box.map((value, k) => value + miss[k]! * share) as [number, number, number, number] };
  });
};

/**
 * Tracks people through one shot. `detections[f]` are frame f's people,
 * `motion[f]` takes frame f-1 to f (normalised; null when unknown),
 * `colourOf` a detection's shirt colour (null when unreadable).
 */
export const trackShot = (
  shot: number,
  firstFrame: number,
  lastFrame: number,
  detections: Detection[][],
  motion: (Mat3 | null)[],
  width: number,
  height: number,
  fps: number,
  colourOf: (detection: Detection) => Lab | null,
  nextId: () => number,
): RawTrack[] => {
  const maxLost = Math.round(LOST_SECONDS * fps);
  let live: Live[] = [];
  const done: Live[] = [];
  for (let f = firstFrame; f <= lastFrame; f += 1) {
    const move = f === firstFrame ? null : (motion[f] ?? null);
    const predicted = new Map<Live, number[]>();
    for (const track of live) {
      const warped = warpBox(track.box, move, width, height);
      predicted.set(track, [warped[0] + track.vx, warped[1] + track.vy, warped[2] + track.vx, warped[3] + track.vy]);
    }
    const found = detections[f] ?? [];
    const high = found.filter((detection) => detection.score >= HIGH);
    const low = found.filter((detection) => detection.score < HIGH);
    const first = matchBoxes(live, predicted, high, MATCH_HIGH, colourOf);
    const matched = new Set(first.map(([track]) => track));
    const second = matchBoxes(live.filter((track) => !matched.has(track)), predicted, low, MATCH_LOW, colourOf);
    for (const [track] of second) matched.add(track);
    const taken = new Set([...first, ...second].map(([, detection]) => detection));
    const far = matchLost(
      live.filter((track) => !matched.has(track) && track.lost >= LOST_FAR),
      predicted,
      found.filter((detection) => !taken.has(detection)),
      colourOf,
    );
    const updates = [...first, ...second, ...far];
    const updated = new Set<Live>();
    for (const [track, detection] of updates) {
      const before = predicted.get(track)!;
      // A box much shorter than the body it continues is that body partly hidden (the near player in
      // front covers the legs): the body keeps its height under the box's top, so a prediction from
      // here keeps its feet, and its velocity is left alone (the cut box's centre jumps).
      const height = track.box[3] - track.box[1];
      const partial = detection.score < HIGH && detection.box[3] - detection.box[1] < PARTIAL * height;
      const body: [number, number, number, number] = partial
        ? [detection.box[0], detection.box[1], detection.box[2], detection.box[1] + height]
        : [...detection.box];
      if (track.lost > 0) {
        // Back after a gap: its velocity starts again from here, its gap leans towards where it came back.
        track.samples.push(...corrected(track.pending, before, body));
        track.vx = 0;
        track.vy = 0;
      } else if (!partial) {
        // Measured at the feet: a body that bends or falls changes its box's centre, not where it stands.
        const feet = [(body[0] + body[2]) / 2, body[3]];
        const was = [(before[0]! + before[2]!) / 2 - track.vx, before[3]! - track.vy];
        track.vx = track.vx * 0.6 + (feet[0]! - was[0]!) * 0.4;
        track.vy = track.vy * 0.6 + (feet[1]! - was[1]!) * 0.4;
        track.steps.push([feet[0]! - was[0]!, feet[1]! - was[1]!]);
        if (track.steps.length > STEP_MEMORY) track.steps.shift();
      }
      track.box = body;
      track.pending = [];
      track.lost = 0;
      track.unseen = 0;
      track.samples.push({ frame: f, detection, box: [...detection.box] });
      const colour = colourOf(detection);
      if (colour !== null) {
        track.colours.push(colour);
        if (track.colours.length > COLOUR_MEMORY) track.colours.shift();
        track.colour = medianLab(track.colours);
      }
      updated.add(track);
    }
    const next: Live[] = [];
    for (const track of live) {
      if (updated.has(track)) {
        next.push(track);
        continue;
      }
      track.lost += 1;
      if (track.lost === 1 && track.steps.length > 0) {
        // Lost: it carries on at its typical recent pace (a median, so the last few boxes of a body
        // being covered or falling do not throw it), re-predicted from where it was last seen.
        const mid = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
        const pace: [number, number] = [mid(track.steps.map((step) => step[0])), mid(track.steps.map((step) => step[1]))];
        const shifted = predicted.get(track)!;
        predicted.set(track, [shifted[0]! - track.vx + pace[0], shifted[1]! - track.vy + pace[1], shifted[2]! - track.vx + pace[0], shifted[3]! - track.vy + pace[1]]);
        track.vx = pace[0];
        track.vy = pace[1];
      }
      const box = predicted.get(track)!;
      track.box = [box[0]!, box[1]!, box[2]!, box[3]!];
      // A lost track coasts on the camera and on its own velocity, which slowly dies away (a hidden
      // player keeps running for a while, a standing one stays put).
      track.vx *= LOST_DECAY;
      track.vy *= LOST_DECAY;
      track.pending.push({ frame: f, detection: null, box: [...track.box] });
      // Out of the picture nobody can be seen: only time lost inside it counts towards the end.
      const outOfFrame = box[2]! < 0 || box[0]! > width || box[3]! < 0 || box[1]! > height;
      if (!outOfFrame) track.unseen += 1;
      if (track.unseen > maxLost) done.push(track);
      else next.push(track);
    }
    const used = new Set(updates.map(([, detection]) => detection));
    for (const detection of high) {
      if (used.has(detection)) continue;
      const colour = colourOf(detection);
      next.push({
        id: 0,
        box: [...detection.box],
        vx: 0,
        vy: 0,
        lost: 0,
        unseen: 0,
        samples: [{ frame: f, detection, box: [...detection.box] }],
        pending: [],
        colours: colour === null ? [] : [colour],
        colour,
        steps: [],
      });
    }
    live = next;
  }
  // Still alive when the shot ends: never shown to have gone, so carried to the end on its prediction.
  for (const track of live) track.samples.push(...track.pending);
  done.push(...live);
  const out: RawTrack[] = [];
  for (const track of done.sort((a, b) => a.samples[0]!.frame - b.samples[0]!.frame)) {
    const detected = track.samples.filter((sample) => sample.detection !== null).length;
    if (detected < MIN_DETECTED) continue;
    out.push({ id: nextId(), shot, samples: track.samples });
  }
  return out;
};

/** What `joinTracks` needs to know about a track and the frames it lives in. */
export type JoinInput = {
  tracks: RawTrack[];
  /** Each track's role (same order as `tracks`): only tracks of the same team are joined. */
  roles: string[];
  /** A sample's pitch position (metres), null when its frame is uncalibrated. */
  pitchOf: (sample: TrackedSample) => [number, number] | null;
  /** Frame f's pitch -> picture mapping (normalised picture), null when uncalibrated. */
  toImage: (f: number) => Mat3 | null;
  width: number;
  height: number;
  fps: number;
  /** Optional shirt colour per track: a join refuses two tracks whose colours are far apart. */
  colourOf?: (track: RawTrack) => Lab | null;
};

/** The longest gap (seconds) between a track's end and another's start that can still be one person. */
const JOIN_SECONDS = 5;
const JOIN_COLOUR = 35;
/** How far (metres) from where they were heading a person can come back: this much plus JOIN_SPEED per second. Room for slowing down, turning and measuring badly, not a top speed. */
const JOIN_BASE = 1.5;
const JOIN_SPEED = 3;
/**
 * How their own run is carried on over the gap: its speed is read from the last `samples` located samples and
 * goes on for at most `seconds`. Someone hidden inside the picture keeps running behind the player in front, and
 * the last few samples before that are partly covered and slow (ticket scl-hyt.7.1: a scorer hidden for 1.6 s at
 * 5.6 m/s was missed with the short carry). Someone who left the picture may have done anything out there, and
 * whoever comes in next is often a team-mate, so their run counts for little. Someone hidden may also have stopped
 * short (a tackle), so they are looked for all along the way between the two.
 */
const JOIN_CARRY = { hidden: { samples: 15, seconds: 2 }, left: { samples: 5, seconds: 0.5 } } as const;
/** A box this close (share of the picture) to the left, right or bottom edge belongs to someone leaving or entering the picture. */
const JOIN_EDGE = 0.01;
/** A join is refused when another track that was there at the same time fits this nearly as well (in shares of the allowed distance). */
const JOIN_MARGIN = 0.15;

/** Whether a sample's box stands clear of the picture's edges. */
const inPicture = ({ width, height }: Pick<JoinInput, "width" | "height">, { box }: TrackedSample): boolean =>
  box[0] > JOIN_EDGE * width && box[2] < (1 - JOIN_EDGE) * width && box[3] < (1 - JOIN_EDGE) * height;

/** Mean pitch position of the first or last few located samples of a track, with its velocity there (m/s). */
const endOf = (input: JoinInput, track: RawTrack, side: "start" | "end", samples: number = JOIN_CARRY.left.samples): { at: [number, number]; velocity: [number, number]; frame: number } | null => {
  const located = track.samples.filter((sample) => sample.detection !== null).map((sample) => ({ frame: sample.frame, at: input.pitchOf(sample) }));
  const known = located.filter((entry): entry is { frame: number; at: [number, number] } => entry.at !== null);
  if (known.length === 0) return null;
  const run = side === "end" ? known.slice(-5) : known.slice(0, 5);
  const at: [number, number] = [run.reduce((s, e) => s + e.at[0], 0) / run.length, run.reduce((s, e) => s + e.at[1], 0) / run.length];
  const moving = side === "end" ? known.slice(-samples) : known.slice(0, samples);
  const a = moving[0]!;
  const b = moving.at(-1)!;
  const dt = (b.frame - a.frame) / input.fps;
  const velocity: [number, number] = dt > 0 ? [(b.at[0] - a.at[0]) / dt, (b.at[1] - a.at[1]) / dt] : [0, 0];
  return { at, velocity, frame: side === "end" ? b.frame : a.frame };
};

/** Where a track's person would be at a frame after they were lost, their own run carried on, and how long after that is. */
const carriedTo = (input: JoinInput, track: RawTrack, frame: number, carry: { samples: number; seconds: number }): { at: [number, number]; seconds: number } | null => {
  const end = endOf(input, track, "end", carry.samples);
  if (end === null) return null;
  const seconds = (frame - end.frame) / input.fps;
  const run = Math.min(seconds, carry.seconds);
  return { at: [end.at[0] + end.velocity[0] * run, end.at[1] + end.velocity[1] * run], seconds };
};

/** Metres from a point to the nearest point between two others. */
const toSegment = (point: [number, number], from: [number, number], to: [number, number]): number => {
  const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
  const length = dx * dx + dy * dy;
  const share = length === 0 ? 0 : Math.max(0, Math.min(1, ((point[0] - from[0]) * dx + (point[1] - from[1]) * dy) / length));
  return Math.hypot(point[0] - from[0] - dx * share, point[1] - from[1] - dy * share);
};

/**
 * Re-identification (ticket scl-7rb.20): a track that ends and another of the same team that
 * starts close by within JOIN_SECONDS - close to where the first one was heading - are one person
 * the tracker lost (an occlusion longer than it could bridge, or a re-detection too far from its
 * prediction). They are joined under the first one's id, the gap filled with predicted samples
 * along the straight line on the pitch between the two (seen through each frame's camera).
 * Greedy, closest pairs first, and never when someone else who was there at the same time fits
 * nearly as well; a joined track can be joined again.
 */
export const joinTracks = (input: JoinInput): { tracks: RawTrack[]; roles: string[]; joins: { kept: number; joined: number; gap: number; metres: number }[] } => {
  let tracks = input.tracks.map((track) => ({ ...track, samples: [...track.samples] }));
  let roles = [...input.roles];
  const joins: { kept: number; joined: number; gap: number; metres: number }[] = [];
  for (let round = 0; round < 50; round += 1) {
    const pairs: { a: number; b: number; cost: number; gap: number; metres: number }[] = [];
    for (let a = 0; a < tracks.length; a += 1) {
      const ta = tracks[a]!;
      // Its trailing predicted samples (a tail carried to the shot's end) give way to the track it joins.
      const lastSeen = seen(ta).at(-1)!;
      const lastA = lastSeen.frame;
      for (let b = 0; b < tracks.length; b += 1) {
        const tb = tracks[b]!;
        if (a === b || ta.shot !== tb.shot || roles[a] !== roles[b] || roles[a] === "unknown") continue;
        if (input.colourOf) {
          const colourA = input.colourOf(ta);
          const colourB = input.colourOf(tb);
          if (colourA !== null && colourB !== null && labDistance(colourA, colourB) > JOIN_COLOUR) continue;
        }
        const firstB = tb.samples[0]!.frame;
        const gap = firstB - lastA;
        if (gap < 1 || gap > JOIN_SECONDS * input.fps) continue;
        const startB = endOf(input, tb, "start");
        if (startB === null) continue;
        const near = carriedTo(input, ta, startB.frame, JOIN_CARRY.left);
        const far = inPicture(input, lastSeen) && inPicture(input, tb.samples[0]!) ? carriedTo(input, ta, startB.frame, JOIN_CARRY.hidden) : near;
        if (near === null || far === null) continue;
        const seconds = near.seconds;
        const metres = toSegment(startB.at, near.at, far.at);
        const allowed = JOIN_BASE + JOIN_SPEED * seconds;
        if (metres > allowed) continue;
        pairs.push({ a, b, cost: metres / allowed, gap, metres });
      }
    }
    // Two tracks that never overlap can both be pieces of the same person; two that do are different people.
    const together = (one: number, other: number): boolean => {
      const [p, q] = [seen(tracks[one]!), seen(tracks[other]!)];
      return p[0]!.frame <= q.at(-1)!.frame && q[0]!.frame <= p.at(-1)!.frame;
    };
    const best = pairs
      .sort((p, q) => p.cost - q.cost)
      .find(
        (pair) =>
          !pairs.some(
            (rival) =>
              rival !== pair &&
              rival.cost < pair.cost + JOIN_MARGIN &&
              ((rival.a === pair.a && together(rival.b, pair.b)) || (rival.b === pair.b && together(rival.a, pair.a))),
          ),
      );
    if (best === undefined) break;
    const ta = tracks[best.a]!;
    const tb = tracks[best.b]!;
    const kept = seen(ta);
    const fill = gapSamples(input, kept.at(-1)!, tb.samples[0]!);
    joins.push({ kept: ta.id, joined: tb.id, gap: best.gap, metres: Math.round(best.metres * 100) / 100 });
    const joined: RawTrack = { id: ta.id, shot: ta.shot, samples: [...kept, ...fill, ...tb.samples] };
    tracks = tracks.map((track, index) => (index === best.a ? joined : track)).filter((_, index) => index !== best.b);
    roles = roles.filter((_, index) => index !== best.b);
  }
  return { tracks, roles, joins };
};

/** A track's samples up to its last detection (its trailing predicted ones left out). */
const seen = (track: RawTrack): TrackedSample[] => {
  let end = track.samples.length;
  while (end > 1 && track.samples[end - 1]!.detection === null) end -= 1;
  return track.samples.slice(0, end);
};

/** Predicted samples for the frames between the last seen sample of one track and the first of the next. */
const gapSamples = (input: JoinInput, last: TrackedSample, first: TrackedSample): TrackedSample[] => {
  const from = input.pitchOf(last);
  const to = input.pitchOf(first);
  const out: TrackedSample[] = [];
  const span = first.frame - last.frame;
  for (let f = last.frame + 1; f < first.frame; f += 1) {
    const p = (f - last.frame) / span;
    const w = (last.box[2] - last.box[0]) * (1 - p) + (first.box[2] - first.box[0]) * p;
    const h = (last.box[3] - last.box[1]) * (1 - p) + (first.box[3] - first.box[1]) * p;
    const m = input.toImage(f);
    const foot = from !== null && to !== null && m !== null ? project(m, [from[0] + (to[0] - from[0]) * p, from[1] + (to[1] - from[1]) * p]) : null;
    if (foot !== null) {
      const x = foot[0] * input.width;
      const y = foot[1] * input.height;
      out.push({ frame: f, detection: null, box: [x - w / 2, y - h, x + w / 2, y] });
    } else {
      out.push({ frame: f, detection: null, box: last.box.map((value, k) => value + (first.box[k]! - value) * p) as [number, number, number, number] });
    }
  }
  return out;
};

