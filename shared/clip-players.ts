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

/** Seconds of a kick before the contact and after it. */
export const KICK_BEFORE = 0.38;
export const KICK_AFTER = 0.3;

/** How far through a kick (0..1, contact at KICK_BEFORE / (KICK_BEFORE + KICK_AFTER)) a person is at t, or null when not kicking. */
export const kickAt = (contacts: readonly number[], t: number): number | null => {
  for (const contact of contacts) {
    const u = (t - (contact - KICK_BEFORE)) / (KICK_BEFORE + KICK_AFTER);
    if (u >= 0 && u <= 1) return u;
  }
  return null;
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
