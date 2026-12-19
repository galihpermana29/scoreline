/**
 * What a 3D moment shows at one instant (ticket scl-99s.2): the camera,
 * every player as a stick figure in world coordinates, the ball and its
 * trail, rings, callouts, measurements, the headline metric, the timeline
 * and the event log - computed from the clip's tracking, the moment's 3D
 * scene entry and the clip edit, as pure data. The 3D view (src/scene3d/)
 * only draws it, so the editor preview, the debug viewer and the render
 * show exactly the same thing at the same time: a deterministic function
 * of the moment's output time, nothing else.
 *
 * Stick figures: each person's 17 keypoints, measured in the picture, are
 * lifted onto a vertical plane standing at their pitch position and facing
 * the broadcast camera, scaled so the person is about 1.8 m tall with the
 * feet on the ground. Keypoints are averaged over a few frames against
 * detector jitter; a missing or unsure joint falls back to a standing pose.
 */

import { calibrationAt, cameraAt, type ClipEdit } from "./clip-edit.js";
import { pitchMapping, type Mat3, type Vec2 } from "./clip-pitch.js";
import {
  blendPose,
  groundRight,
  orbitAngleOf,
  pitchToWorld,
  poseFromHomography,
  poseFromOrbit,
  type CameraPose,
  type Vec3,
} from "./clip-camera3d.js";
import { arrowPath, groundDrawings, groundPointsAt, toPitchFor, type GroundDrawing, type GroundShape } from "./clip-drawings3d.js";
import { cameraKeyAt, type BeatMoment, type CameraKey, type Mark, type MomentScene, type Ref, type RingTone, type SceneEvent, type Tone } from "./clip-scene3d.js";
import type { ClipTracking, Track, TrackRole, TrackSample } from "./clip-tracking.js";

// ---------- the house style (the reference video's colours) ----------

export const STYLE = {
  background: "#0a141f",
  pitch: "#0f2233",
  stripe: "#11283b",
  line: "#d9e2ea",
  teamA: "#f5c518",
  teamB: "#9cc3f2",
  focus: "#2ed3b7",
  referee: "#8c97a3",
  keeper: "#f0a35e",
  unknown: "#6f7d8c",
  green: "#2ed3a0",
  red: "#f2775f",
  text: "#e8eef3",
  muted: "#7c8a98",
} as const;

export const PERSON_HEIGHT = 1.8;

// ---------- inputs ----------

export type MomentInput = {
  range: { from: number; to: number };
  entry?: MomentScene;
  /** The clip's tracking (a slice around the moment is enough), or null when it was never tracked. */
  tracking: ClipTracking | null;
  edit: Pick<ClipEdit, "camera" | "pitch" | "pitches" | "items" | "time">;
  /** The picture's width / height. */
  aspect: number;
  /** The clip's own frame rate, for the header. */
  fps: number;
  /** The inset's caption, e.g. the clip's channel. */
  insetLabel: string;
};

type Person = {
  id: number;
  tracks: Track[];
  role: TrackRole;
  colour: string;
  label: string | null;
  number: string | null;
  focus: boolean;
  bySample: Map<number, TrackSample>;
};

export type Prepared = {
  input: MomentInput;
  people: Person[];
  personOf: Map<number, Person>;
  analysisFps: number;
  broadcastIn: CameraPose | null;
  broadcastOut: CameraPose | null;
  cameraKeys: CameraKey[];
  right: Vec3;
  events: SceneEvent[];
  header: string[];
  ballKeys: { t: number; at: Vec2 }[];
  ballByFrame: Map<number, Vec2>;
  /** The clip edit's drawings inside the moment, on the pitch, minus those the entry hides or a mark replaces. */
  drawings: GroundDrawing[];
  /** Source times of the entry's 3D freezes. */
  freezes: number[];
};

// ---------- outputs ----------

export type Figure = {
  id: number;
  colour: string;
  /** World positions of the 17 COCO keypoints. */
  joints: Vec3[];
  foot: Vec3;
  head: Vec3;
  label: string | null;
  focus: boolean;
};

