/**
 * What a 3D moment shows at one instant (ticket scl-99s.2): the camera,
 * every player (a solid footballer posed from shared/clip-players.ts, or a
 * stick figure) in world coordinates, the ball and its
 * trail, rings, callouts, measurements, the headline metric, the timeline
 * and the event log - computed from the clip's tracking, the moment's 3D
 * scene entry and the clip edit, as pure data. The 3D view (src/scene3d/)
 * only draws it, so the editor preview, the debug viewer and the render
 * show exactly the same thing at the same time: a deterministic function
 * of the moment's output time, nothing else.
 *
 * Stick figures: each person's 17 keypoints, measured in the picture, are
 * lifted onto a vertical plane standing at their pitch position and facing
 * the current camera (at the broadcast camera exactly the footage's
 * picture; from behind a goal still a readable figure, not an edge-on
 * streak), scaled so the person is about 1.8 m tall with the feet on the
 * ground.
 *
 * The camera (ticket scl-7rb.1) is a plan in the moment's OUTPUT time: the
 * broadcast camera through the fade in, a short decisive move to the
 * opening shot, still shots with moves between them (fly, whip, zoom blur,
 * cut, dissolve), a move back and the broadcast camera through the fade
 * out. A move timed at a freeze plays during the freeze. Keypoints are averaged over a few frames against
 * detector jitter; a missing or unsure joint falls back to a standing pose.
 */

import { calibrationAt, cameraAt, freezesAt, type ClipEdit } from "./clip-edit.js";
import { pitchMapping, type Mat3, type Vec2 } from "./clip-pitch.js";
import {
  angleDelta,
  groundRight,
  lookAt,
  orbitAngleOf,
  orbitBlend,
  orbitOfPose,
  rotate,
  worldToPitch,
  pitchToWorld,
  plausibleBroadcast,
  poseFromHomography,
  poseFromOrbit,
  windowPose,
  type CameraPose,
  type PictureWindow,
  type Quat,
  type Vec3,
} from "./clip-camera3d.js";
import { arrowPath, groundControlsAt, groundDrawingOpacity, groundDrawings, groundPointsAt, toPitchFor, type DrawingTimes, type GroundDrawing, type GroundShape } from "./clip-drawings3d.js";
import {
  beatAt,
  cameraKeyAt,
  DEFAULT_ORBIT_DEGREES,
  orbitSeconds,
  easeOutStrong,
  flyEase,
  footageFreezesIn,
  localAtScene,
  momentBeats,
  momentFreezes,
  moveIn,
  moveKind,
  moveOut,
  moveSeconds,
  openingShot,
  SAME_INSTANT,
  type BeatMoment,
  type Beats,
  type CameraKey,
  type CameraShot,
  type Mark,
  type MomentScene,
  type Ref,
  type RingTone,
  type SceneEvent,
  type ShotName,
  type ShotTarget,
  type PlayerStyle,
  type SceneLook,
  type ShotTransition,
  type Tone,
} from "./clip-scene3d.js";
import { applyEase } from "./clip-edit.js";
import { grassWith, type GrassLook } from "./clip-grass.js";
import type { ClipTracking, Track, TrackRole, TrackSample } from "./clip-tracking.js";
import { BallModel, FEET_AHEAD, type TrackedBall } from "./clip-ball.js";
import { groundMappingAt } from "./clip-ground.js";
import { gaitWeights, GAITS, kickAt, kickBody, motionAt, motionOf, officialKit, planKick, teamKit, type GaitWeights, type Kit, type KickPlan, type Leg, type Motion } from "./clip-players.js";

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
  /** The grass measured from the moment's footage (server/clip-grass.ts); null or absent: the default grass. */
  grass?: GrassLook | null;
  /**
   * A cropped format (ticket scl-7rb.21): the edited video's crop frame as a
   * window of the footage's picture (fractions of the clip edit's zoom) at
   * the moment's first and last instant. The 3D is then drawn natively at
   * that frame's ratio: through exactly that window of the broadcast camera
   * at the fades, so the 3D lines up with the cropped footage, and through a
   * window of the same size in the middle of every shot, so each shot keeps
   * its subject centred. Absent: the clip's own frame.
   */
  frame?: { in: PictureWindow; out: PictureWindow } | null;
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
  kit: Kit;
  /** The person's smoothed path, facing and gait phase per analysis frame. */
  motion: Motion;
  /** Their kicks (passes, shots): when the ball leaves the foot, which leg, the turn and slide onto the ball. */
  kicks: KickPlan[];
};

export type Prepared = {
  input: MomentInput;
  people: Person[];
  personOf: Map<number, Person>;
  analysisFps: number;
  broadcastIn: CameraPose | null;
  broadcastOut: CameraPose | null;
  /** Raw analysis camera keys (an older entry, or the default still camera); empty when the entry has shots. */
  cameraKeys: CameraKey[];
  /** The moment's pacing, for timing camera moves in output time. */
  beats: Beats;
  /** The camera's moves between shots, in output time (empty with raw keys). */
  moves: CameraMove[];
  /** The opening camera: where the move in goes (raw keys: the analysis camera). */
  opening: ShotCamera;
  events: SceneEvent[];
  header: string[];
  /** The ball: keys, feet stretches and arcs over the tracked ball (shared/clip-ball.ts). */
  ball: BallModel;
  /** The clip edit's drawings inside the moment, on the pitch, minus those the entry hides or a mark replaces. */
  drawings: GroundDrawing[];
  /** Every clip-edit drawing inside the moment on the pitch, hidden ones too: what a shot's `{drawing}` target frames. */
  shotDrawings: GroundDrawing[];
  /** When the drawings show: the moment, the instants its 3D play holds, whether the footage holds its start (shared/clip-drawings3d.ts). */
  drawingTimes: DrawingTimes;
  look: PitchLook;
  players: PlayerStyle;
};

// ---------- outputs ----------

export type Figure = {
  id: number;
  colour: string;
  /** World positions of the 17 COCO keypoints (the stick figure). */
  joints: Vec3[];
  foot: Vec3;
  head: Vec3;
  label: string | null;
  focus: boolean;
  /** The solid player: where they stand (smoothed path, on the ground), their kit, shirt number, facing (yaw, 0 = +pitch y), gait and kick. */
  body: {
    at: Vec3;
    kit: Kit;
    number: string | null;
    facing: number;
    gait: GaitWeights;
    /** Where each gait loop is (0..1), the loops kept in step; the idle and crouch-idle loops are their own clocks. */
    loops: { walk: number; jog: number; sprint: number; crouchFwd: number; idle: number; crouchIdle: number };
    /** Small root lean (forward/back) and bank (sideways) in radians from acceleration, speed and turning. */
    lean: number;
    bank: number;
    /** The kick swinging now: seconds from the ball leaving the foot, and the striking leg; or null. */
    kick: { s: number; leg: Leg } | null;
  };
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
  /** The clip-edit drawing's id (null for a scene mark with no related drawing), for the editor's note dragging. */
  id: string | null;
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
  /** A freehand pen stroke keeps the production screen-space stroke instead of a ground ribbon. */
  screenStroke?: boolean;
  /** A curved arrow's three control places (tail, bend, tip) in world space, for a raised 3D lofted arc. */
  curve?: Vec3[];
  /** Curved arrows: `arc` is the raised lofted-pass arc, `ribbon` (default) the grounded ribbon. */
  curve3d?: "ribbon" | "arc";
  label: string | null;
  labelAt: Vec3 | null;
  /** The person's note shown on screen (ticket scl-7rb.13), as a chip beside `labelAt`; null when it has none or keeps it for the agent. */
  note: string | null;
  /** The dragged note chip's centre as a fraction of the visible frame, or null beside the shape. */
  noteAt?: Vec2 | null;
};

