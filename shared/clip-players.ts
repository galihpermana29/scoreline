/**
 * The solid players of a 3D moment (ticket scl-7rb.3), as pure data: where
 * each person stands, which way they face, how fast their legs turn over,
 * when they kick, and the kit they wear - all from the tracked pitch path,
 * the scene entry and the tracking's measured shirt colours. The 3D view
 * (src/scene3d/players.ts) poses a rigged mannequin from this, so the
 * editor preview and the render pose every player identically: a
 * deterministic function of the tracking and the scene time.
 *
 * The rig's gaits are in-place loops (public/scene3d/player.glb, CC0). A
 * gait loop covers a fixed distance per cycle; the legs turn over at the
 * tracked speed divided by that distance, so the feet keep pace with the
 * ground instead of sliding. The phase is integrated over the tracked path
 * from the first analysis frame, so any instant answers the same pose no
 * matter which instants were asked before.
 */

import type { Vec2 } from "./clip-pitch.js";

// ---------- gaits ----------

/**
 * Metres one cycle (two steps) of each gait loop covers, measured from the
 * rig's planted foot (scripts/player-model/README.md), and where in its
 * loop the left foot leads, so blended gaits keep their feet in step.
 */
export const GAITS = {
  walk: { cycle: 1.25, lead: 0 },
  jog: { cycle: 2.8, lead: 0 },
  sprint: { cycle: 3.3, lead: 0.875 },
} as const;

/** The blend of the rig's loops at a speed (m/s): weights summing to 1, so the rest pose never shows through. */
export type GaitWeights = { idle: number; walk: number; jog: number; sprint: number };

const ramp = (value: number, from: number, to: number): number => Math.min(1, Math.max(0, (value - from) / (to - from)));

export const gaitWeights = (speed: number): GaitWeights => {
  const moving = ramp(speed, 0.4, 1.1);
  const jogging = ramp(speed, 2.2, 3.0);
  const sprinting = ramp(speed, 4.6, 5.8);
  const walk = moving * (1 - jogging);
  const jog = moving * jogging * (1 - sprinting);
  const sprint = moving * jogging * sprinting;
  return { idle: 1 - moving, walk, jog, sprint };
};

/** Gait cycles per second at a speed: the speed over the blended loops' cycle length (0 standing). */
export const cadence = (speed: number): number => {
  const w = gaitWeights(speed);
  const moving = w.walk + w.jog + w.sprint;
  if (moving < 1e-6) return 0;
  const cycle = (w.walk * GAITS.walk.cycle + w.jog * GAITS.jog.cycle + w.sprint * GAITS.sprint.cycle) / moving;
  return speed / cycle;
};

// ---------- motion along the tracked path ----------

/** One person's path, sampled per analysis frame from `first`: null where they were not seen. */
export type Motion = {
  first: number;
  fps: number;
  /** Smoothed pitch position (metres). */
  at: (Vec2 | null)[];
  /** Ground speed (m/s). */
  speed: number[];
  /** Facing as a yaw about the vertical (radians; 0 faces +pitch y, the rig's forward). */
  facing: number[];
  /** Gait cycles since the first frame (not wrapped). */
  phase: number[];
};

export type MotionAt = { at: Vec2; speed: number; facing: number; phase: number };

/** Seconds of the position smoothing (each side), of the velocity's span, and of the facing's look back / ahead. */
const SMOOTH = 0.16;
const VELOCITY = 0.24;
const FACE_BACK = 1.0;
const FACE_AHEAD = 0.25;
/** Below this speed (m/s) a person's direction says nothing about their facing. */
const FACE_SPEED = 0.6;

const wrap = (angle: number): number => Math.atan2(Math.sin(angle), Math.cos(angle));

/**
 * A person's motion from their raw tracked positions per frame (`raw(f)`,
 * null when unseen) over frames [first, last]. `seed` spreads the
 * players' gait phases so a team does not run in lockstep; `ball(f)`
 * (optional) is where a standing player looks.
 */