export type DrawnRing = { centre: Vec3; radius: number; colour: string };
export type DrawnCallout = { anchor: Vec3; number: string | null; name: string; action: string | null; tone: Tone };
export type DrawnMeasure = { points: Vec3[]; dashed: boolean; colour: string; label: string | null; sub: string | null; labelAt: Vec3 | null; dot: boolean };
export type DrawnTrail = { points: Vec3[]; dashed: boolean };
/**
 * A shape on the grass: a clip-edit drawing carried into the 3D, or a mark
 * of the scene entry. `points` are world points on the ground: an arrow's
 * path (tail to tip), a line, an area's or a circle's outline, a label's
 * anchor.
 */
export type DrawnMark = {
  shape: GroundShape;
  points: Vec3[];
  colour: string;
  /** Stroke width in pixels of a 720-high picture. */
  width: number;
  dashed: boolean;
  fill: string | null;
  fillOpacity: number;
  opacity: number;
  /** Chain markers, on the ground. */
  markers: Vec3[];
  label: string | null;
  labelAt: Vec3 | null;
};

export type SceneState = {
  pose: CameraPose;
  alpha: number;
  hud: number;
  scene: number;
  figures: Figure[];
  ball: Vec3 | null;
  trails: DrawnTrail[];
  rings: DrawnRing[];
  callouts: DrawnCallout[];
  measures: DrawnMeasure[];
  marks: DrawnMark[];
  metric: { value: string; unit: string; label: string; tone: Tone } | null;
  timeline: { from: number; to: number; now: number; ticks: { t: number; tone: Tone }[]; speed: string };
  log: { rows: { label: string; who: string; t: number; tone: Tone }[]; current: number; total: number };
  header: { stats: string[]; title: string };
  inset: { show: boolean; label: string };
};

// ---------- preparing a moment ----------

const DEFAULT_DISTANCE = 30;
const DEFAULT_HEIGHT = 17;
const DEFAULT_TURN = 22;

/** The broadcast camera at a source time: the tracking's homography nearest it, else the clip edit's calibration. */
const broadcastAt = (input: MomentInput, t: number): CameraPose | null => {
  let toImage: Mat3 | null = null;
  const tracking = input.tracking;
  if (tracking !== null) {
    let best = Infinity;
    for (const frame of tracking.frames) {
      const gap = Math.abs(frame.t - t);
      if (frame.toImage !== null && gap < best && gap <= 0.25) {
        best = gap;
        toImage = frame.toImage;
      }
    }
  }
  if (toImage === null) {
    const calibration = calibrationAt(input.edit, t);
    toImage = calibration === undefined ? null : (pitchMapping(calibration)?.toImage ?? null);
  }
  if (toImage === null) return null;
  return poseFromHomography(toImage, input.aspect, cameraAt(input.edit, t));
};

const colourOf = (role: TrackRole, entry: MomentScene | undefined): string => {
  if (role === "team-a") return entry?.teams?.["team-a"]?.colour ?? STYLE.teamA;
  if (role === "team-b") return entry?.teams?.["team-b"]?.colour ?? STYLE.teamB;
  if (role === "referee") return STYLE.referee;
  if (role === "keeper") return STYLE.keeper;
  return STYLE.unknown;
};