/**
 * A 2D effect over the 3D picture while the camera changes shot: `whip` a
 * sideways motion blur (`direction` +1 right, -1 left), `zoom-blur` a
 * radial one, both `strength` 0..1; `dissolve` the picture from `from`
 * cross-fading into the state's own pose by `p`.
 */
export type CameraEffect =
  | { kind: "whip"; strength: number; direction: 1 | -1 }
  | { kind: "zoom-blur"; strength: number }
  | { kind: "dissolve"; from: CameraPose; p: number };

/** A shot's camera over the scene's clock: still, or following the tracked person it frames. */
export type ShotCamera = { name: ShotName | null; at: (scene: number, local?: number) => CameraPose };

/** One camera move of the plan: output seconds [start, end] from one shot's camera to another's. */
/** One camera move between shots, in the moment's output seconds; `shot`: the shot it moves to. */
export type CameraMove = { start: number; end: number; from: ShotCamera; to: ShotCamera; kind: ShotTransition; shot?: CameraShot };

export type SceneState = {
  pose: CameraPose;
  /** The transition effect at this instant, if any. */
  effect: CameraEffect | null;
  alpha: number;
  hud: number;
  scene: number;
  figures: Figure[];
  /** The ball's middle in the world (lifted by its arc while it is in the air). */
  ball: Vec3 | null;
  /** Where the ball's shadow lies on the grass while it is in the air (null on the ground). */
  ballShadow: Vec3 | null;
  trails: DrawnTrail[];
  rings: DrawnRing[];
  callouts: DrawnCallout[];
  measures: DrawnMeasure[];
  marks: DrawnMark[];
  metric: { value: string; unit: string; label: string; tone: Tone } | null;
  timeline: { from: number; to: number; now: number; ticks: { t: number; tone: Tone }[]; speed: string };
  log: { rows: { label: string; who: string; t: number; tone: Tone }[]; current: number; total: number };
  header: { stats: string[]; title: string };
  /** `aspect`: the footage's own width / height (the inset keeps it in any output ratio). */
  inset: { show: boolean; label: string; aspect: number };
  /** The info card (clock and timeline, headline metric, event log): only when the scene entry asks for it (`panel: true`). */
  panel: boolean;
  /** The 3D world's look: the dark-grey analysis pitch, the real-grass pitch in the clip's colours, or the dark studio. */
  look: PitchLook;
  /** How the players are drawn: solid footballers in their kits, or stick figures. */
  players: PlayerStyle;
};

export type PitchLook = { style: SceneLook; grass: GrassLook };

/** The look of a moment: the entry's style (default the dark-grey pitch) and its grass, measured with the entry's overrides on top. */
export const pitchLookOf = (input: Pick<MomentInput, "entry" | "grass">): PitchLook => ({
  style: input.entry?.look ?? "grey",
  grass: grassWith(input.grass ?? null, input.entry?.grass),
});

// ---------- preparing a moment ----------

const DEFAULT_DISTANCE = 30;
const DEFAULT_HEIGHT = 17;
const DEFAULT_TURN = 22;

/**
 * The broadcast camera at a source time: from the tracking's homography
 * nearest it (within 0.25 s), else from the clip edit's calibration. Only
 * a plausible camera counts (`plausibleBroadcast`): a homography that is
 * not a real camera - an older hand calibration, a frame carried across a
 * cut - recovers to an absurd lens that flattens every standing player
 * into a streak, so it is skipped for the next candidate. Null when no
 * candidate is a real camera: the moment then starts on its own camera.
 */
export const broadcastAt = (input: MomentInput, t: number): CameraPose | null => {
  const candidates: Mat3[] = [];
  const tracking = input.tracking;
  if (tracking !== null) {
    const near = tracking.frames
      .filter((frame) => frame.toImage !== null && Math.abs(frame.t - t) <= 0.25)
      .sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t));
    for (const frame of near) candidates.push(frame.toImage!);
  }
  const calibration = calibrationAt(input.edit, t);
  const mapping = calibration === undefined ? null : pitchMapping(calibration);
  if (mapping !== null) candidates.push(mapping.toImage);
  const view = cameraAt(input.edit, t);
  for (const toImage of candidates) {
    const pose = poseFromHomography(toImage, input.aspect, view);
    if (pose !== null && plausibleBroadcast(pose)) return pose;
  }
  return null;
};

/** A team's shirt: the entry's colour, else the tracking's measured kit colour, else the house colour. */
const shirtOf = (team: "team-a" | "team-b", entry: MomentScene | undefined, tracking: ClipTracking | null): string =>
  entry?.teams?.[team]?.colour ?? tracking?.teams?.[team] ?? (team === "team-a" ? STYLE.teamA : STYLE.teamB);

/** A stick figure's (and its label's) colour: the entry's team colour, else the house colours, which read on both worlds where a measured dark kit would not. */
const colourOf = (role: TrackRole, entry: MomentScene | undefined): string => {
  if (role === "team-a") return entry?.teams?.["team-a"]?.colour ?? STYLE.teamA;
  if (role === "team-b") return entry?.teams?.["team-b"]?.colour ?? STYLE.teamB;
  if (role === "referee") return STYLE.referee;
  if (role === "keeper") return STYLE.keeper;
  return STYLE.unknown;
};

/** What a person wears: their team's kit; a referee or keeper their own measured shirt (the tracking's median for the kept track). */
const kitOf = (role: TrackRole, tracks: Track[], id: number, entry: MomentScene | undefined, tracking: ClipTracking | null): Kit => {
  if (role === "team-a" || role === "team-b") return teamKit(shirtOf(role, entry, tracking), entry?.teams?.[role]);
  const measured = (tracks.find((track) => track.id === id) ?? tracks[0])?.colour;
  const shirt = measured !== undefined && /^#[0-9a-fA-F]{6}$/.test(measured) ? measured : role === "referee" ? STYLE.referee : role === "keeper" ? STYLE.keeper : STYLE.unknown;
  return officialKit(shirt, role === "referee");
};

/** A small stable number in [0, 1) per person, so players' strides are not in lockstep. */
const strideSeed = (id: number): number => (id * 0.6180339887) % 1;

/**
 * The ball of a moment (shared/clip-ball.ts) from its entry's ball
 * corrections over the tracked ball a second either side of it: keys with a
 * clicked picture point solved from it through the frame's camera (the same
 * mapping the person's drawings use, shared/clip-ground.ts). Its `feet` is
 * left unset (prepareMoment sets it once the players' paths are known).
 */
