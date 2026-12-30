/**
 * A clip's 3D scene (epic scl-99s, ticket scl-99s.2): the story of each 3D
 * moment of its clip edit, told on a 3D pitch - who is who, the events, the
 * callouts, rings and measurements, the headline metric, the camera path
 * and the pacing (slow motion, freezes, a replay). Stored next to the clip
 * as `<id>.scene3d.json`, written by hand or by the director agent through
 * `PUT /api/clips/<id>/scene3d`; `docs/clip-scene3d-format.md` documents
 * every field for that reader and `validateScene3d` is the authority both
 * the server (422 with its list) and the app use.
 *
 * Each entry of `moments` tells the story of one 3D moment of the clip edit
 * (`time` entries of kind "3d"): it belongs to the 3D moment it overlaps
 * most, so dragging a moment's edges a little keeps its story. A 3D moment
 * without an entry still plays: players, poses, teams, ball, a default
 * camera move and the transitions, with no callouts.
 *
 * Units follow the clip edit: times in SOURCE seconds, pitch positions in
 * metres on a 105 x 68 pitch (x from the left goal line, y from the far
 * touchline), track ids from the clip's tracking.
 *
 * Also here: the pacing of a 3D moment as a list of beats (fade in, fly
 * in, the play with its slow motion, freezes and replays, fly out, fade
 * out), shared by the output timeline (shared/clip-timeline.ts), the editor
 * preview and the render, so all three play the same video.
 *
 * Pure data and pure functions only: imported by the app and the server.
 */

import { applyEase, clamp, EASES, round3, type Ease, type Moment3d, type TimeEffect } from "./clip-edit.js";
import { MAX_STRIPE, MIN_STRIPE, type StripeAxis } from "./clip-grass.js";
import type { Vec2 } from "./clip-pitch.js";
import type { TrackRole } from "./clip-tracking.js";
import { MAX_PEAK, rangesOverlap, type BallAir, type BallKey, type BallWith } from "./clip-ball.js";

export const SCENE3D_VERSION = 1;