export const prepareMoment = (input: MomentInput): Prepared => {
  const { range, entry, tracking } = input;
  const fps = tracking?.analysis.fps ?? 25;
  const first = Math.floor((range.from - 1) * fps);
  const last = Math.ceil((range.to + 1) * fps);
  const hidden = new Set(entry?.corrections?.hide ?? []);
  const identities = new Map((entry?.identities ?? []).map((identity) => [identity.track, identity]));
  // Merged tracks: every id points at the id it keeps (chains resolved).
  const keep = new Map<number, number>();
  for (const [a, b] of entry?.corrections?.merge ?? []) keep.set(b, a);
  const root = (id: number): number => {
    let at = id;
    for (let guard = 0; guard < 50 && keep.has(at); guard += 1) at = keep.get(at)!;
    return at;
  };
  const groups = new Map<number, Track[]>();
  for (const track of tracking?.tracks ?? []) {
    if (hidden.has(track.id) || track.lastFrame < first || track.firstFrame > last) continue;
    if (!track.samples.some((sample) => sample.pitch !== null)) continue;
    const id = root(track.id);
    if (hidden.has(id)) continue;
    groups.set(id, [...(groups.get(id) ?? []), track]);
  }
  const people: Person[] = [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([id, tracks]) => {
      const identity = identities.get(id);
      const role = identity?.team ?? tracks.find((track) => track.id === id)?.role ?? tracks[0]!.role;
      const bySample = new Map<number, TrackSample>();
      // The kept track wins a frame both tracks cover.
      for (const track of [...tracks].sort((a, b) => (a.id === id ? -1 : b.id === id ? 1 : a.id - b.id))) {
        for (const sample of track.samples) if (!bySample.has(sample.f)) bySample.set(sample.f, sample);
      }
      const focus = identity?.focus === true;
      return {
        id,
        tracks,
        role,
        colour: focus ? STYLE.focus : colourOf(role, entry),
        label: identity?.label ?? null,
        number: identity?.number ?? null,
        focus,
        bySample,
      };
    });
  const personOf = new Map<number, Person>();
  for (const person of people) for (const track of person.tracks) personOf.set(track.id, person);

  const broadcastIn = broadcastAt(input, range.from);
  const broadcastOut = broadcastAt(input, range.to);
  const right = groundRight(broadcastIn ?? broadcastOut ?? poseFromOrbit({ target: [52.5, 34], distance: 40, height: 20, angle: 0 }));

  const ballByFrame = new Map<number, Vec2>();
  for (const sample of tracking?.ball.samples ?? []) if (sample.pitch !== null && sample.f >= first && sample.f <= last) ballByFrame.set(sample.f, sample.pitch);
  // The person's drawings inside the moment, unless the entry hides them or one of its marks replaces them.
  const hiddenDrawings = new Set([...(entry?.hideDrawings ?? []), ...(entry?.marks ?? []).flatMap((mark) => (mark.drawing === undefined ? [] : [mark.drawing]))]);
  const drawings = groundDrawings(input.edit, range, toPitchFor(input.edit, tracking)).drawings.filter((drawing) => !hiddenDrawings.has(drawing.id));
  const prepared: Prepared = {
    input,
    people,
    personOf,
    analysisFps: fps,
    broadcastIn,
    broadcastOut,
    cameraKeys: [],
    right,
    events: [...(entry?.events ?? [])].sort((a, b) => a.t - b.t),
    header: entry?.header ?? [],
    ballKeys: [...(entry?.corrections?.ball ?? [])].sort((a, b) => a.t - b.t),
    ballByFrame,
    drawings,
    freezes: (entry?.pacing ?? []).flatMap((pace) => (pace.kind === "freeze" ? [pace.at] : [])),
  };
  prepared.cameraKeys = entry?.camera !== undefined && entry.camera.length > 0 ? entry.camera : defaultCamera(prepared);
  if (prepared.header.length === 0) {
    const tracked = people.filter((person) => person.role !== "unknown").length || people.length;
    prepared.header = [`${tracked} TRACKED`, `${Math.round(input.fps)} FPS`, "1 CLIP"];
  }
  return prepared;
};