export const ballModelOf = (input: MomentInput): BallModel => {
  const { range, entry, tracking } = input;
  const fps = tracking?.analysis.fps ?? 25;
  const first = Math.floor((range.from - 1) * fps);
  const last = Math.ceil((range.to + 1) * fps);
  const tracked = new Map<number, TrackedBall>();
  for (const sample of tracking?.ball.samples ?? []) if (sample.pitch !== null && sample.f >= first && sample.f <= last) tracked.set(sample.f, { image: sample.image, pitch: sample.pitch });
  return new BallModel({
    keys: entry?.corrections?.ball ?? [],
    with: entry?.corrections?.ballWith ?? [],
    air: entry?.corrections?.ballAir ?? [],
    tracked,
    fps,
    mappingAt: (t) => groundMappingAt(input.edit, [tracking], t),
    aspect: input.aspect,
    events: (entry?.events ?? []).map((event) => ({ t: event.t, kind: event.kind, by: event.by, ...(event.to !== undefined ? { to: event.to } : {}) })),
  });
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
        kit: kitOf(role, tracks, id, entry, tracking),
        motion: { first, fps, at: [], speed: [], vx: [], vy: [], facing: [], phase: [], jockey: [], accel: [], turn: [] },
        kicks: [] as KickPlan[],
      };
    });
  const personOf = new Map<number, Person>();
  for (const person of people) for (const track of person.tracks) personOf.set(track.id, person);

  const broadcastIn = broadcastAt(input, range.from);
  const broadcastOut = broadcastAt(input, range.to);

  const ball = ballModelOf(input);
  // The person's drawings inside the moment, unless the entry explicitly hides them. An agent mark naming a
  // drawing (`mark.drawing`) no longer replaces it: the person's shape is always what the 3D draws.
  const hiddenDrawings = new Set(entry?.hideDrawings ?? []);
  const shotDrawings = groundDrawings(input.edit, range, toPitchFor(input.edit, tracking)).drawings;
  const drawings = shotDrawings.filter((drawing) => !hiddenDrawings.has(drawing.id));
  const prepared: Prepared = {
    input,
    people,
    personOf,
    analysisFps: fps,
    broadcastIn,
    broadcastOut,
    cameraKeys: [],
    beats: momentBeats(range, entry, footageFreezesIn(input.edit.time, range)),
    moves: [],
    opening: { name: null, at: () => broadcastIn ?? poseFromOrbit({ target: [52.5, 34], distance: 40, height: 20, angle: 0 }) },
    events: [...(entry?.events ?? [])].sort((a, b) => a.t - b.t),
    // The 3D carries no words from the agent (ticket scl-7rb.18): an entry's own header and title are not drawn.
    header: [],
    ball,
    drawings,
    shotDrawings,
    drawingTimes: {
      from: range.from,
      to: range.to,
      freezes: momentFreezes(range, entry, footageFreezesIn(input.edit.time, range)).map((freeze) => freeze.at),
      heldStart: freezesAt(input.edit, range.from, SAME_INSTANT).length > 0,
    },
    look: pitchLookOf(input),
    players: entry?.players ?? "solid",
  };
  // Paths, facings and strides (the ball turns a standing player's head), and who kicks when.
  for (const person of people) {
    person.motion = motionOf((f) => person.bySample.get(f)?.pitch ?? null, first, last, fps, strideSeed(person.id), (f) => ball.baseAt(f / fps));
  }
  // A ball at a player's feet sits a little in front of them, the way they face.
  ball.feet = (track, t) => {
    const person = prepared.personOf.get(track);
    const moving = person === undefined ? null : motionAt(person.motion, t);
    return moving === null ? null : [moving.at[0] + Math.sin(moving.facing) * FEET_AHEAD, moving.at[1] + Math.cos(moving.facing) * FEET_AHEAD];
  };
  // A touch key is placed on its player's spot as the figures are drawn (shared/clip-ball.ts "touch key").
  ball.players = {
    tracks: people.map((person) => person.id),
    at: (track, t) => {
      const person = prepared.personOf.get(track);
      return person === undefined ? null : (motionAt(person.motion, t)?.at ?? null);
    },
  };
  for (const event of prepared.events) {
    if ((event.kind !== "pass" && event.kind !== "shot") || event.by === null) continue;
    const person = prepared.personOf.get(event.by);
    person?.kicks.push(planKick(event.t, person.motion, (t) => ballAt(prepared, t), event.foot));
  }
  planCamera(prepared);
  if (prepared.header.length === 0) {
    const tracked = people.filter((person) => person.role !== "unknown").length || people.length;
    prepared.header = [`${tracked} TRACKED`, `${Math.round(input.fps)} FPS`, "1 CLIP"];
  }
  return prepared;
};

/** The middle of the players (referees left out) at source time t; the pitch's middle when nobody is seen. */
const playersCentre = (prepared: Prepared, t: number): Vec2 => {
  const points = prepared.people
    .filter((person) => person.role !== "referee")
    .map((person) => positionAt(prepared, person, t))
    .filter((point): point is Vec2 => point !== null);
  if (points.length === 0) return [52.5, 34];
  return [points.reduce((sum, p) => sum + p[0], 0) / points.length, points.reduce((sum, p) => sum + p[1], 0) / points.length];
};

/** The default analysis camera: above the players' middle, from the broadcast side turned a little, held still. */
const defaultCamera = (prepared: Prepared): CameraKey[] => {
  const { range } = prepared.input;
  const start = playersCentre(prepared, range.from);
  const base = prepared.broadcastIn !== null ? orbitAngleOf(prepared.broadcastIn.position, start) : 0;
  return [{ t: range.from, target: start, distance: DEFAULT_DISTANCE, height: DEFAULT_HEIGHT, angle: base + DEFAULT_TURN, ease: "ease" }];
};

// ---------- named shots and the camera plan ----------

/** The broadcast side's orbit angle towards a target: shots stay on the side the footage was filmed from. */
const broadcastAngle = (prepared: Prepared, target: Vec2): number => (prepared.broadcastIn !== null ? orbitAngleOf(prepared.broadcastIn.position, target) : 0);

/** How a named shot frames its target: [distance, height, turn off the broadcast side, field of view]. */
const FRAMING: Record<"push-in" | "tactical-high" | "player-level" | "pull-back", [number, number, number, number]> = {
  "push-in": [15, 6, 12, 30],
  "tactical-high": [16, 36, 0, 42],
  "player-level": [9, 1.7, 25, 40],
  "pull-back": [34, 17, 20, 34],
};

/** The new angles of ticket scl-7rb.11 (metres and degrees; tuned on the Arsenal and Milan renders). */
export const SHOT_GEOMETRY = {
  /** Over the shoulder: this far behind the target, this high, looking at a point this far ahead of them at `lookHeight`. */
  behindPlayer: { back: 7.5, height: 3.2, ahead: 5, lookHeight: 1, fov: 46 },
  /** Following from the current side. */
  follow: { distance: 20, height: 9, fov: 32 },
  /** Circling the target: the orbit keeps the current camera's distance and height within these bounds. */
  orbit: { distance: [14, 30] as [number, number], height: [5, 16] as [number, number], fov: 32 },
  /** Level with the target, `reach` metres towards the broadcast touchline (at most `outside` past it), showing about `across` metres across at the target. */
  sideOn: { reach: 18, outside: 7, height: 7, across: 30 },
  /** Straight above; `lean` metres off the vertical keeps the picture's up the far touchline. */
  topDown: { height: 36, lean: 1.5, fov: 40 },
  /** The mirror of the broadcast camera: its distance and height, within these bounds. */
  reverse: { distance: [24, 40] as [number, number], height: [9, 20] as [number, number], fov: 30 },
} as const;