export const EVENT_KINDS = ["pass", "carry", "dribble", "shot", "goal", "tackle", "interception", "run", "mistake"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const TONES = ["normal", "mistake"] as const;
/** "normal" is drawn in the house green, "mistake" in red. */
export type Tone = (typeof TONES)[number];

export const RING_TONES = ["attack", "mistake", "focus"] as const;
export type RingTone = (typeof RING_TONES)[number];

export const TEAM_ROLES = ["team-a", "team-b", "referee", "keeper", "unknown"] as const satisfies readonly TrackRole[];

/**
 * A place in the scene: a tracked person or a fixed pitch point in metres.
 * A track without `at` is wherever that person is at the current scene
 * time (it follows them); with `at` it is where they were at that time.
 */
export type Ref = { track: number; at?: number } | { point: Vec2 };

export type Identity = {
  /** A track id of the clip's tracking. */
  track: number;
  /** Overrides the tracking's team vote. */
  team?: TrackRole;
  /** Jersey number, as read in the frames ("25"). */
  number?: string;
  /** What callouts and the event log call them ("Mendes", "Köln 4"). Never an invented name. */
  label?: string;
  /** The player the moment is about: drawn in the focus colour. */
  focus?: boolean;
  /**
   * Source seconds this identity applies from and to (the window is half-open: `from` inclusive, `to` exclusive,
   * touching windows allowed). Both left out: all times. A timed window lets one track change team/kit/number/label/
   * focus part way through a moment (a tracker id swap); a track may carry several non-overlapping windows and one
   * untimed fallback. A timed identity replaces the fallback completely; fields left out are empty in its window.
   */
  from?: number;
  to?: number;
};

export type SceneEvent = {
  t: number;
  kind: EventKind;
  /** Track id of who did it, or null (a team event). */
  by: number | null;
  /** Track id of the receiver (a pass) or the opponent (a tackle). */
  to?: number;
  /** The event log's words; defaults to the kind ("Pass"). */
  label?: string;
  tone?: Tone;
  /** A pass's or shot's kicking foot, when the footage shows it; default: the foot on the ball's side. */
  foot?: "left" | "right";
};

export type Callout = { from: number; to: number; track: number; text?: string; action?: string; tone?: Tone };

export type Ring = { from: number; to: number; track: number; tone?: RingTone };

export type Measurement =
  | { kind: "distance"; from: number; to: number; a: Ref; b: Ref; label?: string; tone?: Tone }
  | { kind: "speed"; from: number; to: number; track: number; label?: string; tone?: Tone }
  | { kind: "run"; from: number; to: number; track: number; label?: string; tone?: Tone };
export const MEASUREMENT_KINDS = ["distance", "speed", "run"] as const;

export const MARK_KINDS = ["arrow", "line", "zone", "circle", "label"] as const;
export type MarkKind = (typeof MARK_KINDS)[number];
export const MARK_TONES = ["normal", "mistake", "focus"] as const;
export type MarkTone = (typeof MARK_TONES)[number];

/**
 * A shape on the grass (ticket scl-45d.2): the 3D form of the arrows, lines,
 * zones and rings a person draws in the editor, for the director to refine
 * or add. `drawing` names the clip-edit drawing a mark replaces: that
 * drawing is then not drawn on its own inside this moment.
 */
export type Mark = {
  kind: MarkKind;
  from: number;
  to: number;
  /** arrow: tail, [a bend point the curve passes through,] tip; line: 2+ points; zone: 3+ points (the outline). */
  points?: Ref[];
  /** circle and label: where. */
  at?: Ref;
  /** circle: radius in metres. */
  radius?: number;
  /** The words: a label's text, or a caption at an arrow's tip, a line's end, a zone's top or a circle. */
  text?: string;
  dashed?: boolean;
  tone?: MarkTone;
  /** Overrides the tone's colour: `#rrggbb`. */
  colour?: string;
  /** The clip-edit drawing (its item id) this mark replaces. */
  drawing?: string;
};

/** A headline number on the info card. Its `label` is kept as data but never drawn (ticket scl-7rb.18: the 3D carries no words but the person's own). */
export type Metric = { from: number; to: number; value: string; unit?: string; label?: string; tone?: Tone };

/**
 * An analysis camera: orbiting `target` (pitch metres) at `distance` metres, `height` metres up, from `angle`
 * degrees (0 = from the near touchline), with a vertical field of view of `fov` degrees (34 when left out).
 */
export type CameraKey = { t: number; target: Vec2; distance: number; height: number; angle: number; fov?: number; ease: Ease };

/**
 * The named shots (ticket scl-7rb.1): what the director picks instead of
 * raw camera numbers. The server turns a name plus a target into the
 * camera (shared/clip-scene3d-state.ts `shotCamera`).
 */
export const SHOT_NAMES = [
  "broadcast-hold",
  "push-in",
  "tactical-high",
  "behind-goal",
  "player-level",
  "pull-back",
  // Ticket scl-7rb.11: angles that change at each beat of the play.
  "behind-player",
  "follow",
  "orbit",
  "side-on",
  "top-down",
  "reverse",
  // Ticket scl-7rb.12: an angle a person set by hand in the editor's 3D preview ("Use this angle").
  "custom",
] as const;
export type ShotName = (typeof SHOT_NAMES)[number];

/** Seconds an orbit circles its target when it does not say (its `duration`). */
export const DEFAULT_ORBIT_SECONDS = 3;
/** Degrees an orbit turns round its target when it does not say. */
export const DEFAULT_ORBIT_DEGREES = 90;

/**
 * What a shot frames: a place (a tracked person, a pitch point), the ball,
 * or a clip-edit drawing (its item id; the middle of the shape on the
 * grass). A person or the ball without `at` is followed.
 */
export type ShotTarget = Ref | { ball: true } | { drawing: string };

/**
 * A `custom` shot's camera, exactly as a person left it in the editor's
 * orbit mode: looking at `target` (pitch metres, on the grass) from
 * `distance` metres away along the ground, `height` metres up, from `angle`
 * degrees (0 = from the near touchline, positive turning towards the right
 * goal), with a vertical field of view of `fov` degrees. The same orbit
 * shape as a raw camera key; the camera holds it still.
 */
export type ShotView = { target: Vec2; distance: number; height: number; angle: number; fov: number };

/** The bounds a `custom` shot's view is validated against (and the editor's orbit mode keeps inside). */
export const SHOT_VIEW_LIMITS = {
  target: { x: [-60, 165], y: [-60, 128] },
  distance: [0.5, 400],
  height: [0.3, 300],
  angle: [-360, 360],
  fov: [5, 110],
} as const;

/**
 * How the camera gets to a shot: `fly` moves there in orbit space, `whip`
 * spins there behind a sideways motion blur, `zoom-blur` punches there
 * behind a radial blur, `cut` jumps, `dissolve` cross-fades the two views.
 */
export const SHOT_TRANSITIONS = ["fly", "whip", "zoom-blur", "cut", "dissolve"] as const;
export type ShotTransition = (typeof SHOT_TRANSITIONS)[number];

export const GOALS = ["left", "right"] as const;

/**
 * One shot of a 3D moment's camera: from scene time `t` (source seconds)
 * the camera moves to `shot` framing `target` (a tracked person where they
 * are at `t`, or a pitch point; the players' middle when left out), then
 * holds still until the next shot. A shot at the moment's start is where
 * the opening move goes from the broadcast camera. `goal`: which goal a
 * `behind-goal` shot stands behind (the one nearer the target when left
 * out). `duration`: seconds of the move (output time; a move into a
 * freeze plays during the freeze).
 */
export type CameraShot = {
  t: number;
  shot: ShotName;
  target?: ShotTarget;
  goal?: (typeof GOALS)[number];
  transition?: ShotTransition;
  /** Seconds of the move (output time); an `orbit`'s: the seconds of its whole circle. */
  duration?: number;
  /** `orbit` only: degrees round the target (positive towards the right goal from the near side), default 90. */
  degrees?: number;
  /** `custom` only (and required there): the hand-set camera. */
  view?: ShotView;
};

export const SCENE_SLOW_RATES = [0.5, 0.25] as const;
export const REPLAY_RATES = [1, 0.5, 0.25] as const;
export type Pace =
  | { kind: "slow"; from: number; to: number; rate: (typeof SCENE_SLOW_RATES)[number]; label?: string }
  | { kind: "freeze"; at: number; hold: number; label?: string }
  | { kind: "replay"; from: number; to: number; rate: (typeof REPLAY_RATES)[number]; label?: string };
export const PACE_KINDS = ["slow", "freeze", "replay"] as const;

export type Corrections = {
  /** [keep, other]: the two track ids are one person; `other` takes `keep`'s identity. */
  merge?: [number, number][];
  /** Track ids that are not players (a false detection, a ball kid). */
  hide?: number[];
  /**
   * Ball positions on the ground, in pitch metres; between the first and last key they replace the tracked ball.
   * A person's key (the editor's Ball mode) also keeps the picture point they clicked (`image`), from which its
   * spot is solved again whenever the moment is drawn.
   */
  ball?: BallKey[];
  /** Stretches the ball sits at a player's feet (a carry, a dribble, a duel), in time order, never overlapping. */
  ballWith?: BallWith[];
  /** Stretches the ball flies an arc instead of rolling, in time order, never overlapping each other or a `ballWith`. */
  ballAir?: BallAir[];
};

/**
 * A team's name and kit. `colour` is the shirt (and the team's colour in
 * labels); `shorts` and `socks` complete the kit of the solid players;
 * `number` is the shirt number's colour. Anything left out comes from the
 * tracking's measured shirt colour (shorts a shade darker, socks the shirt).
 */
export type TeamLook = { name?: string; colour?: string; shorts?: string; socks?: string; number?: string };

export const PLAYER_STYLES = ["solid", "stick"] as const;
/** How the players are drawn: `solid` rigged 3D footballers in their kits (default), `stick` the earlier stick figures from the tracked skeletons. */
export type PlayerStyle = (typeof PLAYER_STYLES)[number];

export type MomentScene = {
  from: number;
  to: number;
  /** Top-right caption ("3D REPLAY · SAME MOMENT"). */
  title?: string;
  /** Top-left stats; defaults to "<n> TRACKED", "<fps> FPS", "1 CLIP". */
  header?: string[];
  teams?: Partial<Record<"team-a" | "team-b", TeamLook>>;
  identities?: Identity[];
  corrections?: Corrections;
  events?: SceneEvent[];
  callouts?: Callout[];
  rings?: Ring[];
  measurements?: Measurement[];
  metrics?: Metric[];
  camera?: CameraKey[];
  /** Named shots; an entry has `shots` or raw `camera` keys, not both. */
  shots?: CameraShot[];
  /**
   * `"person"`: a person set the shots in the editor (its Camera POV lane), so the
   * director agent keeps them unless a note inside the moment asks it to
   * redo the camera.
   */
  shotsBy?: "person";
  /**
   * `"person"`: a person corrected the ball in the editor (its Ball mode: `corrections.ball`, `ballWith`,
   * `ballAir`), so the director agent keeps those unless a note inside the moment asks it to redo the ball.
   */
  ballBy?: "person";
  pacing?: Pace[];
  /** Shapes on the grass: arrows, lines, zones, circles, labels. */
  marks?: Mark[];
  /** Clip-edit drawings (item ids) not to draw inside this moment (the footage disagrees). */
  hideDrawings?: string[];
  /**
   * Optional 3D overlays a person switches on for this moment; left out
   * means all off (a clean picture: only the person's drawings and the
   * players, with no tracked ball trail, run lines or agent marks).
   */
  overlays?: MomentOverlays;
  /** The original footage as a small inset; default true. */
  inset?: boolean;
  /**
   * The info card - the clock with its timeline and speed, the headline
   * metric and the event log; default false (hidden). The events and
   * metrics still drive kicks and stay in the scene for the day it is on.
   */
  panel?: boolean;
  /**
   * How the 3D world looks: `grey` (default) a dark-grey analysis pitch,
   * so the cut from the broadcast reads as entering the analysis; `grass`
   * a real-grass pitch in the clip's own colours under soft light;
   * `studio` the earlier dark-navy dashboard world.
   */
  look?: SceneLook;
  /** How the players are drawn: `solid` (default) or `stick`. */
  players?: PlayerStyle;
  /** An older per-moment draw rate. Saved scenes may still hold it; nothing reads it: the render request sets one rate for all (ticket scl-hyt.3). */
  renderFps?: number;
  /** Overrides of the grass measured from the footage (any field; the rest stays measured). */
  grass?: GrassOverride;
  /**
   * Seconds of the cross-fade (default 0.5) and of the camera's moves from
   * and back to the broadcast camera (default: by the move, 0.6-0.8); `out`:
   * how the camera returns to the broadcast camera (default `whip` from
   * behind a goal, else `fly`).
   */
  transition?: { fade?: number; fly?: number; out?: ShotTransition };
  /**
   * The director agent's closing words for this entry: what it did and
   * decided, and its answers to the person's notes (ticket scl-7rb.16). The
   * server stores it when an agent run finishes; the agent never writes it,
   * and a new run replaces it. The edited video's notes carry it.
   */
  summary?: string;
  /**
   * What the last finished agent run was given (ticket scl-hyt.4), written
   * by the server next to `summary`, never by the agent: its save keeps the
   * one already there. Absent on entries directed before that.
   */
  directed?: DirectedFrom;
};

/** The stretch an agent run directed, and a fingerprint of the person's notes and drawings inside it (`brief`). */
export type DirectedFrom = { from: number; to: number; brief: string };

export const SCENE_LOOKS = ["grey", "grass", "studio"] as const;
export type SceneLook = (typeof SCENE_LOOKS)[number];
/** What the retired `renderFps` of a saved entry may hold. */
const RENDER_FPS_VALUES = [30, 50] as const;
export type GrassOverride = { base?: string; stripe?: string; axis?: StripeAxis; width?: number; phase?: number };

export type Scene3d = { version: typeof SCENE3D_VERSION; clipId: string; moments: MomentScene[] };

/** Optional 3D overlays (the editor's 3D overlays switches); all off when left out. */
export type MomentOverlays = {
  /** The ball's tracked trail on the grass (default off). */
  ballTrail?: boolean;
  /** Dashed lines along the tracked players' runs (`run` measurements, default off). */
  playerTrails?: boolean;
  /** The scene entry's marks, rings and other measurements (default off). */
  annotations?: boolean;
};

/** How a person styles one 3D moment from the editor: its world, how its players are drawn, its overlays or its shots. */
export type MomentStyle = { look?: SceneLook; players?: PlayerStyle; shots?: CameraShot[]; overlays?: MomentOverlays };

/** The overlays that are switched on, with off fields dropped (an empty object means none). */
const onOverlays = (overlays: MomentOverlays): MomentOverlays => {
  const out: MomentOverlays = {};
  if (overlays.ballTrail === true) out.ballTrail = true;
  if (overlays.playerTrails === true) out.playerTrails = true;
  if (overlays.annotations === true) out.annotations = true;
  return out;
};

/**
 * The scene with one 3D moment's look and players set (the editor's Look
 * and Players pickers): written into the moment's entry (`sceneFor`), or
 * into a new entry spanning just the moment, with nothing else in it, when
 * the moment has none yet. Every other entry and field stays as it was.
 */
export const withMomentStyle = (scene: Scene3d, moment: Pick<Moment3d, "from" | "to">, style: MomentStyle): Scene3d => {
  const entry = sceneFor(scene, moment);
  if (entry !== undefined) {
    const next: MomentScene = { ...entry, ...style };
    if (style.overlays !== undefined) {
      const kept = onOverlays(style.overlays);
      if (Object.keys(kept).length === 0) delete next.overlays;
      else next.overlays = kept;
    }
    if (style.shots !== undefined) {
      // A person's shot list replaces the camera: raw keys go, and the entry grows to hold every shot (an entry directed
      // before the moment was widened would otherwise refuse a shot in the new part).
      delete next.camera;
      next.shotsBy = "person";
      if (style.shots.length === 0) {
        delete next.shots;
        delete next.shotsBy;
      }
      for (const shot of style.shots) {
        next.from = Math.min(next.from, shot.t);
        next.to = Math.max(next.to, shot.t);
      }
    }
    return { ...scene, moments: scene.moments.map((candidate) => (candidate === entry ? next : candidate)) };
  }
  const created: MomentScene = { from: moment.from, to: moment.to, ...style, ...(style.shots !== undefined && style.shots.length > 0 ? { shotsBy: "person" as const } : {}) };
  if (created.shots?.length === 0) delete created.shots;
  if (created.overlays !== undefined) {
    const kept = onOverlays(created.overlays);
    if (Object.keys(kept).length === 0) delete created.overlays;
    else created.overlays = kept;
  }
  return { ...scene, moments: [...scene.moments, created].sort((a, b) => a.from - b.from) };
};

/**
 * The scene with one 3D moment's identities set (the editor's Identity panel): written into the moment's entry, or
 * into a new entry holding only `from`, `to` and the identities when the moment has none. An empty list removes the
 * field; an entry that held nothing else is removed.
 */
export const withMomentIdentities = (scene: Scene3d, moment: Pick<Moment3d, "from" | "to">, identities: Identity[]): Scene3d => {
  const entry = sceneFor(scene, moment);
  if (identities.length === 0) {
    if (entry === undefined) return scene;
    const next: MomentScene = { ...entry };
    delete next.identities;
    if (Object.keys(next).every((key) => key === "from" || key === "to")) {
      return { ...scene, moments: scene.moments.filter((candidate) => candidate !== entry) };
    }
    return { ...scene, moments: scene.moments.map((candidate) => (candidate === entry ? next : candidate)) };
  }
  if (entry !== undefined) {
    const next: MomentScene = { ...entry, identities };
    return { ...scene, moments: scene.moments.map((candidate) => (candidate === entry ? next : candidate)) };
  }
  const created: MomentScene = { from: moment.from, to: moment.to, identities };
  return { ...scene, moments: [...scene.moments, created].sort((a, b) => a.from - b.from) };
};

/** The fields of an entry that only style the moment (the editor's pickers, overlays and POV lane write an entry holding nothing else). */
export const STYLE_ONLY_FIELDS: ReadonlySet<string> = new Set(["from", "to", "look", "players", "renderFps", "grass", "shots", "shotsBy", "ballBy", "overlays", "directed"]);

/** The correction fields the editor's Ball mode writes. */
const BALL_FIELDS = ["ball", "ballWith", "ballAir"] as const;

/**
 * Whether an entry holds only a person's styling, camera and ball (no story tied to the footage's own times): its
 * corrections, if any, are only the person's ball.
 */
export const styleOnlyEntry = (entry: MomentScene): boolean =>
  Object.keys(entry).every((key) => STYLE_ONLY_FIELDS.has(key) || (key === "corrections" && entry.ballBy === "person" && Object.keys(entry.corrections ?? {}).every((field) => (BALL_FIELDS as readonly string[]).includes(field))));

/** Whether a field holds anything (an empty list or object says nothing). */
const holdsSomething = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== "" && (typeof value !== "object" || Object.keys(value as object).length > 0);

/**
 * Whether an entry tells a story (ticket scl-hyt.4): content beyond what a
 * person sets in the editor, which is its range, look, players, shots,
 * identities, ball corrections, overlays and grass. The agent is needed only
 * for a moment without one.
 */
export const hasStory = (entry: MomentScene | undefined): entry is MomentScene =>
  entry !== undefined &&
  Object.entries(entry).some(([key, value]) =>
    key === "corrections"
      ? Object.entries(value as Corrections).some(([field, list]) => !(BALL_FIELDS as readonly string[]).includes(field) && holdsSomething(list))
      : !STYLE_ONLY_FIELDS.has(key) && key !== "identities" && holdsSomething(value),
  );

/** The stretch an entry's story was told for: what its agent run directed, else (an older or hand-written entry) its own range. */
export const storyRange = (entry: MomentScene): { from: number; to: number } => ({ from: entry.directed?.from ?? entry.from, to: entry.directed?.to ?? entry.to });

/** Whether an entry's story still covers the whole moment (within 0.05 s): not after the moment moved past it or was lengthened. */
export const storySpansMoment = (entry: MomentScene, moment: Pick<Moment3d, "from" | "to">): boolean => {
  const told = storyRange(entry);
  return told.from <= moment.from + 0.05 && told.to >= moment.to - 0.05;
};

/** Every time the ball corrections name (keys, and the ends of the feet and air stretches). */
const ballTimes = (corrections: Corrections | undefined): number[] => [
  ...(corrections?.ball ?? []).map((key) => key.t),
  ...[...(corrections?.ballWith ?? []), ...(corrections?.ballAir ?? [])].flatMap((range) => [range.from, range.to]),
];

/** A 3D moment's ball as the editor's Ball mode edits it: the keys, the stretches at a player's feet, the stretches in the air. */
export type MomentBall = { ball: BallKey[]; ballWith: BallWith[]; ballAir: BallAir[] };

/** The ball corrections of a scene entry (empty lists when it has none). */
export const momentBallOf = (entry: MomentScene | undefined): MomentBall => ({
  ball: [...(entry?.corrections?.ball ?? [])].sort((a, b) => a.t - b.t),
  ballWith: [...(entry?.corrections?.ballWith ?? [])].sort((a, b) => a.from - b.from),
  ballAir: [...(entry?.corrections?.ballAir ?? [])].sort((a, b) => a.from - b.from),
});

/**
 * The scene with one 3D moment's ball replaced (the editor's Ball mode): the
 * keys, feet stretches and air stretches are written into the moment's entry
 * as the person's (`"ballBy": "person"`), every other correction and field
 * kept; the entry widens to hold every time it names. With no entry yet, one
 * spanning the moment is made holding only the ball. An empty ball clears
 * the three lists and `ballBy`.
 */
export const withMomentBall = (scene: Scene3d, moment: Pick<Moment3d, "from" | "to">, ball: MomentBall): Scene3d => {
  const sorted: MomentBall = {
    ball: [...ball.ball].sort((a, b) => a.t - b.t),
    ballWith: [...ball.ballWith].sort((a, b) => a.from - b.from),
    ballAir: [...ball.ballAir].sort((a, b) => a.from - b.from),
  };
  const empty = sorted.ball.length === 0 && sorted.ballWith.length === 0 && sorted.ballAir.length === 0;
  const times = ballTimes(sorted);
  const apply = (target: MomentScene): MomentScene => {
    const next: MomentScene = { ...target };
    const corrections: Corrections = { ...(target.corrections ?? {}) };
    for (const field of BALL_FIELDS) delete corrections[field];
    if (!empty) {
      if (sorted.ball.length > 0) corrections.ball = sorted.ball;
      if (sorted.ballWith.length > 0) corrections.ballWith = sorted.ballWith;
      if (sorted.ballAir.length > 0) corrections.ballAir = sorted.ballAir;
      next.ballBy = "person";
    } else delete next.ballBy;
    if (Object.keys(corrections).length > 0) next.corrections = corrections;
    else delete next.corrections;
    for (const t of times) {
      next.from = Math.min(next.from, t);
      next.to = Math.max(next.to, t);
    }
    return next;
  };
  const entry = sceneFor(scene, moment);
  if (entry !== undefined) return { ...scene, moments: scene.moments.map((candidate) => (candidate === entry ? apply(candidate) : candidate)) };
  if (empty) return scene;
  return { ...scene, moments: [...scene.moments, apply({ from: moment.from, to: moment.to })].sort((a, b) => a.from - b.from) };
};

/** Shots in time order, each at least this far after the one before (validated). */
export const SHOT_MIN_GAP = 0.06;

/**
 * A 3D moment's camera POVs (its `shots`, ticket scl-7rb.14) after the
 * moment's range changed in the editor: a moved moment (same length)
 * carries them along by the same offset; a resized one keeps their times.
 * Then every POV outside the new range goes, except the one still in
 * effect at the new start, which is clipped onto it (so the camera the
 * moment opens on stays the one it had there). Answers the new list and
 * how many POVs were dropped.
 */
export const shotsAfterRangeChange = (
  shots: readonly CameraShot[],
  before: { from: number; to: number },
  after: { from: number; to: number },
): { shots: CameraShot[]; dropped: number } => {
  const moved = Math.abs(after.to - after.from - (before.to - before.from)) < 1e-6;
  const shift = moved ? after.from - before.from : 0;
  const sorted = [...shots].sort((a, b) => a.t - b.t).map((shot) => (shift === 0 ? shot : { ...shot, t: round3(shot.t + shift) }));
  const inside = sorted.filter((shot) => shot.t >= after.from - 1e-6 && shot.t <= after.to + 1e-6);
  const before0 = sorted.filter((shot) => shot.t < after.from - 1e-6);
  const carried = before0[before0.length - 1];
  const kept = [...inside];
  if (carried !== undefined && !inside.some((shot) => shot.t - after.from < SHOT_MIN_GAP)) kept.unshift({ ...carried, t: round3(after.from) });
  return { shots: kept, dropped: sorted.length - kept.length };
};

/**
 * The scene with one 3D moment's shots replaced (the POV lane: the moment
 * moved, was resized or deleted). The moment's entry is the one that
 * matched it at `before` (its range before the change), else the one
 * matching `after`. `shotsBy` is kept as it was (moving an agent's camera
 * along with its moment does not make it the person's). An entry holding
 * only styling follows the moment exactly; an agent's story keeps its
 * range (its times are the footage's), widened to hold every shot. With no
 * entry, a non-empty list makes one holding just the shots as the
 * person's. `by` restores a remembered owner along with the shots (an undo
 * bringing back POVs that a delete had cleared, `shotsBy` and all).
 */
export const withMomentShots = (
  scene: Scene3d,
  before: { from: number; to: number },
  after: { from: number; to: number },
  shots: readonly CameraShot[],
  by?: { shotsBy: MomentScene["shotsBy"] },
): Scene3d => {
  const entry = sceneFor(scene, before) ?? sceneFor(scene, after);
  const sorted = [...shots].sort((a, b) => a.t - b.t);
  if (entry === undefined) {
    if (sorted.length === 0) return scene;
    const created: MomentScene = { from: after.from, to: after.to, shots: sorted, ...(by === undefined || by.shotsBy !== undefined ? { shotsBy: "person" as const } : {}) };
    return { ...scene, moments: [...scene.moments, created].sort((a, b) => a.from - b.from) };
  }
  const next: MomentScene = { ...entry };
  if (sorted.length === 0) {
    delete next.shots;
    delete next.shotsBy;
  } else {
    next.shots = sorted;
    delete next.camera;
    if (by !== undefined) {
      if (by.shotsBy === undefined) delete next.shotsBy;
      else next.shotsBy = by.shotsBy;
    }
  }
  if (styleOnlyEntry(entry)) {
    next.from = after.from;
    next.to = after.to;
  }
  // The ball's corrections keep their footage times (the ball is where the footage shows it): the entry must still hold them.
  for (const t of ballTimes(next.corrections)) {
    next.from = Math.min(next.from, t);
    next.to = Math.max(next.to, t);
  }
  for (const shot of sorted) {
    // A target pinned to an instant (`{track, at}`) keeps its footage time: the entry must still hold it.
    const pinned = shot.target !== undefined && "track" in shot.target && shot.target.at !== undefined ? [shot.target.at] : [];
    for (const t of [shot.t, ...pinned]) {
      next.from = Math.min(next.from, t);
      next.to = Math.max(next.to, t);
    }
  }
  return { ...scene, moments: scene.moments.map((candidate) => (candidate === entry ? next : candidate)).sort((a, b) => a.from - b.from) };
};

export const emptyScene3d = (clipId: string): Scene3d => ({ version: SCENE3D_VERSION, clipId, moments: [] });

export const DEFAULT_FADE = 0.5;
/** Seconds of a camera move with no duration of its own: short and decisive, like a broadcast analysis. */
export const DEFAULT_FLY = 0.8;
/** Seconds of a whip, a zoom blur or a dissolve. */
export const DEFAULT_EFFECT = 0.6;
/** Seconds the opening beat lasts when the first shot holds the broadcast camera (nothing moves; the overlay fades in). */
const HOLD_IN = 0.4;
const MAX_MOMENT_OUTPUT = 180;

/**
 * The scene entry of a 3D moment: the entry overlapping it most (ties go
 * to the earlier entry), or undefined.
 */
export const sceneFor = (scene: Scene3d | null | undefined, moment: Pick<Moment3d, "from" | "to">): MomentScene | undefined => {
  if (scene === null || scene === undefined) return undefined;
  let best: MomentScene | undefined;
  let bestOverlap = 0;
  for (const entry of scene.moments) {
    const overlap = Math.min(entry.to, moment.to) - Math.max(entry.from, moment.from);
    if (overlap > bestOverlap + 1e-6) {
      best = entry;
      bestOverlap = overlap;
    }
  }
  return best;
};

// ---------- beats: the pacing of one 3D moment ----------

export type Beat =
  | { kind: "fade-in" | "fly-in"; at: number; outFrom: number; outTo: number; label: string }
  | { kind: "play"; srcFrom: number; srcTo: number; rate: number; replay: boolean; outFrom: number; outTo: number; label: string }
  | { kind: "hold"; at: number; outFrom: number; outTo: number; label: string }
  | { kind: "fly-out" | "fade-out"; at: number; outFrom: number; outTo: number; label: string };

export type Beats = { from: number; to: number; beats: Beat[]; duration: number; fade: number; /** Seconds of the move in. */ fly: number; /** Seconds of the move out. */ flyOut: number };

/** Where a 3D moment is at one of its own output times. */
export type BeatMoment = {
  beat: Beat;
  /** Seconds into the moment's output. */
  local: number;
  /** The scene's clock, in source seconds (held during fades, flights and freezes). */
  scene: number;
  /** 0..1 through the current beat. */
  progress: number;
  /** Opacity of the 3D picture over the footage. */
  alpha: number;
  /** Opacity of the 2D overlay (headline, timeline, event log, header, inset). */
  hud: number;
  /** "in" = broadcast -> the opening shot (p: 0..1 through the move, not eased), "out" = back to the broadcast camera, "analysis" = the moment's own camera. */
  flight: { phase: "broadcast-in" | "in" | "analysis" | "out" | "broadcast-out"; p: number };
  /** The speed caption: "REAL TIME", "0.5× SPEED", "FREEZE" or "REPLAY"; a pace's own `label` is not drawn (ticket scl-7rb.18). */
  speed: string;
  frozen: boolean;
  rate: number;
};

const EPSILON = 1e-6;

const speedLabel = (rate: number): string => (rate >= 1 ? "REAL TIME" : `${rate}× SPEED`);

/** Two freezes this close (source seconds) are at the same instant: the clip edit's visibility slack. */
export const SAME_INSTANT = 0.0015;

/** A freeze of the 3D play: the clip edit's own (`owner`) or the scene entry's pacing. */
export type MomentFreeze = { at: number; hold: number; label?: string; owner: boolean };

/**
 * The clip edit's footage freezes strictly inside a 3D moment (ticket
 * scl-45d.4): each holds the 3D play at its instant for its hold, as if the
 * scene's pacing had a freeze there. Several at one instant add up, as in
 * the footage. A freeze exactly at the moment's `from` or `to` is not
 * inside: it holds the footage before or after the 3D.
 */
export const footageFreezesIn = (time: readonly TimeEffect[], range: { from: number; to: number }): { at: number; hold: number }[] => {
  const out: { at: number; hold: number }[] = [];
  for (const effect of time) {
    if (effect.kind !== "freeze" || effect.at <= range.from + EPSILON || effect.at >= range.to - EPSILON) continue;
    const same = out.find((other) => Math.abs(other.at - effect.at) <= SAME_INSTANT);
    if (same !== undefined) same.hold += effect.hold;
    else out.push({ at: effect.at, hold: effect.hold });
  }
  return out.sort((a, b) => a.at - b.at);
};

/**
 * Every freeze of a 3D moment's play, in time order: the scene entry's
 * pacing freezes plus the clip edit's footage freezes inside it. Where the
 * clip edit has a freeze at the same instant as a pacing freeze, the clip
 * edit's wins (the person's hold, not the sum of both).
 */
export const momentFreezes = (range: { from: number; to: number }, entry: MomentScene | undefined, footage: readonly { at: number; hold: number }[] = []): MomentFreeze[] => {
  const from = range.from;
  const to = Math.max(from, range.to);
  const allPaced = (entry?.pacing ?? []).flatMap((pace) =>
    pace.kind === "freeze" && pace.at >= from - EPSILON && pace.at <= to + EPSILON ? [{ at: clamp(pace.at, from, to), hold: pace.hold, label: pace.label, owner: false }] : [],
  );
  const same = (a: number, b: number) => Math.abs(a - b) <= SAME_INSTANT;
  // The person's hold; the scene's caption, when its pacing freezes the same instant.
  const owned: MomentFreeze[] = footage
    .filter((freeze) => freeze.at > from + EPSILON && freeze.at < to - EPSILON)
    .map((freeze) => ({ at: freeze.at, hold: freeze.hold, label: allPaced.find((pace) => same(pace.at, freeze.at))?.label, owner: true }));
  const paced = allPaced.filter((pace) => !owned.some((freeze) => same(freeze.at, pace.at)));
  return [...owned, ...paced].sort((a, b) => a.at - b.at);
};

/**
 * The beats of a 3D moment [from, to] under its scene entry's pacing:
 * fade in and fly in (the scene held at `from`), the play (real time, slow
 * stretches, freezes, then any replays), fly out and fade out (held at
 * `to`). The moment's output length is the sum of its beats. `footage`:
 * the clip edit's freezes inside the moment (`footageFreezesIn`), which hold
 * the 3D play like pacing freezes (see `momentFreezes`).
 */
export const momentBeats = (range: { from: number; to: number }, entry?: MomentScene, footage: readonly { at: number; hold: number }[] = []): Beats => {
  const from = range.from;
  const to = Math.max(from, range.to);
  const fade = clamp(entry?.transition?.fade ?? DEFAULT_FADE, 0.1, 2);
  const fly = moveInSeconds(range, entry);
  const flyOut = moveOutSeconds(entry);
  const pacing = entry?.pacing ?? [];
  const slows = pacing
    .flatMap((pace) => (pace.kind === "slow" ? [{ from: Math.max(from, pace.from), to: Math.min(to, pace.to), rate: pace.rate, label: pace.label }] : []))
    .filter((slow) => slow.to - slow.from > EPSILON)
    .sort((a, b) => a.from - b.from);
  const freezes = momentFreezes(range, entry, footage);
  const replays = pacing.flatMap((pace) =>
    pace.kind === "replay" ? [{ from: Math.max(from, pace.from), to: Math.min(to, pace.to), rate: pace.rate, label: pace.label }] : [],
  );

  const beats: Beat[] = [];
  let out = 0;
  const push = (beat: Beat) => {
    beats.push(beat);
    out = beat.outTo;
  };
  push({ kind: "fade-in", at: from, outFrom: out, outTo: out + fade, label: "FREEZE" });
  push({ kind: "fly-in", at: from, outFrom: out, outTo: out + fly, label: "FREEZE" });

  const cuts = new Set<number>([from, to]);
  for (const slow of slows) cuts.add(slow.from).add(slow.to);
  for (const freeze of freezes) cuts.add(freeze.at);
  const points = [...cuts].sort((a, b) => a - b);
  let freezeIndex = 0;
  for (let index = 0; index < points.length; index += 1) {
    const at = points[index]!;
    while (freezeIndex < freezes.length && Math.abs(freezes[freezeIndex]!.at - at) <= EPSILON) {
      const freeze = freezes[freezeIndex]!;
      push({ kind: "hold", at, outFrom: out, outTo: out + freeze.hold, label: "FREEZE" });
      freezeIndex += 1;
    }
    const next = points[index + 1];
    if (next === undefined || next - at <= EPSILON) continue;
    const mid = (at + next) / 2;
    const slow = slows.find((candidate) => mid >= candidate.from && mid <= candidate.to);
    const rate = slow?.rate ?? 1;
    push({ kind: "play", srcFrom: at, srcTo: next, rate, replay: false, outFrom: out, outTo: out + (next - at) / rate, label: speedLabel(rate) });
  }
  for (const replay of replays) {
    if (replay.to - replay.from <= EPSILON) continue;
    push({
      kind: "play",
      srcFrom: replay.from,
      srcTo: replay.to,
      rate: replay.rate,
      replay: true,
      outFrom: out,
      outTo: out + (replay.to - replay.from) / replay.rate,
      label: replay.rate >= 1 ? "REPLAY" : `REPLAY · ${replay.rate}×`,
    });
  }
  // The flight out starts where the story ended: the moment's last frame.
  push({ kind: "fly-out", at: to, outFrom: out, outTo: out + flyOut, label: "FREEZE" });
  push({ kind: "fade-out", at: to, outFrom: out, outTo: out + fade, label: "FREEZE" });
  return { from, to, beats, duration: out, fade, fly, flyOut };
};

// ---------- camera moves: which transition, how long, which ease ----------

/** The opening shot of an entry: its shot at the moment's start, if any. */
export const openingShot = (range: { from: number }, entry: MomentScene | undefined): CameraShot | undefined => {
  const first = [...(entry?.shots ?? [])].sort((a, b) => a.t - b.t)[0];
  return first !== undefined && first.t <= range.from + 0.05 ? first : undefined;
};

/** The shot the camera is in when the moment ends (the broadcast camera's when there are no shots). */
const closingShot = (entry: MomentScene | undefined): CameraShot | undefined => [...(entry?.shots ?? [])].sort((a, b) => a.t - b.t).at(-1);

/** How a move between two shots goes when the entry does not say: a whip to or from a far angle (behind a goal, the reverse angle), else a fly. */
export const moveKind = (from: ShotName | null, to: ShotName | null, explicit?: ShotTransition): ShotTransition =>
  explicit ?? (FAR_ANGLES.has(from) || FAR_ANGLES.has(to) ? "whip" : "fly");

/** Shots whose angle is far from every other (behind a goal, the far touchline): reached with a whip unless they say. */
const FAR_ANGLES = new Set<ShotName | null>(["behind-goal", "reverse"]);

/** Seconds a move takes when it does not say: a cut none, a whip, zoom blur or dissolve 0.6, a fly 0.8 (0.7 pulling back). */
export const moveSeconds = (kind: ShotTransition, to: ShotName | null, explicit?: number): number => {
  if (kind === "cut") return 0;
  // An orbit's duration is its whole circle; the move onto it takes the circle's first part.
  if (to === "orbit") return Math.min(kind === "fly" ? DEFAULT_FLY : DEFAULT_EFFECT, 0.4 * orbitSeconds(explicit));
  if (explicit !== undefined) return clamp(explicit, 0.2, 5);
  if (kind !== "fly") return DEFAULT_EFFECT;
  return to === "pull-back" || to === "broadcast-hold" ? 0.7 : DEFAULT_FLY;
};

/** Output seconds an orbit takes to circle its target. */
export const orbitSeconds = (duration: number | undefined): number => clamp(duration ?? DEFAULT_ORBIT_SECONDS, 0.5, 20);

/** The move in from the broadcast camera to the opening shot: its kind and seconds. */
export const moveIn = (range: { from: number }, entry: MomentScene | undefined): { kind: ShotTransition; seconds: number; to: ShotName | null } => {
  const shots = entry?.shots ?? [];
  const opening = openingShot(range, entry);
  if (shots.length > 0 && (opening === undefined || opening.shot === "broadcast-hold")) {
    // Nothing moves: a short beat at the broadcast camera while the overlay comes in.
    return { kind: "fly", seconds: clamp(opening?.duration ?? HOLD_IN, 0.2, 5), to: "broadcast-hold" };
  }
  const to = opening?.shot ?? null;
  const kind = moveKind("broadcast-hold", to, opening?.transition);
  const explicit = to === "orbit" ? opening?.duration : (opening?.duration ?? entry?.transition?.fly);
  return { kind, seconds: moveSeconds(kind, to, explicit), to };
};

/** The move out, back to the broadcast camera: its kind and seconds. */
export const moveOut = (entry: MomentScene | undefined): { kind: ShotTransition; seconds: number; from: ShotName | null } => {
  const from = closingShot(entry)?.shot ?? null;
  const kind = moveKind(from, "broadcast-hold", entry?.transition?.out);
  return { kind, seconds: moveSeconds(kind, "broadcast-hold", entry?.transition?.fly), from };
};

const moveInSeconds = (range: { from: number }, entry: MomentScene | undefined): number => moveIn(range, entry).seconds;
const moveOutSeconds = (entry: MomentScene | undefined): number => moveOut(entry).seconds;

/** The cubic Bézier easing curve through (0,0), (x1,y1), (x2,y2), (1,1) at x = p (CSS's cubic-bezier). */
const cubicBezier = (x1: number, y1: number, x2: number, y2: number, p: number): number => {
  const x = clamp(p, 0, 1);
  const along = (a: number, b: number, u: number) => 3 * a * u * (1 - u) ** 2 + 3 * b * u * u * (1 - u) + u * u * u;
  // Solve x(u) = x by bisection: monotone for x1, x2 in [0, 1], and exact enough in 30 steps.
  let lo = 0;
  let hi = 1;
  for (let step = 0; step < 30; step += 1) {
    const mid = (lo + hi) / 2;
    if (along(x1, x2, mid) < x) lo = mid;
    else hi = mid;
  }
  return along(y1, y2, (lo + hi) / 2);
};

/** A strong ease-out: off the mark quickly (but not with a jolt), settling softly - a push-in. */
export const easeOutStrong = (p: number): number => cubicBezier(0.2, 0, 0, 1, p);

/** How a fly into `to` is eased: a push in closer decelerates hard, everything else eases in and out. */
export const flyEase = (to: ShotName | null, p: number): number =>
  to === "push-in" || to === "player-level" || to === "behind-player" ? easeOutStrong(p) : applyEase("ease", p);

const smooth = (p: number): number => applyEase("ease", p);

/** The moment at one of its own output times (clamped to its length). */
export const beatAt = (beats: Beats, local: number): BeatMoment => {
  const t = clamp(local, 0, beats.duration);
  let beat = beats.beats[beats.beats.length - 1]!;
  for (const candidate of beats.beats) {
    if (t <= candidate.outTo + EPSILON) {
      beat = candidate;
      break;
    }
  }
  const span = beat.outTo - beat.outFrom;
  const progress = span <= EPSILON ? 1 : clamp((t - beat.outFrom) / span, 0, 1);
  const base = { beat, local: t, progress, speed: beat.label };
  switch (beat.kind) {
    case "fade-in":
      return { ...base, scene: beat.at, alpha: progress, hud: 0, flight: { phase: "broadcast-in", p: 0 }, frozen: true, rate: 0 };
    case "fly-in":
      return { ...base, scene: beat.at, alpha: 1, hud: smooth(clamp(progress * 1.6 - 0.3, 0, 1)), flight: { phase: "in", p: progress }, frozen: true, rate: 0 };
    case "play":
      return {
        ...base,
        scene: beat.srcFrom + (t - beat.outFrom) * beat.rate,
        alpha: 1,
        hud: 1,
        flight: { phase: "analysis", p: 0 },
        frozen: false,
        rate: beat.rate,
      };
    case "hold":
      return { ...base, scene: beat.at, alpha: 1, hud: 1, flight: { phase: "analysis", p: 0 }, frozen: true, rate: 0 };
    case "fly-out":
      return { ...base, scene: beat.at, alpha: 1, hud: 1 - smooth(clamp(progress * 1.6, 0, 1)), flight: { phase: "out", p: progress }, frozen: true, rate: 0 };
    case "fade-out":
      return { ...base, scene: beat.at, alpha: 1 - progress, hud: 0, flight: { phase: "broadcast-out", p: 1 }, frozen: true, rate: 0 };
  }
};

/** The first output time of a moment at which its scene shows source time `source` (in the play, not a replay). */
export const localAtScene = (beats: Beats, source: number): number => {
  for (const beat of beats.beats) {
    if (beat.kind === "play" && !beat.replay && source >= beat.srcFrom - EPSILON && source <= beat.srcTo + EPSILON) {
      return beat.outFrom + (clamp(source, beat.srcFrom, beat.srcTo) - beat.srcFrom) / beat.rate;
    }
    if (beat.kind === "hold" && Math.abs(beat.at - source) <= EPSILON) return beat.outFrom;
  }
  return source <= beats.from ? 0 : beats.duration;
};

/** The analysis camera at a scene time: keys held before the first and after the last, glided in between. */
export const cameraKeyAt = (keys: readonly CameraKey[], t: number): Omit<CameraKey, "t" | "ease"> | null => {
  // An old key without a field of view has the analysis camera's 34°.
  const sorted = [...keys].sort((a, b) => a.t - b.t);
  const first = sorted[0];
  if (first === undefined) return null;
  if (sorted.length === 1 || t <= first.t) return first;
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const a = sorted[index]!;
    const b = sorted[index + 1]!;
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      const p = span <= 0 ? 1 : applyEase(a.ease, (t - a.t) / span);
      return {
        target: [a.target[0] + (b.target[0] - a.target[0]) * p, a.target[1] + (b.target[1] - a.target[1]) * p],
        distance: a.distance + (b.distance - a.distance) * p,
        height: a.height + (b.height - a.height) * p,
        angle: a.angle + (b.angle - a.angle) * p,
        fov: (a.fov ?? 34) + ((b.fov ?? 34) - (a.fov ?? 34)) * p,
      };
    }
  }
  return sorted[sorted.length - 1]!;
};