export const motionOf = (raw: (f: number) => Vec2 | null, first: number, last: number, fps: number, seed: number, ball?: (f: number) => Vec2 | null): Motion => {
  const count = Math.max(0, last - first + 1);
  const k = Math.max(1, Math.round(SMOOTH * fps));
  const at: (Vec2 | null)[] = [];
  for (let index = 0; index < count; index += 1) {
    const f = first + index;
    if (raw(f) === null) {
      at.push(null);
      continue;
    }
    let x = 0;
    let y = 0;
    let w = 0;
    for (let d = -k; d <= k; d += 1) {
      const p = raw(f + d);
      if (p === null) continue;
      const weight = k + 1 - Math.abs(d);
      x += p[0] * weight;
      y += p[1] * weight;
      w += weight;
    }
    at.push([x / w, y / w]);
  }

  const h = Math.max(1, Math.round(VELOCITY * fps));
  const velocity: Vec2[] = at.map((p, index) => {
    if (p === null) return [0, 0];
    // The widest span inside the seen stretch, up to h frames each side.
    let a = index;
    let b = index;
    for (let d = 1; d <= h && a - 1 >= 0 && at[a - 1] !== null; d += 1) a -= 1;
    for (let d = 1; d <= h && b + 1 < count && at[b + 1] !== null; d += 1) b += 1;
    if (b === a) return [0, 0];
    const pa = at[a]!;
    const pb = at[b]!;
    const dt = (b - a) / fps;
    return [(pb[0] - pa[0]) / dt, (pb[1] - pa[1]) / dt];
  });
  const speed = velocity.map(([vx, vy]) => Math.hypot(vx, vy));

  const back = Math.round(FACE_BACK * fps);
  const ahead = Math.round(FACE_AHEAD * fps);
  const facing: number[] = [];
  let held = 0; // Nothing known yet: facing the near touchline (+pitch y), where the broadcast camera stands.
  for (let index = 0; index < count; index += 1) {
    const p = at[index] ?? null;
    if (p === null) {
      facing.push(held);
      continue;
    }
    let sx = 0;
    let sy = 0;
    for (let g = Math.max(0, index - back); g <= Math.min(count - 1, index + ahead); g += 1) {
      if (at[g] === null) continue;
      const s = speed[g]!;
      if (s <= FACE_SPEED) continue;
      // Faster running and nearer instants say more about where they face now.
      const weight = (s - FACE_SPEED) ** 2 / (1 + (2 * Math.abs(g - index)) / fps);
      sx += (velocity[g]![0] / s) * weight;
      sy += (velocity[g]![1] / s) * weight;
    }
    const b = ball?.(first + index) ?? null;
    if (b !== null) {
      const dx = b[0] - p[0];
      const dy = b[1] - p[1];
      const d = Math.hypot(dx, dy);
      // A standing player turns to the ball; a running one barely.
      if (d > 0.5) {
        sx += (dx / d) * 0.25;
        sy += (dy / d) * 0.25;
      }
    }
    if (Math.hypot(sx, sy) > 1e-4) held = Math.atan2(sx, sy);
    facing.push(held);
  }

  const phase: number[] = [];
  let cycles = seed;
  for (let index = 0; index < count; index += 1) {
    if (index > 0) cycles += ((cadence(speed[index - 1]!) + cadence(speed[index]!)) / 2) / fps;
    phase.push(cycles);
  }
  return { first, fps, at, speed, facing, phase };
};

/** The motion at source time t, between analysis frames; null when the person is not seen then. */
export const motionAt = (motion: Motion, t: number): MotionAt | null => {
  const ft = t * motion.fps - motion.first;
  const i0 = Math.floor(ft);
  const a = motion.at[i0] ?? null;
  const b = motion.at[i0 + 1] ?? null;
  if (a === null && b === null) return null;
  if (a === null || b === null) {
    const index = a === null ? i0 + 1 : i0;
    return { at: (a ?? b)!, speed: motion.speed[index]!, facing: motion.facing[index]!, phase: motion.phase[index]! };
  }
  const p = ft - i0;
  const fa = motion.facing[i0]!;
  return {
    at: [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p],
    speed: motion.speed[i0]! + (motion.speed[i0 + 1]! - motion.speed[i0]!) * p,
    facing: wrap(fa + wrap(motion.facing[i0 + 1]! - fa) * p),
    phase: motion.phase[i0]! + (motion.phase[i0 + 1]! - motion.phase[i0]!) * p,
  };
};