/** The default analysis camera: above the players' middle, from the broadcast side turned a little, drifting slowly round. */
const defaultCamera = (prepared: Prepared): CameraKey[] => {
  const { range } = prepared.input;
  const centre = (t: number): Vec2 => {
    const points = prepared.people
      .filter((person) => person.role !== "referee")
      .map((person) => positionAt(prepared, person, t))
      .filter((point): point is Vec2 => point !== null);
    if (points.length === 0) return [52.5, 34];
    return [points.reduce((sum, p) => sum + p[0], 0) / points.length, points.reduce((sum, p) => sum + p[1], 0) / points.length];
  };
  const start = centre(range.from);
  const end = centre(range.to);
  const base = prepared.broadcastIn !== null ? orbitAngleOf(prepared.broadcastIn.position, start) : 0;
  return [
    { t: range.from, target: start, distance: DEFAULT_DISTANCE, height: DEFAULT_HEIGHT, angle: base + DEFAULT_TURN, ease: "ease" },
    { t: range.to, target: end, distance: DEFAULT_DISTANCE, height: DEFAULT_HEIGHT, angle: base + DEFAULT_TURN + 12, ease: "ease" },
  ];
};

// ---------- sampling the tracking ----------

const lerp2 = (a: Vec2, b: Vec2, p: number): Vec2 => [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p];

/** A person's pitch position at source time t (between analysis frames), or null when not seen then. */
const positionAt = (prepared: Prepared, person: Person, t: number): Vec2 | null => {
  const ft = t * prepared.analysisFps;
  const f0 = Math.floor(ft);
  const a = person.bySample.get(f0)?.pitch ?? null;
  const b = person.bySample.get(f0 + 1)?.pitch ?? null;
  if (a !== null && b !== null) return lerp2(a, b, ft - f0);
  return a ?? b;
};

/** Standing pose (metres: right, up) for joints the detector was unsure of. */
const STANDING: Vec2[] = [
  [0, 1.68], [0.04, 1.72], [-0.04, 1.72], [0.08, 1.69], [-0.08, 1.69],
  [0.2, 1.46], [-0.2, 1.46], [0.26, 1.16], [-0.26, 1.16], [0.28, 0.88], [-0.28, 0.88],
  [0.12, 0.96], [-0.12, 0.96], [0.13, 0.5], [-0.13, 0.5], [0.13, 0.06], [-0.13, 0.06],
];

/** A person's joints as (right, up) metres from the foot point, averaged over nearby frames. */
const jointOffsets = (prepared: Prepared, person: Person, t: number): Vec2[] => {
  const aspect = prepared.input.aspect;
  const centre = t * prepared.analysisFps;
  const sums = STANDING.map(() => ({ u: 0, v: 0, w: 0 }));
  for (let f = Math.floor(centre) - 2; f <= Math.ceil(centre) + 2; f += 1) {
    const sample = person.bySample.get(f);
    if (sample === undefined || sample.keypoints.length !== 17) continue;
    const boxHeight = sample.box[3] - sample.box[1];
    if (!(boxHeight > 0)) continue;
    const s = PERSON_HEIGHT / boxHeight;
    const weight = 1 / (1 + Math.abs(f - centre));
    sample.keypoints.forEach(([x, y, confidence], index) => {
      if (confidence < 0.3) return;
      const sum = sums[index]!;
      sum.u += (x - sample.foot[0]) * aspect * s * weight;
      sum.v += Math.max(0, (sample.foot[1] - y) * s) * weight;
      sum.w += weight;
    });
  }
  return STANDING.map((fallback, index) => {
    const sum = sums[index]!;
    return sum.w > 0 ? [sum.u / sum.w, sum.v / sum.w] : fallback;
  });
};

const ballAt = (prepared: Prepared, t: number): Vec2 | null => {
  const keys = prepared.ballKeys;
  if (keys.length > 0 && t >= keys[0]!.t - 1e-6 && t <= keys[keys.length - 1]!.t + 1e-6) {
    // A hair before the first key (float steps) is the first key, never the fall-through below.
    if (t <= keys[0]!.t) return keys[0]!.at;
    for (let index = 0; index < keys.length - 1; index += 1) {
      const a = keys[index]!;
      const b = keys[index + 1]!;
      if (t >= a.t && t <= b.t) return lerp2(a.at, b.at, b.t - a.t <= 0 ? 1 : (t - a.t) / (b.t - a.t));
    }
    return keys[keys.length - 1]!.at;
  }
  const ft = t * prepared.analysisFps;
  const f0 = Math.floor(ft);
  const a = prepared.ballByFrame.get(f0) ?? null;
  const b = prepared.ballByFrame.get(f0 + 1) ?? null;
  if (a !== null && b !== null) return lerp2(a, b, ft - f0);
  return a ?? b ?? prepared.ballByFrame.get(f0 - 1) ?? prepared.ballByFrame.get(f0 + 2) ?? null;
};