// ---------- validation ----------

export type SceneProblem = { path: string; message: string };

const COLOR = /^#[0-9a-fA-F]{6}$/;
const MAX_TEXT = 120;
/** The longest director summary an entry keeps (`summary`). */
export const MAX_SUMMARY = 8000;

type Ctx = { problems: SceneProblem[]; duration: number | null };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const num = (ctx: Ctx, value: unknown, path: string, min: number, max: number): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    ctx.problems.push({ path, message: "must be a number" });
    return null;
  }
  if (value < min || value > max) {
    ctx.problems.push({ path, message: `must be between ${min} and ${max}` });
    return null;
  }
  return value;
};

const time = (ctx: Ctx, value: unknown, path: string, range?: { from: number; to: number }): number | null => {
  const t = num(ctx, value, path, 0, ctx.duration === null ? 3600 : round3(ctx.duration + 0.05));
  if (t !== null && range !== undefined && (t < range.from - 0.05 || t > range.to + 0.05)) {
    ctx.problems.push({ path, message: `must lie inside this moment (${range.from}..${range.to})` });
    return null;
  }
  return t;
};

const oneOf = <T extends string | number>(ctx: Ctx, value: unknown, path: string, options: readonly T[]): T | null => {
  if (!options.includes(value as T)) {
    ctx.problems.push({ path, message: `must be one of ${options.map((option) => JSON.stringify(option)).join(", ")}` });
    return null;
  }
  return value as T;
};