// ---------- kicks ----------

/**
 * A kick (a pass or a shot with `by`), planned once per moment: when the
 * ball leaves the foot, which leg strikes it, which way the kicker turns to
 * strike it, and how far their body slides so the striking foot meets the
 * ball. The rig has no kick loop, so the view keys the kicking leg itself
 * (`kickLegAt`) on top of the gait.
 */
export type Leg = "left" | "right";

export type KickPlan = {
  /** Source time the ball leaves the foot. */
  contact: number;
  leg: Leg;
  /** The yaw the kicker turns to (the ball's direction of travel), or null to keep their own facing. */
  facing: number | null;
  /** How far (pitch metres) the body slides at the contact so the striking foot meets the ball, or null when the tracking puts them too far off to trust. */
  offset: Vec2 | null;
};

/** Seconds of the kicking leg's swing before the contact and after it. */
export const KICK_BEFORE = 0.5;
export const KICK_AFTER = 0.55;
/** Seconds the kicker spends turning to the ball's direction (and sliding to it) before the swing, and turning back after it. */
const TURN_LEAD = 0.35;
const TURN_TRAIL = 0.4;
/** Seconds from the event's time the ball's own track may move the contact. */
const CONTACT_SEARCH = 0.3;
/** Where the striking foot meets the ball (centre), in the body's frame: metres to the side of the body's middle and ahead of it (measured on the rig at the contact pose, scripts/player-model/README.md). */
export const KICK_REACH = { side: 0.09, ahead: 0.4 };
/** Farthest (metres) a kicker's body slides to put the foot on the ball: further, the tracker has them elsewhere and the kick is drawn where they stand. */
const KICK_SLIDE_MAX = 1.5;

/**
 * When the ball leaves the foot: the instant near the event's time where
 * the ball's speed jumps the most (the ball as drawn: its track and the
 * entry's ball keys), so the strike meets the ball instead of a fixed
 * offset missing it; the event's time when the ball shows no clear jump.
 */
export const kickContact = (ball: (t: number) => Vec2 | null, t: number): number => {
  const span = 0.08;
  const speed = (a: number, b: number): number | null => {
    const pa = ball(a);
    const pb = ball(b);
    return pa === null || pb === null ? null : Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) / (b - a);
  };
  const jumps: { at: number; jump: number }[] = [];
  for (let step = -CONTACT_SEARCH; step <= CONTACT_SEARCH + 1e-9; step += 0.01) {
    const at = t + step;
    const before = speed(at - span, at);
    const after = speed(at, at + span);
    // A kicked ball leaves at 5 m/s or more, at least 3 m/s faster than it came.
    if (before === null || after === null || after < 5 || after - before < 3) continue;
    jumps.push({ at, jump: after - before });
  }
  if (jumps.length === 0) return t;
  const top = Math.max(...jumps.map((jump) => jump.jump));
  // The clearest jump; of jumps as clear (within 0.5 m/s), the one nearest the event's time.
  const best = jumps.filter((jump) => jump.jump >= top - 0.5).sort((a, b) => Math.abs(a.at - t) - Math.abs(b.at - t))[0]!;
  return Math.round(best.at * 1000) / 1000;
};

/**
 * The kick of `event` by a person moving along `motion`: its contact from
 * the ball's track, the leg on the ball's side (the scene's `foot` when it
 * names one), the turn to the ball's direction of travel and the slide
 * that puts the striking foot on the ball.
 */