/** Whether the ball is travelling from a pass or shot at `t` by the events (null: no event says). */
const passingAt = (prepared: Prepared, t: number): boolean | null => {
  let last: SceneEvent | null = null;
  for (const event of prepared.events) if (event.t <= t + 1e-6) last = event;
  if (last === null) return null;
  return last.kind === "pass" || last.kind === "shot" ? true : null;
};

const refAt = (prepared: Prepared, ref: Ref, t: number): Vec2 | null => {
  if ("point" in ref) return ref.point;
  const person = prepared.personOf.get(ref.track);
  return person === undefined ? null : positionAt(prepared, person, ref.at ?? t);
};

const speedAt = (prepared: Prepared, person: Person, t: number): number | null => {
  const a = positionAt(prepared, person, t - 0.3);
  const b = positionAt(prepared, person, t + 0.3);
  if (a === null || b === null) return null;
  return Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.6;
};

// ---------- the state at one instant ----------

const toneColour = (tone: Tone | RingTone | undefined): string => (tone === "mistake" ? STYLE.red : tone === "focus" ? STYLE.focus : STYLE.green);

const capital = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

const nameOf = (prepared: Prepared, track: number | null): string => {
  if (track === null) return "";
  const person = prepared.personOf.get(track);
  if (person === undefined) return `#${track}`;
  return person.label ?? (person.number !== null ? `No. ${person.number}` : `#${person.id}`);
};

export const analysisPoseAt = (prepared: Prepared, t: number): CameraPose => {
  const orbit = cameraKeyAt(prepared.cameraKeys, t) ?? { target: [52.5, 34] as Vec2, distance: 40, height: 20, angle: 0 };
  return poseFromOrbit(orbit);
};