const list = (ctx: Ctx, value: unknown, path: string, max: number): unknown[] | null => {
  if (!Array.isArray(value)) {
    ctx.problems.push({ path, message: "must be an array" });
    return null;
  }
  if (value.length > max) {
    ctx.problems.push({ path, message: `must have at most ${max} entries` });
    return null;
  }
  return value;
};

const optional = (value: unknown): boolean => value === undefined;

const text = (ctx: Ctx, value: unknown, path: string, required: boolean): void => {
  if (value === undefined && !required) return;
  if (typeof value !== "string" || value.length > MAX_TEXT || (required && value.trim() === "")) {
    ctx.problems.push({ path, message: `must be ${required ? "a non-empty" : "a"} string of at most ${MAX_TEXT} characters` });
  }
};

const trackId = (ctx: Ctx, value: unknown, path: string): void => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) ctx.problems.push({ path, message: "must be a track id (a whole number from the tracking)" });
};

const pitchPoint = (ctx: Ctx, value: unknown, path: string): void => {
  if (!Array.isArray(value) || value.length !== 2) {
    ctx.problems.push({ path, message: "must be a pitch point [x, y] in metres" });
    return;
  }
  num(ctx, value[0], `${path}[0]`, -20, 125);
  num(ctx, value[1], `${path}[1]`, -20, 88);
};