const clampTo = (value: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, value));

/** Which touchline the broadcast camera films from: +1 the near one (pitch y 68), -1 the far one. */
const broadcastSide = (prepared: Prepared): 1 | -1 => (prepared.broadcastIn === null || worldToPitch(prepared.broadcastIn.position)[1] >= 34 ? 1 : -1);

/**
 * The lowest a camera standing at a pitch spot may be: above the stands'
 * tiers (src/scene3d/grass-world.ts: a 1.2 m wall 9 m past each touchline
 * and 11 m past each goal line, rising 22.8 m over 40 m), with 2 m to spare.
 */
export const standClearance = ([x, y]: Vec2): number => {
  const past = Math.max(-y - 9, y - 68 - 9, -x - 11, x - 105 - 11);
  return past <= 0 ? 0 : 1.2 + (22.8 * Math.min(past, 40)) / 40 + 2;
};

/** A camera at a pitch spot and height, raised clear of the stands, looking at a world point. */
const eyeAt = (at: Vec2, height: number, target: Vec3, fov: number): CameraPose => lookAt(pitchToWorld(at, Math.max(height, standClearance(at))), target, fov);

/** The average of a place over 0.8 s around t (a camera operator, not a jitter); null when never seen then. */
const smoothedAt = (place: (t: number) => Vec2 | null, t: number): Vec2 | null => {
  let x = 0;
  let y = 0;
  let n = 0;
  for (let k = -4; k <= 4; k += 1) {
    const at = place(t + k * 0.1);
    if (at === null) continue;
    x += at[0];
    y += at[1];
    n += 1;
  }
  return n === 0 ? null : [x / n, y / n];
};

/** The middle of a clip-edit drawing on the grass at t (null: no such drawing in the moment). */
const drawingCentre = (prepared: Prepared, id: string, t: number): Vec2 | null => {
  const drawing = prepared.shotDrawings.find((candidate) => candidate.id === id);
  if (drawing === undefined) return null;
  const points = groundPointsAt(drawing, Math.min(drawing.to, Math.max(drawing.from, t)));
  if (points.length === 0) return null;
  return [points.reduce((sum, p) => sum + p[0], 0) / points.length, points.reduce((sum, p) => sum + p[1], 0) / points.length];
};

/** Where a shot's target is at scene time t: a tracked person or the ball smoothed (followed), a fixed place as it is. */
export const shotTargetAt = (prepared: Prepared, target: ShotTarget | undefined, t: number): Vec2 | null => {
  if (target === undefined) return null;
  if ("ball" in target) return smoothedAt((s) => ballAt(prepared, s), t);
  if ("drawing" in target) return drawingCentre(prepared, target.drawing, t);
  if ("point" in target || target.at !== undefined) return refAt(prepared, target, t);
  return smoothedAt((s) => refAt(prepared, target, s), t);
};

/** Whether a target moves (a person or the ball followed over time) or holds still. */
const followed = (target: ShotTarget | undefined): boolean => target !== undefined && ("ball" in target || ("track" in target && target.at === undefined));

/**
 * The way a target is heading at t (a unit pitch vector): a person's
 * facing (it follows their running, and holds when they stop) averaged over
 * the last 0.6 s, the ball's travel; null when it says nothing (a still
 * ball, a place, a drawing).
 */