export const sceneStateAt = (prepared: Prepared, at: BeatMoment): SceneState => {
  const { input } = prepared;
  const { entry, range } = input;
  const t = at.scene;

  let pose: CameraPose;
  const analysis = (time: number) => analysisPoseAt(prepared, time);
  switch (at.flight.phase) {
    case "broadcast-in":
      pose = prepared.broadcastIn ?? analysis(range.from);
      break;
    case "in":
      pose = prepared.broadcastIn === null ? analysis(range.from) : blendPose(prepared.broadcastIn, analysis(range.from), at.flight.p);
      break;
    case "out":
      pose = prepared.broadcastOut === null ? analysis(range.to) : blendPose(analysis(range.to), prepared.broadcastOut, at.flight.p);
      break;
    case "broadcast-out":
      pose = prepared.broadcastOut ?? analysis(range.to);
      break;
    default:
      pose = analysis(t);
  }

  const up: Vec3 = [0, 1, 0];
  const right = prepared.right;
  const figures: Figure[] = [];
  for (const person of prepared.people) {
    const at2 = positionAt(prepared, person, t);
    if (at2 === null) continue;
    const foot = pitchToWorld(at2);
    const offsets = jointOffsets(prepared, person, t);
    const joints = offsets.map(([u, v]): Vec3 => [foot[0] + right[0] * u + up[0] * v, foot[1] + v, foot[2] + right[2] * u]);
    const head = joints[0]!;
    figures.push({ id: person.id, colour: person.colour, joints, foot, head, label: person.number ?? person.label, focus: person.focus });
  }

  const ballPitch = ballAt(prepared, t);
  const ball = ballPitch === null ? null : pitchToWorld(ballPitch, 0.11);
  const trails: DrawnTrail[] = [];
  if (ballPitch !== null) {
    const points: { at: Vec2; t: number }[] = [];
    const step = 1 / prepared.analysisFps;
    for (let s = t - 1.2; s <= t + 1e-6; s += step) {
      const p = ballAt(prepared, Math.min(s, t));
      if (p === null) {
        points.length = 0;
        continue;
      }
      points.push({ at: p, t: s });
    }
    let current: DrawnTrail | null = null;
    for (let index = 1; index < points.length; index += 1) {
      const a = points[index - 1]!;
      const b = points[index]!;
      // A pass is drawn dashed, a carry solid: the director's events say which (from a pass or
      // shot until the next event), else the ball's pace does (faster than running = a pass).
      const dashed = passingAt(prepared, b.t) ?? Math.hypot(b.at[0] - a.at[0], b.at[1] - a.at[1]) / step > 9;
      if (current === null || current.dashed !== dashed) {
        current = { points: [pitchToWorld(a.at, 0.05)], dashed };
        trails.push(current);
      }
      current.points.push(pitchToWorld(b.at, 0.05));
    }
  }

  const active = <T extends { from: number; to: number }>(list: readonly T[] | undefined): T[] => (list ?? []).filter((item) => t >= item.from - 1e-6 && t <= item.to + 1e-6);

  const rings: DrawnRing[] = [];
  for (const ring of active(entry?.rings)) {
    const person = prepared.personOf.get(ring.track);
    const p = person === undefined ? null : positionAt(prepared, person, t);
    if (p !== null) rings.push({ centre: pitchToWorld(p, 0.02), radius: 1.3, colour: toneColour(ring.tone) });
  }

  const callouts: DrawnCallout[] = [];
  for (const callout of active(entry?.callouts)) {
    const person = prepared.personOf.get(callout.track);
    const figure = person === undefined ? undefined : figures.find((candidate) => candidate.id === person.id);
    if (figure === undefined || person === undefined) continue;
    callouts.push({
      anchor: [figure.head[0], figure.head[1] + 0.35, figure.head[2]],
      number: person.number,
      name: callout.text ?? person.label ?? (person.number !== null ? `No. ${person.number}` : `#${person.id}`),
      action: callout.action ?? null,
      tone: callout.tone ?? "normal",
    });
  }

  const measures: DrawnMeasure[] = [];
  for (const measurement of active(entry?.measurements)) {
    const colour = measurement.tone === "mistake" ? STYLE.red : STYLE.green;
    if (measurement.kind === "distance") {
      const a = refAt(prepared, measurement.a, t);
      const b = refAt(prepared, measurement.b, t);
      if (a === null || b === null) continue;
      const metres = Math.hypot(b[0] - a[0], b[1] - a[1]);
      measures.push({
        points: [pitchToWorld(a, 0.04), pitchToWorld(b, 0.04)],
        dashed: true,
        colour,
        label: measurement.label ?? `${metres.toFixed(1)} m`,
        sub: null,
        labelAt: pitchToWorld(lerp2(a, b, 0.5), 0.04),
        dot: true,
      });
    } else if (measurement.kind === "speed") {
      const person = prepared.personOf.get(measurement.track);
      const speed = person === undefined ? null : speedAt(prepared, person, t);
      const p = person === undefined ? null : positionAt(prepared, person, t);
      if (speed === null || p === null) continue;
      measures.push({ points: [], dashed: false, colour, label: measurement.label ?? `${(speed * 3.6).toFixed(0)} km/h`, sub: null, labelAt: pitchToWorld(p, 0), dot: false });
    } else {
      const person = prepared.personOf.get(measurement.track);
      if (person === undefined) continue;
      const path: Vec3[] = [];
      for (let s = measurement.from; s <= measurement.to + 1e-6; s += 0.1) {
        const p = positionAt(prepared, person, s);
        if (p !== null) path.push(pitchToWorld(p, 0.03));
      }
      if (path.length < 2) continue;
      measures.push({ points: path, dashed: true, colour, label: measurement.label ?? null, sub: null, labelAt: measurement.label !== undefined ? path[path.length - 1]! : null, dot: true });
    }
  }

  const marks: DrawnMark[] = [];
  for (const drawing of prepared.drawings) {
    const opacity = drawingOpacity(prepared, drawing, t);
    if (opacity <= 0) continue;
    const mark = drawnShape(drawing.shape, groundPointsAt(drawing, t), drawing.radius, {
      colour: drawing.colour,
      width: drawing.width,
      dashed: drawing.dashed,
      fill: drawing.fill,
      fillOpacity: drawing.fillOpacity,
      opacity: drawing.opacity * opacity,
      markers: drawing.markers,
      text: drawing.text,
    });
    if (mark !== null) marks.push(mark);
  }
  for (const mark of active(entry?.marks)) {
    const drawn = markAt(prepared, mark, t);
    if (drawn !== null) marks.push(drawn);
  }

  const metricEntry = active(entry?.metrics).at(-1);
  const metric = metricEntry === undefined ? null : { value: metricEntry.value, unit: metricEntry.unit ?? "", label: metricEntry.label, tone: metricEntry.tone ?? "normal" };

  const events = prepared.events;
  let current = -1;
  events.forEach((event, index) => {
    if (event.t <= t + 1e-6) current = index;
  });
  const rows = events.map((event) => ({
    label: event.label ?? capital(event.kind),
    who: nameOf(prepared, event.by),
    t: event.t,
    tone: event.tone ?? (event.kind === "mistake" ? "mistake" : "normal"),
  }));

  return {
    pose,
    alpha: at.alpha,
    hud: at.hud,
    scene: t,
    figures,
    ball,
    trails,
    rings,
    callouts,
    measures,
    marks,
    metric,
    timeline: { from: range.from, to: range.to, now: t, ticks: rows.map((row) => ({ t: row.t, tone: row.tone })), speed: at.speed },
    log: { rows, current, total: rows.length },
    header: { stats: prepared.header, title: entry?.title ?? "3D REPLAY · SAME MOMENT" },
    inset: { show: entry?.inset !== false, label: input.insetLabel },
  };
};