const tone = (ctx: Ctx, value: unknown, path: string, options: readonly string[] = TONES): void => {
  if (value !== undefined) oneOf(ctx, value, path, options);
};

const only = (ctx: Ctx, value: Record<string, unknown>, path: string, keys: string[], what: string): void => {
  for (const key of Object.keys(value)) if (!keys.includes(key)) ctx.problems.push({ path: `${path}.${key}`, message: `is not ${what} field` });
};

/** A {from, to} span inside the moment. */
const span = (ctx: Ctx, value: Record<string, unknown>, path: string, range: { from: number; to: number }): void => {
  const from = time(ctx, value["from"], `${path}.from`, range);
  const to = time(ctx, value["to"], `${path}.to`, range);
  if (from !== null && to !== null && to < from) ctx.problems.push({ path: `${path}.to`, message: "must not be before from" });
};

const REF_SHAPE = 'must be {"track": id}, {"track": id, "at": seconds} or {"point": [x, y]}';

const ref = (ctx: Ctx, value: unknown, path: string, range: { from: number; to: number }): void => {
  if (!isObject(value)) {
    ctx.problems.push({ path, message: REF_SHAPE });
    return;
  }
  if (value["track"] !== undefined && value["point"] === undefined) {
    only(ctx, value, path, ["track", "at"], "a place");
    trackId(ctx, value["track"], `${path}.track`);
    if (value["at"] !== undefined) time(ctx, value["at"], `${path}.at`, range);
  } else if (value["point"] !== undefined && value["track"] === undefined) {
    only(ctx, value, path, ["point"], "a place");
    pitchPoint(ctx, value["point"], `${path}.point`);
  } else ctx.problems.push({ path, message: REF_SHAPE });
};

const SHOT_TARGET_SHAPE = 'must be {"track": id} (optionally with "at"), {"point": [x, y]}, {"ball": true} or {"drawing": "<clip-edit drawing id>"}';

/** A shot's target: a place, the ball or a clip-edit drawing. */
const shotTarget = (ctx: Ctx, value: unknown, path: string, range: { from: number; to: number }): void => {
  if (isObject(value) && value["ball"] !== undefined) {
    only(ctx, value, path, ["ball"], "a shot target");
    if (value["ball"] !== true) ctx.problems.push({ path: `${path}.ball`, message: "must be true" });
  } else if (isObject(value) && value["drawing"] !== undefined) {
    only(ctx, value, path, ["drawing"], "a shot target");
    if (typeof value["drawing"] !== "string" || value["drawing"].trim() === "") ctx.problems.push({ path: `${path}.drawing`, message: "must be the id of a clip-edit drawing" });
  } else if (isObject(value) && (value["track"] !== undefined || value["point"] !== undefined)) ref(ctx, value, path, range);
  else ctx.problems.push({ path, message: SHOT_TARGET_SHAPE });
};

/** A custom shot's hand-set camera (ShotView). */
const shotView = (ctx: Ctx, value: unknown, path: string): void => {
  if (!isObject(value)) return void ctx.problems.push({ path, message: "must be an object {target, distance, height, angle, fov}" });
  only(ctx, value, path, ["target", "distance", "height", "angle", "fov"], "a shot view");
  const limits = SHOT_VIEW_LIMITS;
  const target = value["target"];
  if (!Array.isArray(target) || target.length !== 2) ctx.problems.push({ path: `${path}.target`, message: "must be a pitch point [x, y] in metres" });
  else {
    num(ctx, target[0], `${path}.target[0]`, limits.target.x[0], limits.target.x[1]);
    num(ctx, target[1], `${path}.target[1]`, limits.target.y[0], limits.target.y[1]);
  }
  num(ctx, value["distance"], `${path}.distance`, limits.distance[0], limits.distance[1]);
  num(ctx, value["height"], `${path}.height`, limits.height[0], limits.height[1]);
  num(ctx, value["angle"], `${path}.angle`, limits.angle[0], limits.angle[1]);
  num(ctx, value["fov"], `${path}.fov`, limits.fov[0], limits.fov[1]);
};