const headingAt = (prepared: Prepared, target: ShotTarget | undefined, t: number): Vec2 | null => {
  if (target === undefined) return null;
  if ("track" in target) {
    const person = prepared.personOf.get(target.track);
    if (person === undefined) return null;
    const at = target.at ?? t;
    let x = 0;
    let y = 0;
    for (let k = -6; k <= 2; k += 1) {
      const motion = motionAt(person.motion, at + k * 0.1);
      if (motion === null) continue;
      x += Math.sin(motion.facing);
      y += Math.cos(motion.facing);
    }
    const length = Math.hypot(x, y);
    return length < 1e-3 ? null : [x / length, y / length];
  }
  if ("ball" in target) {
    const a = smoothedAt((s) => ballAt(prepared, s), t - 0.3);
    const b = smoothedAt((s) => ballAt(prepared, s), t + 0.3);
    if (a === null || b === null) return null;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    // Under about 1.5 m/s the ball's direction is noise.
    return length < 0.9 ? null : [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
  }
  return null;
};

/** Where a shot starts: the camera it moves from (the one on screen as its move begins) and that instant in output time. */
export type ShotStart = { previous: CameraPose; local: number };

/**
 * The camera of a named shot (tickets scl-7rb.1, scl-7rb.11): the name plus
 * its target as a camera over the scene's clock and the moment's output
 * clock. Its side and framing are fixed when the shot starts (`shot.t`); a
 * target that moves (a tracked person without `at`, the ball) is followed,
 * keeping it in the middle of the picture, while a pitch point, a person at
 * a fixed time, a drawing or the players' middle hold still. `follow` and
 * `orbit` start from the side of the camera they move from (`start`).
 */
export const shotCamera = (prepared: Prepared, shot: CameraShot, start?: ShotStart): ShotCamera => {
  if (shot.shot === "broadcast-hold") {
    const pose = broadcastAt(prepared.input, shot.t) ?? prepared.broadcastIn;
    return pose === null ? { ...shotCamera(prepared, { t: shot.t, shot: "pull-back" }, start), name: "broadcast-hold" } : { name: "broadcast-hold", at: () => pose };
  }
  if (shot.shot === "custom") {
    // Exactly the camera the person left in the editor's orbit mode, held still (no stand clearance: they chose it).
    const view = shot.view;
    const pose = view === undefined ? null : poseFromOrbit(view, view.fov);
    return pose === null ? { ...shotCamera(prepared, { t: shot.t, shot: "pull-back" }, start), name: "custom" } : { name: "custom", at: () => pose };
  }
  const first = shotTargetAt(prepared, shot.target, shot.t) ?? playersCentre(prepared, shot.t);
  // A followed target the tracker loses for a while holds where it was last seen at the shot's start.
  const targetAt = (t: number): Vec2 => (followed(shot.target) ? (shotTargetAt(prepared, shot.target, t) ?? first) : first);
  const aspect = prepared.input.aspect || 16 / 9;
  const previous = start?.previous ?? prepared.broadcastIn ?? poseFromOrbit({ target: first, distance: 30, height: 15, angle: broadcastAngle(prepared, first) });
  const previousOrbit = orbitOfPose(previous);
  const fromSide = orbitAngleOf(previous.position, first);
  switch (shot.shot) {
    case "behind-goal": {
      const goal = shot.goal ?? (first[0] < 52.5 ? "left" : "right");
      const x = goal === "left" ? -14 : 105 + 14;
      const eye = pitchToWorld([x, 34 + (first[1] - 34) * 0.3], 13);
      // A lens that shows about 32 m across at the target: the players read, the near goal drops out of the bottom.
      const reach = Math.hypot(first[0] - x, first[1] - 34);
      const fov = Math.min(40, Math.max(14, (2 * Math.atan(16 / (reach * aspect)) * 180) / Math.PI));
      // From behind the goal the camera stays put and turns to follow.
      return { name: shot.shot, at: (t) => lookAt(eye, pitchToWorld(targetAt(t)), fov) };
    }
    case "behind-player": {
      const g = SHOT_GEOMETRY.behindPlayer;
      // Without a heading of its own (a place, a still ball) the camera looks the way the broadcast camera looked.
      const towards = groundForward(previous) ?? [0, -broadcastSide(prepared)];
      const firstHeading = headingAt(prepared, shot.target, shot.t) ?? towards;
      const headAt = (t: number): Vec2 => (followed(shot.target) ? (headingAt(prepared, shot.target, t) ?? firstHeading) : firstHeading);
      return {
        name: shot.shot,
        at: (t) => {
          const at = targetAt(t);
          const [dx, dy] = headAt(t);
          const eye: Vec2 = [at[0] - dx * g.back, at[1] - dy * g.back];
          return eyeAt(eye, g.height, pitchToWorld([at[0] + dx * g.ahead, at[1] + dy * g.ahead], g.lookHeight), g.fov);
        },
      };
    }
    case "follow": {
      const g = SHOT_GEOMETRY.follow;
      return { name: shot.shot, at: (t) => orbitPose(targetAt(t), g.distance, g.height, fromSide, g.fov) };
    }
    case "orbit": {
      const g = SHOT_GEOMETRY.orbit;
      const distance = clampTo(previousOrbit?.distance ?? 20, g.distance);
      const height = clampTo(previous.position[1], g.height);
      const degrees = shot.degrees ?? DEFAULT_ORBIT_DEGREES;
      const seconds = orbitSeconds(shot.duration);
      const from = start?.local ?? 0;
      return {
        name: shot.shot,
        at: (t, local = from) => orbitPose(targetAt(t), distance, height, fromSide + degrees * applyEase("ease", Math.min(1, Math.max(0, (local - from) / seconds))), g.fov),
      };
    }
    case "side-on": {
      const g = SHOT_GEOMETRY.sideOn;
      const side = broadcastSide(prepared);
      const eyeY = side > 0 ? Math.min(68 + g.outside, first[1] + g.reach) : Math.max(-g.outside, first[1] - g.reach);
      // The lens is fixed at the shot's start (a zoom while it follows would read as a move).
      const reach = Math.max(4, Math.abs(eyeY - first[1]));
      const fov = Math.min(55, Math.max(10, (2 * Math.atan(g.across / 2 / aspect / reach) * 180) / Math.PI));
      return {
        name: shot.shot,
        at: (t) => {
          const at = targetAt(t);
          // Square to the touchline: the camera stands level with the target, so a line across the pitch through it stays upright.
          return lookAt(pitchToWorld([at[0], eyeY], g.height), pitchToWorld(at), fov);
        },
      };
    }
    case "top-down": {
      const g = SHOT_GEOMETRY.topDown;
      const side = broadcastSide(prepared);
      return { name: shot.shot, at: (t) => { const at = targetAt(t); return lookAt(pitchToWorld([at[0], at[1] + side * g.lean], g.height), pitchToWorld(at), g.fov); } };
    }
    case "reverse": {
      const g = SHOT_GEOMETRY.reverse;
      const broadcastOrbit = prepared.broadcastIn === null ? null : orbitOfPose(prepared.broadcastIn);
      const distance = clampTo(broadcastOrbit?.distance ?? 30, g.distance);
      const height = clampTo(prepared.broadcastIn?.position[1] ?? 14, g.height);
      const angle = broadcastAngle(prepared, first) + 180;
      return { name: shot.shot, at: (t) => orbitPose(targetAt(t), distance, height, angle, g.fov) };
    }
    default: {
      const [distance, height, turn, fov] = FRAMING[shot.shot];
      const angle = broadcastAngle(prepared, first) + turn;
      return { name: shot.shot, at: (t) => poseFromOrbit({ target: targetAt(t), distance, height, angle }, fov) };
    }
  }
};

/** An orbit camera round a target, raised clear of the stands. */
const orbitPose = (target: Vec2, distance: number, height: number, angle: number, fov: number): CameraPose => {
  const a = (angle * Math.PI) / 180;
  const at: Vec2 = [target[0] + Math.sin(a) * distance, target[1] + Math.cos(a) * distance];
  return eyeAt(at, height, pitchToWorld(target), fov);
};

/** The way a camera looks along the ground (a unit pitch vector), or null when it looks straight down. */
const groundForward = (pose: CameraPose): Vec2 | null => {
  const forward = rotate(pose.quaternion, [0, 0, -1]);
  const length = Math.hypot(forward[0], forward[2]);
  return length < 1e-3 ? null : [forward[0] / length, forward[2] / length];
};

/** The analysis camera from raw keys at a scene time. */
export const analysisPoseAt = (prepared: Prepared, t: number): CameraPose => {
  const orbit = cameraKeyAt(prepared.cameraKeys, t) ?? { target: [52.5, 34] as Vec2, distance: 40, height: 20, angle: 0, fov: 34 };
  return poseFromOrbit(orbit, orbit.fov ?? 34);
};

/** Lays out the camera: the opening camera and, for named shots, every move in output time. */
const planCamera = (prepared: Prepared): void => {
  const { range, entry } = prepared.input;
  const shots = [...(entry?.shots ?? [])].sort((a, b) => a.t - b.t);
  if (shots.length === 0) {
    prepared.cameraKeys = entry?.camera !== undefined && entry.camera.length > 0 ? entry.camera : defaultCamera(prepared);
    prepared.opening = { name: null, at: (t) => analysisPoseAt(prepared, t) };
    return;
  }
  const opening = openingShot(range, entry);
  const beats = prepared.beats;
  const flyIn = beats.beats.find((beat) => beat.kind === "fly-in")!;
  const flyOut = beats.beats.find((beat) => beat.kind === "fly-out")!;
  const broadcast = prepared.broadcastIn ?? undefined;
  prepared.opening = shotCamera(prepared, opening ?? { t: range.from, shot: "broadcast-hold" }, broadcast === undefined ? undefined : { previous: broadcast, local: flyIn.outFrom });
  let current = prepared.opening;
  let free = flyIn.outTo;
  for (const shot of shots) {
    if (shot === opening) continue;
    const start = Math.max(free, localAtScene(beats, shot.t));
    // A shot pushed past the end of the play by the moves before it is not taken.
    if (start >= flyOut.outFrom - 1e-6) break;
    const kind = moveKind(current.name, shot.shot, shot.transition);
    const end = start + moveSeconds(kind, shot.shot, shot.duration);
    const to = shotCamera(prepared, shot, { previous: current.at(beatAt(beats, start).scene, start), local: start });
    prepared.moves.push({ start, end, from: current, to, kind, shot });
    current = to;
    // An orbit holds the camera until it has circled.
    free = shot.shot === "orbit" ? Math.max(end, start + orbitSeconds(shot.duration)) : end;
  }
};

/**
 * When the camera has arrived at one of the moment's shots (ticket
 * scl-7rb.14, the editor's POV lane): the moment's output seconds at the end
 * of the move into it (the opening shot: the end of the fly in), or null
 * when the shot is not taken (pushed past the play's end by the moves
 * before it). `shot` must be one of the entry's own shots (compared by
 * time and name).
 */
export const shotArrival = (prepared: Prepared, shot: Pick<CameraShot, "t" | "shot">): number | null => {
  const { range, entry } = prepared.input;
  const opening = openingShot(range, entry);
  if (opening !== undefined && Math.abs(opening.t - shot.t) < 1e-6 && opening.shot === shot.shot) {
    return prepared.beats.beats.find((beat) => beat.kind === "fly-in")?.outTo ?? null;
  }
  const move = prepared.moves.find((candidate) => candidate.shot !== undefined && Math.abs(candidate.shot.t - shot.t) < 1e-6 && candidate.shot.shot === shot.shot);
  return move === undefined ? null : move.end;
};

/** Turns a camera round the world's up axis through its own position (a pan) by `degrees`. */
const pan = (pose: CameraPose, degrees: number): CameraPose => {
  const half = (degrees * Math.PI) / 360;
  const turn: Quat = [0, Math.sin(half), 0, Math.cos(half)];
  const [ax, ay, az, aw] = turn;
  const [bx, by, bz, bw] = pose.quaternion;
  return {
    ...pose,
    quaternion: [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz],
  };
};

/** How far a whip pans each camera past its shot (degrees), and how much a zoom blur narrows the lens. */
const WHIP_PAN = 28;
const ZOOM_PUNCH = 0.55;

/** The camera of one move at p (0..1, not eased) and its effect. */
const moveAt = (from: CameraPose, to: CameraPose, kind: ShotTransition, p: number, ease: (p: number) => number): { pose: CameraPose; effect: CameraEffect | null } => {
  switch (kind) {
    case "cut":
      return { pose: p < 0.5 ? from : to, effect: null };
    case "dissolve": {
      const e = applyEase("ease", p);
      return { pose: to, effect: e >= 1 ? null : { kind: "dissolve", from, p: e } };
    }
    case "whip": {
      // Spin off the first shot, cut at the blur's peak, spin into the second: the way round the two shots turn.
      const a = orbitOfPose(from);
      const b = orbitOfPose(to);
      const direction: 1 | -1 = a !== null && b !== null && angleDelta(a.angle, b.angle) < 0 ? -1 : 1;
      const strength = Math.sin(Math.PI * p) ** 2;
      const pose = p < 0.5 ? pan(from, -direction * WHIP_PAN * (2 * p) ** 3) : pan(to, direction * WHIP_PAN * (2 * (1 - p)) ** 3);
      return { pose, effect: strength < 0.01 ? null : { kind: "whip", strength, direction } };
    }
    case "zoom-blur": {
      const strength = Math.sin(Math.PI * p) ** 2;
      const pose =
        p < 0.5 ? { ...from, fov: from.fov * (1 - (1 - ZOOM_PUNCH) * (2 * p) ** 3) } : { ...to, fov: to.fov * (1 - (1 - ZOOM_PUNCH) * (2 * (1 - p)) ** 3) };
      return { pose, effect: strength < 0.01 ? null : { kind: "zoom-blur", strength } };
    }
    case "fly":
      return { pose: orbitBlend(from, to, ease(p)), effect: null };
  }
};

/** The camera and its effect at an output instant of the moment. */
export const momentCameraAt = (prepared: Prepared, at: BeatMoment): { pose: CameraPose; effect: CameraEffect | null } => {
  const { range, entry } = prepared.input;
  const opening = prepared.opening.at(at.scene, at.local);
  const broadcastIn = prepared.broadcastIn ?? opening;
  switch (at.flight.phase) {
    case "broadcast-in":
      return { pose: broadcastIn, effect: null };
    case "in": {
      const move = moveIn(range, entry);
      // With raw keys the opening is the analysis camera: a push in when it is closer than the broadcast camera.
      const closer = (orbitOfPose(opening)?.distance ?? 0) < (orbitOfPose(broadcastIn)?.distance ?? 0);
      const ease = (p: number) => (move.to === null ? (closer ? easeOutStrong(p) : applyEase("ease", p)) : flyEase(move.to, p));
      return moveAt(broadcastIn, opening, move.kind, at.flight.p, ease);
    }
    case "out": {
      const move = moveOut(entry);
      const from = shotCameraAt(prepared, at.beat.outFrom, at.scene).pose;
      return moveAt(from, prepared.broadcastOut ?? from, move.kind, at.flight.p, (p) => applyEase("ease", p));
    }
    case "broadcast-out":
      return { pose: prepared.broadcastOut ?? shotCameraAt(prepared, at.local, at.scene).pose, effect: null };
    default:
      return shotCameraAt(prepared, at.local, at.scene);
  }
};

/** The moment's own camera (between the move in and the move out) at an output instant and scene time. */
const shotCameraAt = (prepared: Prepared, local: number, scene: number): { pose: CameraPose; effect: CameraEffect | null } => {
  let camera = prepared.opening;
  for (const move of prepared.moves) {
    if (local < move.start) break;
    if (local >= move.end) {
      camera = move.to;
      continue;
    }
    const p = (local - move.start) / (move.end - move.start);
    return moveAt(move.from.at(scene, local), move.to.at(scene, local), move.kind, p, (q) => flyEase(move.to.name, q));
  }
  return { pose: camera.at(scene, local), effect: null };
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

/** The ball's spot on the ground at source time t (shared/clip-ball.ts), or null when nothing places it. */
const ballAt = (prepared: Prepared, t: number): Vec2 | null => prepared.ball.at(t);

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

/** Closest two solid players stand (metres between their spots): two tracked spots nearer than this would draw one body through the other. */
const PERSONAL_SPACE = 0.6;

/**
 * Pushes solid players' spots apart where two stand closer than
 * PERSONAL_SPACE (a duel, or the tracker's feet a little off), each half
 * the way, a few rounds; the same input always lands the same spots.
 */
const separate = (figures: Figure[]): void => {
  const order = [...figures].sort((a, b) => a.id - b.id);
  for (let round = 0; round < 3; round += 1) {
    let moved = false;
    for (let i = 0; i < order.length; i += 1) {
      for (let j = i + 1; j < order.length; j += 1) {
        const a = order[i]!.body.at;
        const b = order[j]!.body.at;
        const dx = b[0] - a[0];
        const dz = b[2] - a[2];
        const d = Math.hypot(dx, dz);
        if (d >= PERSONAL_SPACE) continue;
        // Exactly on top of each other: apart along the pitch's length, the lower id first.
        const ux = d < 1e-6 ? 1 : dx / d;
        const uz = d < 1e-6 ? 0 : dz / d;
        const push = (PERSONAL_SPACE - d) / 2;
        order[i]!.body.at = [a[0] - ux * push, a[1], a[2] - uz * push];
        order[j]!.body.at = [b[0] + ux * push, b[1], b[2] + uz * push];
        moved = true;
      }
    }
    if (!moved) break;
  }
};

const toneColour = (tone: Tone | RingTone | undefined): string => (tone === "mistake" ? STYLE.red : tone === "focus" ? STYLE.focus : STYLE.green);

/**
 * The camera through a cropped format's frame (MomentInput.frame): the crop
 * window of the broadcast camera at the fades, the same-sized window in the
 * middle of the picture during the moment's own shots, and a glide between
 * them through the moves in and out, timed like the moves themselves.
 */
const framedCamera = (prepared: Prepared, at: BeatMoment, camera: { pose: CameraPose; effect: CameraEffect | null }): { pose: CameraPose; effect: CameraEffect | null } => {
  const frame = prepared.input.frame;
  if (frame === undefined || frame === null) return camera;
  const { phase, p } = at.flight;
  const edge = phase === "broadcast-in" || phase === "in" ? frame.in : frame.out;
  const weight = phase === "broadcast-in" || phase === "broadcast-out" ? 1 : phase === "in" ? 1 - applyEase("ease", p) : phase === "out" ? applyEase("ease", p) : 0;
  const centred: PictureWindow = { x: (1 - edge.w) / 2, y: (1 - edge.h) / 2, w: edge.w, h: edge.h };
  const window: PictureWindow = {
    x: centred.x + (edge.x - centred.x) * weight,
    y: centred.y + (edge.y - centred.y) * weight,
    w: edge.w,
    h: edge.h,
  };
  const aspect = prepared.input.aspect;
  const effect = camera.effect?.kind === "dissolve" ? { ...camera.effect, from: windowPose(camera.effect.from, aspect, window) } : camera.effect;
  return { pose: windowPose(camera.pose, aspect, window), effect };
};

export const sceneStateAt = (prepared: Prepared, at: BeatMoment): SceneState => {
  const { input } = prepared;
  const { entry, range } = input;
  const t = at.scene;

  const { pose, effect } = framedCamera(prepared, at, momentCameraAt(prepared, at));

  const up: Vec3 = [0, 1, 0];
  // The figures face the camera drawing them (a dissolve's: the camera it ends on).
  const right = groundRight(pose);
  const figures: Figure[] = [];
  for (const person of prepared.people) {
    const at2 = positionAt(prepared, person, t);
    if (at2 === null) continue;
    const foot = pitchToWorld(at2);
    const offsets = jointOffsets(prepared, person, t);
    const joints = offsets.map(([u, v]): Vec3 => [foot[0] + right[0] * u + up[0] * v, foot[1] + v, foot[2] + right[2] * u]);
    const head = joints[0]!;
    const moving = motionAt(person.motion, t);
    // A kicker turns to the ball's direction and slides onto it around the strike.
    const body = kickBody(person.kicks, t, moving?.at ?? at2, moving?.facing ?? 0);
    const phase = moving?.phase ?? 0;
    const loop = (cycles: number) => ((cycles % 1) + 1) % 1;
    const kick = kickAt(person.kicks, t);
    const speed = moving?.speed ?? 0;
    const accel = moving?.accel ?? 0;
    const turn = moving?.turn ?? 0;
    const lean = Math.min(0.20, Math.max(-0.11, 0.017 * Math.min(speed, 7.5) + accel * 0.014));
    const bank = Math.min(0.22, Math.max(-0.22, -turn * (0.020 + 0.013 * Math.min(speed, 8))));
    figures.push({
      id: person.id,
      colour: person.colour,
      joints,
      foot,
      head,
      // No head labels (ticket scl-7rb.18): the number is on the solid player's back, the names stay data.
      label: null,
      focus: person.focus,
      body: {
        at: pitchToWorld(body.at),
        kit: person.kit,
        number: person.number,
        facing: body.facing,
        gait: gaitWeights(speed, kick !== null ? 0 : (moving?.jockey ?? 0)),
        loops: {
          walk: loop(phase + GAITS.walk.lead),
          jog: loop(phase + GAITS.jog.lead),
          sprint: loop(phase + GAITS.sprint.lead),
          crouchFwd: loop(phase + GAITS.crouch.lead),
          idle: t + person.id * 0.37,
          crouchIdle: loop(t / 2.92 + person.id * 0.31),
        },
        lean,
        bank,
        kick,
      },
    });
  }

  separate(figures);

  const ballPitch = ballAt(prepared, t);
  const ballHeight = prepared.ball.height(t);
  const ball = ballPitch === null ? null : pitchToWorld(ballPitch, 0.11 + ballHeight);
  const ballShadow = ballPitch === null || ballHeight < 0.05 ? null : pitchToWorld(ballPitch, 0.01);
  const overlays = entry?.overlays;
  const showBallTrail = overlays?.ballTrail === true;
  const showPlayerTrails = overlays?.playerTrails === true;
  const showAnnotations = overlays?.annotations === true;
  const trails: DrawnTrail[] = [];
  if (showBallTrail && ballPitch !== null) {
    const points: { at: Vec2; t: number; h: number }[] = [];
    const step = 1 / prepared.analysisFps;
    for (let s = t - 1.2; s <= t + 1e-6; s += step) {
      const p = ballAt(prepared, Math.min(s, t));
      if (p === null) {
        points.length = 0;
        continue;
      }
      points.push({ at: p, t: s, h: prepared.ball.height(Math.min(s, t)) });
    }
    let current: DrawnTrail | null = null;
    for (let index = 1; index < points.length; index += 1) {
      const a = points[index - 1]!;
      const b = points[index]!;
      // A pass is drawn dashed, a carry solid: the director's events say which (from a pass or
      // shot until the next event), else the ball's pace does (faster than running = a pass).
      const dashed = passingAt(prepared, b.t) ?? Math.hypot(b.at[0] - a.at[0], b.at[1] - a.at[1]) / step > 9;
      if (current === null || current.dashed !== dashed) {
        current = { points: [pitchToWorld(a.at, 0.05 + a.h)], dashed };
        trails.push(current);
      }
      current.points.push(pitchToWorld(b.at, 0.05 + b.h));
    }
  }

  const active = <T extends { from: number; to: number }>(list: readonly T[] | undefined): T[] => (list ?? []).filter((item) => t >= item.from - 1e-6 && t <= item.to + 1e-6);

  const rings: DrawnRing[] = [];
  if (showAnnotations) {
    for (const ring of active(entry?.rings)) {
      const person = prepared.personOf.get(ring.track);
      const p = person === undefined ? null : positionAt(prepared, person, t);
      if (p !== null) rings.push({ centre: pitchToWorld(p, 0.02), radius: 1.3, colour: toneColour(ring.tone) });
    }
  }

  // The agent writes no words into the 3D (ticket scl-7rb.18): an entry's callout chips are never drawn.
  const callouts: DrawnCallout[] = [];

  const measures: DrawnMeasure[] = [];
  if (showAnnotations || showPlayerTrails) for (const measurement of active(entry?.measurements)) {
    // Run lines trace a tracked player's path (player trails); the rest are agent measurements.
    if (measurement.kind === "run" ? !showPlayerTrails : !showAnnotations) continue;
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
        // The measured number only: an entry's own words are not drawn (ticket scl-7rb.18).
        label: `${metres.toFixed(1)} m`,
        sub: null,
        labelAt: pitchToWorld(lerp2(a, b, 0.5), 0.04),
        dot: true,
      });
    } else if (measurement.kind === "speed") {
      const person = prepared.personOf.get(measurement.track);
      const speed = person === undefined ? null : speedAt(prepared, person, t);
      const p = person === undefined ? null : positionAt(prepared, person, t);
      if (speed === null || p === null) continue;
      measures.push({ points: [], dashed: false, colour, label: `${(speed * 3.6).toFixed(0)} km/h`, sub: null, labelAt: pitchToWorld(p, 0), dot: false });
    } else {
      const person = prepared.personOf.get(measurement.track);
      if (person === undefined) continue;
      const path: Vec3[] = [];
      for (let s = measurement.from; s <= measurement.to + 1e-6; s += 0.1) {
        const p = positionAt(prepared, person, s);
        if (p !== null) path.push(pitchToWorld(p, 0.03));
      }
      if (path.length < 2) continue;
      measures.push({ points: path, dashed: true, colour, label: null, sub: null, labelAt: null, dot: true });
    }
  }

  const marks: DrawnMark[] = [];
  for (const drawing of prepared.drawings) {
    const opacity = groundDrawingOpacity(drawing, at, prepared.drawingTimes);
    if (opacity <= 0) continue;
    const mark = drawnShape(drawing.shape, groundPointsAt(drawing, t), drawing.radius, {
      id: drawing.id,
      colour: drawing.colour,
      width: drawing.width,
      dashed: drawing.dashed,
      fill: drawing.fill,
      fillOpacity: drawing.fillOpacity,
      opacity: drawing.opacity * opacity,
      markers: drawing.markers,
      sampled: drawing.sampled,
      screenStroke: drawing.kind === "pen",
      curve: drawing.shape === "arrow" ? groundControlsAt(drawing, t) : null,
      curve3d: drawing.shape === "arrow" && drawing.keys.some((key) => key.controls !== undefined) ? curveKindOf(drawing, entry) : undefined,
      text: drawing.text,
      note: drawing.noteOnScreen ? drawing.note : null,
      noteAt: drawing.noteAt,
    });
    if (mark !== null) marks.push(mark);
  }
  if (showAnnotations) for (const mark of active(entry?.marks)) {
    const drawn = markAt(prepared, mark, t);
    if (drawn !== null) marks.push(drawn);
  }

  const metricEntry = active(entry?.metrics).at(-1);
  // The card's number only: the metric's words are not drawn (ticket scl-7rb.18).
  const metric = metricEntry === undefined ? null : { value: metricEntry.value, unit: metricEntry.unit ?? "", label: "", tone: metricEntry.tone ?? "normal" };

  const events = prepared.events;
  let current = -1;
  events.forEach((event, index) => {
    if (event.t <= t + 1e-6) current = index;
  });
  // The events still tick the card's timeline, but the event log's words are not drawn (ticket scl-7rb.18).
  const ticks = events.map((event) => ({ t: event.t, tone: (event.tone ?? (event.kind === "mistake" ? "mistake" : "normal")) as Tone }));
  const rows: SceneState["log"]["rows"] = [];

  return {
    pose,
    effect,
    alpha: at.alpha,
    hud: at.hud,
    scene: t,
    figures,
    ball,
    ballShadow,
    trails,
    rings,
    callouts,
    measures,
    marks,
    metric,
    timeline: { from: range.from, to: range.to, now: t, ticks, speed: at.speed },
    log: { rows, current, total: rows.length },
    header: { stats: prepared.header, title: "3D REPLAY · SAME MOMENT" },
    inset: { show: entry?.inset !== false, label: input.insetLabel, aspect: input.aspect },
    panel: entry?.panel === true,
    look: prepared.look,
    players: prepared.players,
  };
};