// ---------- shapes on the grass ----------

/** A drawing that is a single moment (attached to a freeze, or zero-length) shows this long in the 3D play when no 3D freeze sits at its moment. */
export const MOMENT_DRAWING_SECONDS = 1;
const SLACK = 0.0015;
const DRAWING_FADE = 0.3;

/**
 * How visible a carried drawing is at scene time t, 0..1. A drawing is on
 * screen for the same source times as in 2D. A drawing of a single moment
 * shows while a 3D freeze holds that moment, or - with no 3D freeze there -
 * for MOMENT_DRAWING_SECONDS of the play from it. It fades in and out over
 * DRAWING_FADE seconds of the scene clock, except where it begins or ends
 * on a 3D freeze or at the moment's own edges (the whole 3D fades there).
 */
const drawingOpacity = (prepared: Prepared, drawing: GroundDrawing, t: number): number => {
  const { from: momentFrom, to: momentTo } = prepared.input.range;
  const frozenAt = (at: number) => prepared.freezes.some((freeze) => Math.abs(freeze - at) <= SLACK);
  const from = drawing.from;
  let to = drawing.to;
  if (to - from <= SLACK && !frozenAt(from)) to = Math.min(momentTo, from + MOMENT_DRAWING_SECONDS);
  if (t < from - SLACK || t > to + SLACK) return 0;
  const fadeIn = from <= momentFrom + SLACK || frozenAt(from) || to - from < DRAWING_FADE * 2 ? 1 : (t - from) / DRAWING_FADE;
  const fadeOut = to >= momentTo - SLACK || frozenAt(to) || to - from < DRAWING_FADE * 2 ? 1 : (to - t) / DRAWING_FADE;
  return Math.max(0, Math.min(1, fadeIn, fadeOut));
};

type ShapeLook = { colour: string; width: number; dashed: boolean; fill: string | null; fillOpacity: number; opacity: number; markers: boolean; text: string | null };