/** How many points each mark kind takes: [min, max]; circle and label take `at` instead. */
const MARK_POINTS: Record<"arrow" | "line" | "zone", [number, number]> = { arrow: [2, 3], line: [2, 64], zone: [3, 64] };

const validateMoment = (ctx: Ctx, value: unknown, path: string): void => {
  if (!isObject(value)) {
    ctx.problems.push({ path, message: "must be an object" });
    return;
  }
  only(
    ctx,
    value,
    path,
    ["from", "to", "title", "header", "teams", "identities", "corrections", "events", "callouts", "rings", "measurements", "metrics", "camera", "shots", "shotsBy", "ballBy", "pacing", "marks", "hideDrawings", "overlays", "inset", "panel", "look", "players", "renderFps", "grass", "transition", "summary", "directed"],
    "a 3D moment",
  );
  const from = time(ctx, value["from"], `${path}.from`);
  const to = time(ctx, value["to"], `${path}.to`);
  if (from === null || to === null) return;
  if (to - from < 0.5) {
    ctx.problems.push({ path: `${path}.to`, message: "must be at least 0.5s after from" });
    return;
  }
  const range = { from, to };
  text(ctx, value["title"], `${path}.title`, false);
  if (!optional(value["header"])) list(ctx, value["header"], `${path}.header`, 6)?.forEach((entry, index) => text(ctx, entry, `${path}.header[${index}]`, true));
  if (value["inset"] !== undefined && typeof value["inset"] !== "boolean") ctx.problems.push({ path: `${path}.inset`, message: "must be true or false" });
  if (value["panel"] !== undefined && typeof value["panel"] !== "boolean") ctx.problems.push({ path: `${path}.panel`, message: "must be true or false" });
  if (value["summary"] !== undefined && (typeof value["summary"] !== "string" || value["summary"].length > MAX_SUMMARY)) {
    ctx.problems.push({ path: `${path}.summary`, message: `must be a string of at most ${MAX_SUMMARY} characters` });
  }
  if (value["look"] !== undefined) oneOf(ctx, value["look"], `${path}.look`, SCENE_LOOKS);
  if (value["players"] !== undefined) oneOf(ctx, value["players"], `${path}.players`, PLAYER_STYLES);
  const directed = value["directed"];
  if (directed !== undefined) {
    const directedPath = `${path}.directed`;
    if (!isObject(directed)) ctx.problems.push({ path: directedPath, message: "must be an object {from, to, brief}, written by the server" });
    else {
      only(ctx, directed, directedPath, ["from", "to", "brief"], "what an agent run was given");
      num(ctx, directed["from"], `${directedPath}.from`, 0, 1e6);
      num(ctx, directed["to"], `${directedPath}.to`, 0, 1e6);
      if (typeof directed["brief"] !== "string" || directed["brief"] === "") ctx.problems.push({ path: `${directedPath}.brief`, message: "must be a fingerprint" });
    }
  }
  if (value["renderFps"] !== undefined) oneOf(ctx, value["renderFps"], `${path}.renderFps`, RENDER_FPS_VALUES);
  const grass = value["grass"];
  if (grass !== undefined) {
    const gPath = `${path}.grass`;
    if (!isObject(grass)) ctx.problems.push({ path: gPath, message: 'must be an object {base, stripe, axis, width, phase}' });
    else {
      only(ctx, grass, gPath, ["base", "stripe", "axis", "width", "phase"], "a grass");
      for (const key of ["base", "stripe"]) {
        if (grass[key] !== undefined && (typeof grass[key] !== "string" || !COLOR.test(grass[key]))) ctx.problems.push({ path: `${gPath}.${key}`, message: 'must be a colour like "#3d7a34"' });
      }
      if (grass["axis"] !== undefined) oneOf(ctx, grass["axis"], `${gPath}.axis`, ["length", "width", "none"] as const);
      if (grass["width"] !== undefined) num(ctx, grass["width"], `${gPath}.width`, MIN_STRIPE, MAX_STRIPE);
      if (grass["phase"] !== undefined) num(ctx, grass["phase"], `${gPath}.phase`, 0, 2 * MAX_STRIPE);
    }
  }

  const teams = value["teams"];
  if (teams !== undefined) {
    if (!isObject(teams)) ctx.problems.push({ path: `${path}.teams`, message: 'must be an object {"team-a": {...}, "team-b": {...}}' });
    else
      for (const [key, look] of Object.entries(teams)) {
        const lookPath = `${path}.teams.${key}`;
        if (key !== "team-a" && key !== "team-b") {
          ctx.problems.push({ path: lookPath, message: 'is not a team; use "team-a" or "team-b"' });
          continue;
        }
        if (!isObject(look)) {
          ctx.problems.push({ path: lookPath, message: "must be an object {name, colour, shorts, socks, number}" });
          continue;
        }
        only(ctx, look, lookPath, ["name", "colour", "shorts", "socks", "number"], "a team");
        text(ctx, look["name"], `${lookPath}.name`, false);
        for (const key of ["colour", "shorts", "socks", "number"]) {
          if (look[key] !== undefined && (typeof look[key] !== "string" || !COLOR.test(look[key]))) {
            ctx.problems.push({ path: `${lookPath}.${key}`, message: 'must be a colour like "#f5c518"' });
          }
        }
      }
  }

  type IdentityWindow = { itemPath: string; start: number; end: number; untimed: boolean };
  const identityWindows = new Map<number, IdentityWindow[]>();
  list(ctx, value["identities"] ?? [], `${path}.identities`, 400)?.forEach((entry, index) => {
    const itemPath = `${path}.identities[${index}]`;
    if (!isObject(entry)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    only(ctx, entry, itemPath, ["track", "team", "number", "label", "focus", "from", "to"], "an identity");
    trackId(ctx, entry["track"], `${itemPath}.track`);
    const track = entry["track"];
    if (typeof track !== "number") return;
    if (entry["team"] !== undefined) oneOf(ctx, entry["team"], `${itemPath}.team`, TEAM_ROLES);
    if (entry["number"] !== undefined && (typeof entry["number"] !== "string" || !/^[0-9]{1,3}$/.test(entry["number"]))) {
      ctx.problems.push({ path: `${itemPath}.number`, message: 'must be a jersey number as a string, like "25"' });
    }
    text(ctx, entry["label"], `${itemPath}.label`, false);
    if (entry["focus"] !== undefined && typeof entry["focus"] !== "boolean") ctx.problems.push({ path: `${itemPath}.focus`, message: "must be true or false" });
    const hasFrom = entry["from"] !== undefined;
    const hasTo = entry["to"] !== undefined;
    const from = hasFrom ? time(ctx, entry["from"], `${itemPath}.from`, range) : null;
    const to = hasTo ? time(ctx, entry["to"], `${itemPath}.to`, range) : null;
    if ((hasFrom && from === null) || (hasTo && to === null)) return;
    if (from !== null && to !== null && to <= from) {
      ctx.problems.push({ path: `${itemPath}.to`, message: "must be after from" });
      return;
    }
    const windows = identityWindows.get(track) ?? [];
    windows.push({ itemPath, start: from ?? -Infinity, end: to ?? Infinity, untimed: !hasFrom && !hasTo });
    identityWindows.set(track, windows);
  });
  for (const [track, windows] of identityWindows) {
    let untimed = false;
    for (const window of windows) {
      if (!window.untimed) continue;
      if (untimed) ctx.problems.push({ path: `${window.itemPath}.track`, message: `names track ${track} a second time` });
      untimed = true;
    }
    const timed = windows.filter((window) => !window.untimed).sort((a, b) => a.start - b.start || a.end - b.end);
    for (let index = 1; index < timed.length; index += 1) {
      const previous = timed[index - 1]!;
      const current = timed[index]!;
      if (current.start < previous.end - 1e-6) {
        ctx.problems.push({ path: `${current.itemPath}.from`, message: `overlaps another timed identity of track ${track}` });
      }
    }
  }

  const corrections = value["corrections"];
  if (corrections !== undefined) {
    const cPath = `${path}.corrections`;
    if (!isObject(corrections)) ctx.problems.push({ path: cPath, message: "must be an object {merge, hide, ball, ballWith, ballAir}" });
    else {
      only(ctx, corrections, cPath, ["merge", "hide", "ball", "ballWith", "ballAir"], "a corrections");
      list(ctx, corrections["merge"] ?? [], `${cPath}.merge`, 100)?.forEach((pair, index) => {
        if (!Array.isArray(pair) || pair.length !== 2) return void ctx.problems.push({ path: `${cPath}.merge[${index}]`, message: "must be a pair [keep, other] of track ids" });
        trackId(ctx, pair[0], `${cPath}.merge[${index}][0]`);
        trackId(ctx, pair[1], `${cPath}.merge[${index}][1]`);
        if (pair[0] === pair[1]) ctx.problems.push({ path: `${cPath}.merge[${index}]`, message: "must name two different tracks" });
      });
      list(ctx, corrections["hide"] ?? [], `${cPath}.hide`, 200)?.forEach((id, index) => trackId(ctx, id, `${cPath}.hide[${index}]`));
      let lastT = -Infinity;
      list(ctx, corrections["ball"] ?? [], `${cPath}.ball`, 500)?.forEach((key, index) => {
        const keyPath = `${cPath}.ball[${index}]`;
        if (!isObject(key)) return void ctx.problems.push({ path: keyPath, message: "must be an object {t, at}" });
        only(ctx, key, keyPath, ["t", "at", "image", "air", "touch", "by"], "a ball key");
        if (key["air"] !== undefined && key["air"] !== true) ctx.problems.push({ path: `${keyPath}.air`, message: "must be true (the ball was clicked in flight), or left out" });
        if (key["air"] === true && key["image"] === undefined) ctx.problems.push({ path: `${keyPath}.air`, message: "an in-air key needs the picture point it was clicked at (image)" });
        if (key["touch"] !== undefined && key["touch"] !== true) ctx.problems.push({ path: `${keyPath}.touch`, message: "must be true (a player touches the ball in the air here: a header or a volley), or left out" });
        if (key["touch"] === true && key["image"] === undefined) ctx.problems.push({ path: `${keyPath}.touch`, message: "a touch needs the picture point it was clicked at (image)" });
        if (key["by"] !== undefined) {
          trackId(ctx, key["by"], `${keyPath}.by`);
          if (key["touch"] !== true) ctx.problems.push({ path: `${keyPath}.by`, message: "names who touched the ball, so only a touch key (touch: true) has it" });
        }
        const t = time(ctx, key["t"], `${keyPath}.t`, range);
        if (t !== null) {
          if (t <= lastT) ctx.problems.push({ path: `${keyPath}.t`, message: "ball keys must be in increasing time order" });
          lastT = t;
        }
        pitchPoint(ctx, key["at"], `${keyPath}.at`);
        if (key["image"] !== undefined) {
          const image = key["image"];
          if (!Array.isArray(image) || image.length !== 2) ctx.problems.push({ path: `${keyPath}.image`, message: "must be a picture point [x, y] in frame units" });
          else {
            num(ctx, image[0], `${keyPath}.image[0]`, -0.5, 1.5);
            num(ctx, image[1], `${keyPath}.image[1]`, -0.5, 1.5);
          }
        }
      });
      // The ball's stretches: at a player's feet, in the air. Each in time order, at least 0.04 s long, none overlapping.
      const stretches: { from: number; to: number; path: string }[] = [];
      const stretchList = (field: "ballWith" | "ballAir", keys: string[], what: string, extra: (item: Record<string, unknown>, itemPath: string) => void) => {
        let lastFrom = -Infinity;
        list(ctx, corrections[field] ?? [], `${cPath}.${field}`, 200)?.forEach((item, index) => {
          const itemPath = `${cPath}.${field}[${index}]`;
          if (!isObject(item)) return void ctx.problems.push({ path: itemPath, message: `must be an object {${keys.join(", ")}}` });
          only(ctx, item, itemPath, keys, what);
          const from = time(ctx, item["from"], `${itemPath}.from`, range);
          const to = time(ctx, item["to"], `${itemPath}.to`, range);
          if (from === null || to === null) return;
          if (to - from < 0.04 - 1e-9) return void ctx.problems.push({ path: `${itemPath}.to`, message: "must be at least 0.04s after from" });
          if (from < lastFrom) ctx.problems.push({ path: `${itemPath}.from`, message: `${field} stretches must be in time order` });
          lastFrom = from;
          const clash = stretches.find((other) => rangesOverlap(other, { from, to }));
          if (clash !== undefined) ctx.problems.push({ path: itemPath, message: `overlaps ${clash.path}` });
          stretches.push({ from, to, path: itemPath });
          extra(item, itemPath);
        });
      };
      stretchList("ballWith", ["from", "to", "with"], "a ball-with stretch", (item, itemPath) => trackId(ctx, item["with"], `${itemPath}.with`));
      stretchList("ballAir", ["from", "to", "peak"], "a ball-in-the-air stretch", (item, itemPath) => {
        if (item["peak"] !== undefined) num(ctx, item["peak"], `${itemPath}.peak`, 0.1, MAX_PEAK);
      });
    }
  }

  list(ctx, value["events"] ?? [], `${path}.events`, 100)?.forEach((event, index) => {
    const itemPath = `${path}.events[${index}]`;
    if (!isObject(event)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    only(ctx, event, itemPath, ["t", "kind", "by", "to", "label", "tone", "foot"], "an event");
    time(ctx, event["t"], `${itemPath}.t`, range);
    oneOf(ctx, event["kind"], `${itemPath}.kind`, EVENT_KINDS);
    if (event["by"] !== null) trackId(ctx, event["by"], `${itemPath}.by`);
    if (event["to"] !== undefined) trackId(ctx, event["to"], `${itemPath}.to`);
    text(ctx, event["label"], `${itemPath}.label`, false);
    tone(ctx, event["tone"], `${itemPath}.tone`);
    if (event["foot"] !== undefined) {
      oneOf(ctx, event["foot"], `${itemPath}.foot`, ["left", "right"] as const);
      if (event["kind"] !== "pass" && event["kind"] !== "shot") ctx.problems.push({ path: `${itemPath}.foot`, message: "only a pass or a shot has a kicking foot" });
    }
  });

  list(ctx, value["callouts"] ?? [], `${path}.callouts`, 100)?.forEach((callout, index) => {
    const itemPath = `${path}.callouts[${index}]`;
    if (!isObject(callout)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    only(ctx, callout, itemPath, ["from", "to", "track", "text", "action", "tone"], "a callout");
    span(ctx, callout, itemPath, range);
    trackId(ctx, callout["track"], `${itemPath}.track`);
    text(ctx, callout["text"], `${itemPath}.text`, false);
    text(ctx, callout["action"], `${itemPath}.action`, false);
    tone(ctx, callout["tone"], `${itemPath}.tone`);
  });

  list(ctx, value["rings"] ?? [], `${path}.rings`, 100)?.forEach((ring, index) => {
    const itemPath = `${path}.rings[${index}]`;
    if (!isObject(ring)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    only(ctx, ring, itemPath, ["from", "to", "track", "tone"], "a ring");
    span(ctx, ring, itemPath, range);
    trackId(ctx, ring["track"], `${itemPath}.track`);
    tone(ctx, ring["tone"], `${itemPath}.tone`, RING_TONES);
  });

  list(ctx, value["measurements"] ?? [], `${path}.measurements`, 100)?.forEach((measurement, index) => {
    const itemPath = `${path}.measurements[${index}]`;
    if (!isObject(measurement)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    const kind = oneOf(ctx, measurement["kind"], `${itemPath}.kind`, MEASUREMENT_KINDS);
    span(ctx, measurement, itemPath, range);
    text(ctx, measurement["label"], `${itemPath}.label`, false);
    tone(ctx, measurement["tone"], `${itemPath}.tone`);
    if (kind === "distance") {
      only(ctx, measurement, itemPath, ["kind", "from", "to", "a", "b", "label", "tone"], "a distance measurement");
      ref(ctx, measurement["a"], `${itemPath}.a`, range);
      ref(ctx, measurement["b"], `${itemPath}.b`, range);
    } else if (kind !== null) {
      only(ctx, measurement, itemPath, ["kind", "from", "to", "track", "label", "tone"], `a ${kind} measurement`);
      trackId(ctx, measurement["track"], `${itemPath}.track`);
    }
  });

  list(ctx, value["metrics"] ?? [], `${path}.metrics`, 50)?.forEach((metric, index) => {
    const itemPath = `${path}.metrics[${index}]`;
    if (!isObject(metric)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    only(ctx, metric, itemPath, ["from", "to", "value", "unit", "label", "tone"], "a metric");
    span(ctx, metric, itemPath, range);
    if (typeof metric["value"] !== "string" || metric["value"].trim() === "" || metric["value"].length > 12) {
      ctx.problems.push({ path: `${itemPath}.value`, message: 'must be a short number as a string, like "8.5"' });
    }
    if (metric["unit"] !== undefined && (typeof metric["unit"] !== "string" || metric["unit"].length > 8)) {
      ctx.problems.push({ path: `${itemPath}.unit`, message: 'must be a short unit, like "m" or "s"' });
    }
    text(ctx, metric["label"], `${itemPath}.label`, false);
    tone(ctx, metric["tone"], `${itemPath}.tone`);
  });

  let lastCameraT = -Infinity;
  list(ctx, value["camera"] ?? [], `${path}.camera`, 50)?.forEach((key, index) => {
    const itemPath = `${path}.camera[${index}]`;
    if (!isObject(key)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    only(ctx, key, itemPath, ["t", "target", "distance", "height", "angle", "fov", "ease"], "a camera key");
    const t = time(ctx, key["t"], `${itemPath}.t`, range);
    if (t !== null) {
      if (t <= lastCameraT) ctx.problems.push({ path: `${itemPath}.t`, message: "camera keys must be in increasing time order" });
      lastCameraT = t;
    }
    pitchPoint(ctx, key["target"], `${itemPath}.target`);
    num(ctx, key["distance"], `${itemPath}.distance`, 5, 150);
    num(ctx, key["height"], `${itemPath}.height`, 1, 120);
    num(ctx, key["angle"], `${itemPath}.angle`, -720, 720);
    if (key["fov"] !== undefined) num(ctx, key["fov"], `${itemPath}.fov`, 8, 70);
    oneOf(ctx, key["ease"], `${itemPath}.ease`, EASES);
  });

  if (value["shots"] !== undefined && value["camera"] !== undefined && Array.isArray(value["camera"]) && value["camera"].length > 0) {
    ctx.problems.push({ path: `${path}.shots`, message: 'cannot be used together with "camera" keys; use one or the other' });
  }
  if (value["shotsBy"] !== undefined && value["shotsBy"] !== "person") ctx.problems.push({ path: `${path}.shotsBy`, message: 'must be "person" (a person set the shots in the editor) or left out' });
  if (value["ballBy"] !== undefined && value["ballBy"] !== "person") ctx.problems.push({ path: `${path}.ballBy`, message: 'must be "person" (a person corrected the ball in the editor) or left out' });
  let lastShotT = -Infinity;
  list(ctx, value["shots"] ?? [], `${path}.shots`, 30)?.forEach((shot, index) => {
    const itemPath = `${path}.shots[${index}]`;
    if (!isObject(shot)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    only(ctx, shot, itemPath, ["t", "shot", "target", "goal", "transition", "duration", "degrees", "view"], "a shot");
    const t = time(ctx, shot["t"], `${itemPath}.t`, range);
    if (t !== null) {
      if (t <= lastShotT + 0.05) ctx.problems.push({ path: `${itemPath}.t`, message: "shots must be in increasing time order, at least 0.05s apart" });
      lastShotT = t;
    }
    const name = oneOf(ctx, shot["shot"], `${itemPath}.shot`, SHOT_NAMES);
    if (name === "custom") {
      if (shot["view"] === undefined) ctx.problems.push({ path: `${itemPath}.view`, message: "is required for a custom shot (the camera a person set by hand)" });
      else shotView(ctx, shot["view"], `${itemPath}.view`);
    } else if (shot["view"] !== undefined) ctx.problems.push({ path: `${itemPath}.view`, message: "is only for a custom shot" });
    if (shot["target"] !== undefined) {
      if (name === "custom") ctx.problems.push({ path: `${itemPath}.target`, message: "is not used by a custom shot (its view holds where it looks)" });
      else if (name === "broadcast-hold") ctx.problems.push({ path: `${itemPath}.target`, message: "is not used by a broadcast-hold shot (it shows what the broadcast camera showed)" });
      else shotTarget(ctx, shot["target"], `${itemPath}.target`, range);
    }
    if (shot["goal"] !== undefined) {
      if (name !== "behind-goal") ctx.problems.push({ path: `${itemPath}.goal`, message: "is only for a behind-goal shot" });
      else oneOf(ctx, shot["goal"], `${itemPath}.goal`, GOALS);
    }
    if (shot["transition"] !== undefined) oneOf(ctx, shot["transition"], `${itemPath}.transition`, SHOT_TRANSITIONS);
    if (shot["duration"] !== undefined) {
      if (name === "orbit") num(ctx, shot["duration"], `${itemPath}.duration`, 0.5, 20);
      else num(ctx, shot["duration"], `${itemPath}.duration`, 0.2, 5);
    }
    if (shot["degrees"] !== undefined) {
      if (name !== "orbit") ctx.problems.push({ path: `${itemPath}.degrees`, message: "is only for an orbit shot" });
      else if (num(ctx, shot["degrees"], `${itemPath}.degrees`, -720, 720) === 0) ctx.problems.push({ path: `${itemPath}.degrees`, message: "must not be 0" });
    }
  });

  const slows: { from: number; to: number; index: number }[] = [];
  list(ctx, value["pacing"] ?? [], `${path}.pacing`, 40)?.forEach((pace, index) => {
    const itemPath = `${path}.pacing[${index}]`;
    if (!isObject(pace)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    const kind = oneOf(ctx, pace["kind"], `${itemPath}.kind`, PACE_KINDS);
    text(ctx, pace["label"], `${itemPath}.label`, false);
    if (kind === "freeze") {
      only(ctx, pace, itemPath, ["kind", "at", "hold", "label"], "a freeze");
      time(ctx, pace["at"], `${itemPath}.at`, range);
      num(ctx, pace["hold"], `${itemPath}.hold`, 0.1, 20);
    } else if (kind !== null) {
      only(ctx, pace, itemPath, ["kind", "from", "to", "rate", "label"], `a ${kind}`);
      span(ctx, pace, itemPath, range);
      oneOf(ctx, pace["rate"], `${itemPath}.rate`, kind === "slow" ? SCENE_SLOW_RATES : REPLAY_RATES);
      if (kind === "slow" && typeof pace["from"] === "number" && typeof pace["to"] === "number") slows.push({ from: pace["from"], to: pace["to"], index });
    }
  });
  slows.sort((a, b) => a.from - b.from);
  for (let index = 1; index < slows.length; index += 1) {
    if (slows[index]!.from < slows[index - 1]!.to) {
      ctx.problems.push({ path: `${path}.pacing[${slows[index]!.index}].from`, message: `overlaps the slow stretch pacing[${slows[index - 1]!.index}]` });
    }
  }

  list(ctx, value["marks"] ?? [], `${path}.marks`, 100)?.forEach((mark, index) => {
    const itemPath = `${path}.marks[${index}]`;
    if (!isObject(mark)) return void ctx.problems.push({ path: itemPath, message: "must be an object" });
    const kind = oneOf(ctx, mark["kind"], `${itemPath}.kind`, MARK_KINDS);
    span(ctx, mark, itemPath, range);
    text(ctx, mark["text"], `${itemPath}.text`, kind === "label");
    tone(ctx, mark["tone"], `${itemPath}.tone`, MARK_TONES);
    if (mark["colour"] !== undefined && (typeof mark["colour"] !== "string" || !COLOR.test(mark["colour"]))) {
      ctx.problems.push({ path: `${itemPath}.colour`, message: 'must be a colour like "#ffd60a"' });
    }
    if (mark["dashed"] !== undefined && typeof mark["dashed"] !== "boolean") ctx.problems.push({ path: `${itemPath}.dashed`, message: "must be true or false" });
    if (mark["drawing"] !== undefined && (typeof mark["drawing"] !== "string" || mark["drawing"].trim() === "")) {
      ctx.problems.push({ path: `${itemPath}.drawing`, message: "must be the id of a clip-edit drawing" });
    }
    const common = ["kind", "from", "to", "text", "tone", "colour", "dashed", "drawing"];
    if (kind === "circle" || kind === "label") {
      only(ctx, mark, itemPath, [...common, "at", ...(kind === "circle" ? ["radius"] : [])], `a ${kind} mark`);
      ref(ctx, mark["at"], `${itemPath}.at`, range);
      if (kind === "circle") num(ctx, mark["radius"], `${itemPath}.radius`, 0.3, 30);
    } else if (kind !== null) {
      only(ctx, mark, itemPath, [...common, "points"], `a ${kind} mark`);
      const [min, max] = MARK_POINTS[kind];
      const points = list(ctx, mark["points"], `${itemPath}.points`, max);
      if (points !== null && points.length < min) ctx.problems.push({ path: `${itemPath}.points`, message: `must have at least ${min} places` });
      points?.forEach((point, pointIndex) => ref(ctx, point, `${itemPath}.points[${pointIndex}]`, range));
    }
  });

  list(ctx, value["hideDrawings"] ?? [], `${path}.hideDrawings`, 400)?.forEach((id, index) => {
    if (typeof id !== "string" || id.trim() === "") ctx.problems.push({ path: `${path}.hideDrawings[${index}]`, message: "must be the id of a clip-edit drawing" });
  });

  const overlays = value["overlays"];
  if (overlays !== undefined) {
    const overlaysPath = `${path}.overlays`;
    if (!isObject(overlays)) ctx.problems.push({ path: overlaysPath, message: "must be an object {ballTrail, playerTrails, annotations}" });
    else {
      only(ctx, overlays, overlaysPath, ["ballTrail", "playerTrails", "annotations"], "the 3D overlays");
      for (const key of ["ballTrail", "playerTrails", "annotations"] as const) {
        if (overlays[key] !== undefined && typeof overlays[key] !== "boolean") ctx.problems.push({ path: `${overlaysPath}.${key}`, message: "must be true or false" });
      }
    }
  }

  const transition = value["transition"];
  if (transition !== undefined) {
    if (!isObject(transition)) ctx.problems.push({ path: `${path}.transition`, message: "must be an object {fade, fly, out}" });
    else {
      only(ctx, transition, `${path}.transition`, ["fade", "fly", "out"], "a transition");
      if (transition["out"] !== undefined) oneOf(ctx, transition["out"], `${path}.transition.out`, SHOT_TRANSITIONS);
      if (transition["fade"] !== undefined) num(ctx, transition["fade"], `${path}.transition.fade`, 0.1, 2);
      if (transition["fly"] !== undefined) num(ctx, transition["fly"], `${path}.transition.fly`, 0.3, 5);
    }
  }

  // Only once everything above is well formed: a moment's output may not run for ever.
  if (ctx.problems.length === 0) {
    const length = momentBeats(range, value as unknown as MomentScene).duration;
    if (length > MAX_MOMENT_OUTPUT) ctx.problems.push({ path: `${path}.pacing`, message: `makes this moment ${Math.round(length)}s long; at most ${MAX_MOMENT_OUTPUT}s` });
  }
};

/**
 * The agent writes no words into the 3D (ticket scl-7rb.18): the only words
 * a 3D moment shows are the person's own (shape notes shown on screen, their
 * text and tag shapes). The renderer already draws no scene-entry text; this
 * refuses an entry the director agent saves (`PUT .../scene3d/moment`) that
 * still carries any, so its words cannot sit in the document unseen.
 * Identity labels and event labels stay allowed: they are data (who is who,
 * what happened) that the editor and the edited video's notes read, never
 * drawn. Paths are entry-relative (`callouts`, `marks[2].text`).
 */
export const agentTextProblems = (entry: unknown): SceneProblem[] => {
  if (!isObject(entry)) return [];
  const problems: SceneProblem[] = [];
  const words = "the 3D carries no words from the agent: only the person's own notes and text shapes";
  if (entry["title"] !== undefined) problems.push({ path: "title", message: `must be left out; ${words}` });
  if (entry["header"] !== undefined) problems.push({ path: "header", message: `must be left out; ${words}` });
  if (Array.isArray(entry["callouts"]) && entry["callouts"].length > 0) problems.push({ path: "callouts", message: `must be left out (no name chips); ${words}` });
  const each = (key: string, check: (item: Record<string, unknown>, path: string) => void): void => {
    const items = entry[key];
    if (Array.isArray(items)) items.forEach((item, index) => isObject(item) && check(item, `${key}[${index}]`));
  };
  each("marks", (mark, path) => {
    if (mark["kind"] === "label") problems.push({ path: `${path}.kind`, message: `cannot be "label" (a label mark is only words); ${words}` });
    else if (mark["text"] !== undefined) problems.push({ path: `${path}.text`, message: `must be left out: draw the shape without words; ${words}` });
  });
  each("measurements", (measurement, path) => {
    if (measurement["label"] !== undefined) problems.push({ path: `${path}.label`, message: `must be left out: a distance or speed shows its measured number only; ${words}` });
  });
  each("metrics", (metric, path) => {
    if (metric["label"] !== undefined) problems.push({ path: `${path}.label`, message: `must be left out: the card shows the number only; ${words}` });
  });
  each("pacing", (pace, path) => {
    if (pace["label"] !== undefined) problems.push({ path: `${path}.label`, message: `must be left out; ${words}` });
  });
  return problems;
};

/**
 * Checks a 3D scene document. Every problem comes back as a path
 * (`moments[0].callouts[2].track`) and a message; an empty list means the
 * document is valid. `clipId` and `durationSeconds` tie it to its clip.
 */
export const validateScene3d = (value: unknown, expect: { clipId?: string; durationSeconds?: number } = {}): SceneProblem[] => {
  if (!isObject(value)) return [{ path: "", message: "must be a JSON object" }];
  const ctx: Ctx = { problems: [], duration: expect.durationSeconds ?? null };
  if (value["version"] !== SCENE3D_VERSION) ctx.problems.push({ path: "version", message: `must be ${SCENE3D_VERSION}` });
  if (typeof value["clipId"] !== "string") ctx.problems.push({ path: "clipId", message: "must be the clip's id" });
  else if (expect.clipId !== undefined && value["clipId"] !== expect.clipId) {
    ctx.problems.push({ path: "clipId", message: `must be "${expect.clipId}", the clip this 3D scene belongs to` });
  }
  const moments = list(ctx, value["moments"], "moments", 40);
  moments?.forEach((moment, index) => {
    const before = ctx.problems.length;
    const local: Ctx = { problems: [], duration: ctx.duration };
    validateMoment(local, moment, `moments[${index}]`);
    ctx.problems.splice(before, 0, ...local.problems);
  });
  // Two entries for the same stretch would fight over one 3D moment.
  const spans = (moments ?? [])
    .map((moment, index) => (isObject(moment) && typeof moment["from"] === "number" && typeof moment["to"] === "number" ? { from: moment["from"], to: moment["to"], index } : null))
    .filter((entry): entry is { from: number; to: number; index: number } => entry !== null)
    .sort((a, b) => a.from - b.from);
  for (let index = 1; index < spans.length; index += 1) {
    if (spans[index]!.from < spans[index - 1]!.to - 1e-6) {
      ctx.problems.push({ path: `moments[${spans[index]!.index}].from`, message: `overlaps moments[${spans[index - 1]!.index}]; one entry per 3D moment` });
    }
  }
  for (const key of Object.keys(value)) if (!["version", "clipId", "moments"].includes(key)) ctx.problems.push({ path: key, message: "is not a 3D scene field" });
  return ctx.problems;
};