// ---------- shapes on the grass ----------

type ShapeLook = { id?: string | null; colour: string; width: number; dashed: boolean; fill: string | null; fillOpacity: number; opacity: number; markers: boolean; sampled?: boolean; screenStroke?: boolean; curve?: readonly Vec2[] | null; curve3d?: "ribbon" | "arc"; text: string | null; note?: string | null; noteAt?: Vec2 | null };

/** Words that mark a pass or shot as an aerial, lofted action rather than a ground one. */
const LOFTED_WORDS = /\b(chipp?ed|chip|loft(?:ed)?|aerial|over the top|long ball|high ball|hoof(?:ed)?|flight(?:ed)?|fly(?:ing)?|cross(?:ed|es|ing)?)\b/i;

/**
 * Whether a curved arrow describes a lofted/aerial pass in this moment: the scene's `loftedDrawings`
 * lists it (the director agent saw the ball in the air), or its own note or label says so, a
 * ball-in-the-air correction overlaps its time, or a nearby scene event says so. Otherwise it stays the
 * grounded ribbon.
 */
const curveKindOf = (drawing: GroundDrawing, entry: MomentScene | undefined): "ribbon" | "arc" => {
  if (drawing.kind !== "arrow") return "ribbon";
  if (entry?.loftedDrawings?.includes(drawing.id)) return "arc";
  if (LOFTED_WORDS.test(`${drawing.text ?? ""} ${drawing.note ?? ""}`)) return "arc";
  const from = drawing.from;
  const to = drawing.to;
  const near = (t: number, slack = 0.35) => t >= from - slack && t <= to + slack;
  if (entry?.corrections?.ballAir?.some((stretch) => stretch.to >= from - 0.35 && stretch.from <= to + 0.35)) return "arc";
  if (entry?.corrections?.ball?.some((key) => key.air === true && near(key.t, 0.5))) return "arc";
  if (entry?.events?.some((event) => near(event.t) && LOFTED_WORDS.test(`${event.label ?? ""} ${event.kind}`))) return "arc";
  return "ribbon";
};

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
  const base = { id: look.id ?? null, shape, colour: look.colour, width: look.width, dashed: look.dashed, opacity: look.opacity, screenStroke: look.screenStroke, curve3d: look.curve3d, label: look.text, note: look.note ?? null, noteAt: look.noteAt ?? null };
  switch (shape) {
    case "arrow": {
      // A sampled screen-plane arrow already carries its whole curve on the grass; a control-point arrow is rebuilt
      // here as the ground quadratic (the 2D overlay's own rule for arrows drawn on the pitch).
      const path = look.sampled === true ? points : arrowPath(points);
      if (path.length < 2) return null;
      const controls = look.curve === undefined || look.curve === null ? null : look.curve;
      return {
        ...base,
        points: world(path),
        fill: null,
        fillOpacity: 0,
        markers: [],
        ...(controls !== null && controls.length >= 3 ? { curve: world(controls.slice(0, 3)) } : {}),
        labelAt: pitchToWorld(path[path.length - 1]!, 0.03),
      };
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
  const replaced = mark.drawing === undefined ? undefined : prepared.shotDrawings.find((drawing) => drawing.id === mark.drawing);
  return drawnShape(shape, places, mark.radius ?? null, {
    colour,
    width: 4,
    dashed: mark.dashed === true,
    fill: shape === "area" || shape === "circle" ? colour : null,
    fillOpacity: 0.2,
    opacity: 1,
    markers: false,
    curve: shape === "arrow" && places.length >= 3 ? places : null,
    // No words of the agent's (ticket scl-7rb.18): a mark that replaces a person's drawing keeps that drawing's own words (a tag's or a text's),
    // and the note they chose to show on it (ticket scl-7rb.13); any other mark is drawn without words, and a label mark not at all.
    text: replaced?.text ?? null,
    note: replaced !== undefined && replaced.noteOnScreen ? replaced.note : null,
    id: replaced?.id ?? null,
    noteAt: replaced?.noteAt ?? null,
  });
};

/** Where the footage inset sits in a 3D frame `width` x `height` (pixels): bottom-left, 300 px of a 720-high frame wide. */
export const insetRect = (width: number, height: number, aspect = width / height): { x: number; y: number; w: number; h: number } => {
  // Sized by the output's short side, shaped like the footage (a portrait output keeps a landscape inset).
  const k = Math.min(width, height) / 720;
  const w = Math.round(300 * k);
  const h = Math.round(w / aspect);
  return { x: Math.round(36 * k), y: Math.round(height - 36 * k - h), w, h };
};