export const planKick = (t: number, motion: Motion, ball: (t: number) => Vec2 | null, foot?: Leg): KickPlan => {
  const contact = kickContact(ball, t);
  const at = ball(contact);
  const later = ball(contact + 0.2);
  const self = motionAt(motion, contact);
  let facing: number | null = null;
  let ahead: Vec2 | null = null;
  if (at !== null && later !== null && Math.hypot(later[0] - at[0], later[1] - at[1]) > 0.3) {
    facing = Math.atan2(later[0] - at[0], later[1] - at[1]);
    ahead = [Math.sin(facing), Math.cos(facing)];
  } else if (self !== null) ahead = [Math.sin(self.facing), Math.cos(self.facing)];
  // The body's left, facing `ahead` (yaw 0 faces +pitch y; the rig's left is +x there).
  const left: Vec2 | null = ahead === null ? null : [ahead[1], -ahead[0]];
  let leg: Leg = foot ?? "right";
  if (foot === undefined && left !== null) {
    // Where the ball lay beside them as they came onto it.
    let side = 0;
    let seen = 0;
    for (const back of [0.3, 0.2, 0.1, 0]) {
      const b = ball(contact - back);
      const p = motionAt(motion, contact - back);
      if (b === null || p === null) continue;
      side += (b[0] - p.at[0]) * left[0] + (b[1] - p.at[1]) * left[1];
      seen += 1;
    }
    if (seen > 0 && side / seen > 0.03) leg = "left";
  }
  let offset: Vec2 | null = null;
  if (at !== null && self !== null && ahead !== null && left !== null) {
    const lateral = leg === "left" ? KICK_REACH.side : -KICK_REACH.side;
    const want: Vec2 = [at[0] - ahead[0] * KICK_REACH.ahead - left[0] * lateral, at[1] - ahead[1] * KICK_REACH.ahead - left[1] * lateral];
    const slide: Vec2 = [want[0] - self.at[0], want[1] - self.at[1]];
    if (Math.hypot(slide[0], slide[1]) <= KICK_SLIDE_MAX) offset = slide;
  }
  return { contact, leg, facing, offset };
};

/** Where a kick is at t: seconds from its contact (-KICK_BEFORE..KICK_AFTER) and the striking leg, or null when no kick swings then. */
export const kickAt = (plans: readonly KickPlan[], t: number): { s: number; leg: Leg } | null => {
  for (const plan of plans) {
    const s = t - plan.contact;
    if (s >= -KICK_BEFORE && s <= KICK_AFTER) return { s, leg: plan.leg };
  }
  return null;
};

const smooth = (p: number): number => {
  const c = Math.min(1, Math.max(0, p));
  return c * c * (3 - 2 * c);
};

/** How much of a kick's turn and slide holds at t (0..1): in before the swing starts, out after it ends. */
const turnWeight = (plan: KickPlan, t: number): number => {
  const s = t - plan.contact;
  if (s < -KICK_BEFORE - TURN_LEAD || s > KICK_AFTER + TURN_TRAIL) return 0;
  if (s < -KICK_BEFORE) return smooth((s + KICK_BEFORE + TURN_LEAD) / TURN_LEAD);
  if (s <= 0) return 1;
  // After the strike the kicker turns back over the follow-through and the trail.
  return 1 - smooth(s / (KICK_AFTER + TURN_TRAIL));
};

/** A kicker's spot and facing at t with their kick's turn and slide laid over their tracked ones (unchanged outside a kick). */
export const kickBody = (plans: readonly KickPlan[], t: number, at: Vec2, facing: number): { at: Vec2; facing: number } => {
  for (const plan of plans) {
    const w = turnWeight(plan, t);
    if (w <= 0) continue;
    const turned = plan.facing === null ? facing : wrap(facing + wrap(plan.facing - facing) * w);
    const moved: Vec2 = plan.offset === null ? at : [at[0] + plan.offset[0] * w, at[1] + plan.offset[1] * w];
    return { at: moved, facing: turned };
  }
  return { at, facing };
};

/**
 * The striking leg at `s` seconds from the contact, in the body's own
 * frame (radians): the thigh's swing forward of hanging straight down
 * (negative: behind the hips), the knee's bend, the toes pointed down, and
 * how much of the gait pose the kick replaces (0..1). Wind-up: thigh
 * behind the hips, knee bent, the foot well below the hip; strike: the leg
 * near straight, the foot at the ball; follow-through: forward and up, the
 * foot below the hip; then back into the gait.
 */