const circleOutline = (centre: Vec2, radius: number, segments = 48): Vec2[] => {
  const out: Vec2[] = [];
  for (let index = 0; index <= segments; index += 1) {
    const angle = (index / segments) * Math.PI * 2;
    out.push([centre[0] + Math.cos(angle) * radius, centre[1] + Math.sin(angle) * radius]);
  }
  return out;
};

/** A shape's ground points (pitch metres) -> what the view draws; null when it has too few points. */
const drawnShape = (shape: GroundShape, points: Vec2[], radius: number | null, look: ShapeLook): DrawnMark | null => {
  const world = (list: Vec2[], lift = 0.03) => list.map((point) => pitchToWorld(point, lift));
  const base = { shape, colour: look.colour, width: look.width, dashed: look.dashed, opacity: look.opacity, label: look.text };
  switch (shape) {
    case "arrow": {
      const path = arrowPath(points);
      if (path.length < 2) return null;
      return { ...base, points: world(path), fill: null, fillOpacity: 0, markers: [], labelAt: pitchToWorld(path[path.length - 1]!, 0.03) };
    }
    case "line": {
      if (points.length < 2) return null;
      return { ...base, points: world(points), fill: null, fillOpacity: 0, markers: look.markers ? world(points) : [], labelAt: pitchToWorld(points[points.length - 1]!, 0.03) };
    }
    case "area": {
      if (points.length < 3) return null;
      const centre: Vec2 = [points.reduce((sum, p) => sum + p[0], 0) / points.length, points.reduce((sum, p) => sum + p[1], 0) / points.length];
      return {
        ...base,
        points: world([...points, points[0]!], 0.02),
        fill: look.fill,
        fillOpacity: look.fillOpacity,
        markers: look.markers ? world(points) : [],
        labelAt: pitchToWorld(centre, 0.02),
      };
    }
    case "circle": {
      const centre = points[0];
      if (centre === undefined || radius === null) return null;
      return { ...base, points: world(circleOutline(centre, radius), 0.02), fill: look.fill, fillOpacity: look.fillOpacity, markers: [], labelAt: pitchToWorld(centre, 0.02) };
    }
    case "label": {
      const at = points[0];
      if (at === undefined || look.text === null) return null;
      return { ...base, points: [pitchToWorld(at, 0.03)], fill: null, fillOpacity: 0, markers: [], labelAt: pitchToWorld(at, 0.03) };
    }
  }
};

const markColour = (mark: Mark): string => mark.colour ?? (mark.tone === "mistake" ? STYLE.red : mark.tone === "focus" ? STYLE.focus : STYLE.green);

/** A scene entry's mark at scene time t (its places resolved), or null when a place cannot be (an unseen track). */
const markAt = (prepared: Prepared, mark: Mark, t: number): DrawnMark | null => {
  const places: Vec2[] = [];
  for (const ref of mark.kind === "circle" || mark.kind === "label" ? (mark.at === undefined ? [] : [mark.at]) : (mark.points ?? [])) {
    const at = refAt(prepared, ref, t);
    if (at === null) return null;
    places.push(at);
  }
  const colour = markColour(mark);
  const shape: GroundShape = mark.kind === "zone" ? "area" : mark.kind;
  return drawnShape(shape, places, mark.radius ?? null, {
    colour,
    width: 4,
    dashed: mark.dashed === true,
    fill: shape === "area" || shape === "circle" ? colour : null,
    fillOpacity: 0.2,
    opacity: 1,
    markers: false,
    text: mark.text?.trim() || null,
  });
};

/** Where the footage inset sits in a 3D frame `width` x `height` (pixels): bottom-left, 300 px of a 720-high frame wide. */
export const insetRect = (width: number, height: number): { x: number; y: number; w: number; h: number } => {
  const k = height / 720;
  const w = Math.round(300 * k);
  const h = Math.round(w / (width / height));
  return { x: Math.round(36 * k), y: Math.round(height - 36 * k - h), w, h };
};