const KICK_KEYS: Record<"thigh" | "knee" | "toes" | "weight", [number, number][]> = {
  thigh: [[-KICK_BEFORE, -20], [-0.13, -26], [0, 40], [0.15, 64], [KICK_AFTER, 36]],
  knee: [[-KICK_BEFORE, 55], [-0.13, 70], [0, 30], [0.15, 22], [KICK_AFTER, 24]],
  toes: [[-KICK_BEFORE, 20], [-0.13, 30], [0, 20], [0.15, 15], [KICK_AFTER, 10]],
  weight: [[-KICK_BEFORE, 0], [-0.26, 1], [0.18, 1], [KICK_AFTER, 0]],
};

/**
 * A value along keyframes [s, value]: a monotone cubic through them
 * (Fritsch-Carlson), so the leg keeps its speed through the strike instead
 * of stopping at every key, never overshoots a key, and starts and ends at
 * rest.
 */
const keyed = (keys: readonly [number, number][], s: number): number => {
  const n = keys.length;
  if (s <= keys[0]![0]) return keys[0]![1];
  if (s >= keys[n - 1]![0]) return keys[n - 1]![1];
  const slope = (i: number): number => (keys[i + 1]![1] - keys[i]![1]) / (keys[i + 1]![0] - keys[i]![0]);
  const tangent = (i: number): number => {
    if (i === 0 || i === n - 1) return 0;
    const a = slope(i - 1);
    const b = slope(i);
    if (a * b <= 0) return 0;
    const ha = keys[i]![0] - keys[i - 1]![0];
    const hb = keys[i + 1]![0] - keys[i]![0];
    // The weighted harmonic mean keeps the curve monotone between keys.
    return (3 * (ha + hb)) / ((2 * hb + ha) / a + (hb + 2 * ha) / b);
  };
  let i = 0;
  while (s > keys[i + 1]![0]) i += 1;
  const [s0, v0] = keys[i]!;
  const [s1, v1] = keys[i + 1]!;
  const h = s1 - s0;
  const p = (s - s0) / h;
  const p2 = p * p;
  const p3 = p2 * p;
  return (2 * p3 - 3 * p2 + 1) * v0 + (p3 - 2 * p2 + p) * h * tangent(i) + (-2 * p3 + 3 * p2) * v1 + (p3 - p2) * h * tangent(i + 1);
};

export const kickLegAt = (s: number): { thigh: number; knee: number; toes: number; weight: number } => {
  const deg = Math.PI / 180;
  return { thigh: keyed(KICK_KEYS.thigh, s) * deg, knee: keyed(KICK_KEYS.knee, s) * deg, toes: keyed(KICK_KEYS.toes, s) * deg, weight: keyed(KICK_KEYS.weight, s) };
};

// ---------- kits ----------

export type Kit = { shirt: string; shorts: string; socks: string; number: string };

const parse = (hex: string): [number, number, number] => {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
};
const format = (rgb: [number, number, number]): string => `#${rgb.map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, "0")).join("")}`;

/** A colour a share of the way to black. */
export const darker = (hex: string, share: number): string => format(parse(hex).map((c) => c * (1 - share)) as [number, number, number]);

/** Black or white, whichever reads on a colour. */
export const inkOnColour = (hex: string): string => {
  const [r, g, b] = parse(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 150 ? "#111111" : "#ffffff";
};

/** A team's kit: what the entry names, the rest from the shirt colour. */
export const teamKit = (shirt: string, look: { shorts?: string; socks?: string; number?: string } | undefined): Kit => ({
  shirt,
  shorts: look?.shorts ?? darker(shirt, 0.3),
  socks: look?.socks ?? shirt,
  number: look?.number ?? inkOnColour(shirt),
});

/** A referee's or goalkeeper's kit from their measured shirt: dark shorts and socks for a referee, the shirt's own shade for a keeper. */
export const officialKit = (shirt: string, referee: boolean): Kit =>
  referee ? { shirt, shorts: "#1b1d20", socks: "#1b1d20", number: inkOnColour(shirt) } : teamKit(shirt, undefined);
