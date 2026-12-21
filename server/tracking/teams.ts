/**
 * Who is on which team (docs/clip-tracking-format.md "Teams"): the torso
 * colour of every detection - the pixels between the shoulders and hips,
 * grass left out - its median per track, then two clusters (k-means in
 * CIELAB, weighted by how long each track lasts). The bigger cluster is
 * team A. A track whose kit sits far from both teams is a referee or a
 * goalkeeper: a goalkeeper when it stays inside a penalty box, otherwise a
 * referee. Every track gets one label, by vote over its frames.
 */

import type { Vec2 } from "../../shared/clip-pitch.js";
import type { TrackRole } from "../../shared/clip-tracking.js";
import type { Detection } from "./detect.js";

export type Rgb = [number, number, number];
export type Lab = [number, number, number];

const isGrass = (r: number, g: number, b: number): boolean => g > r + 12 && g > b + 12;

/** The median torso colour of one detection, or null when too little of the shirt is visible. */
export const torsoColour = (rgb: Buffer, width: number, height: number, detection: Detection): Rgb | null => {
  const k = detection.keypoints;
  const confident = [5, 6, 11, 12].every((index) => k[index]![2] >= 0.3);
  let x0: number;
  let x1: number;
  let y0: number;
  let y1: number;
  if (confident) {
    const xs = [k[5]![0], k[6]![0], k[11]![0], k[12]![0]];
    const ys = [k[5]![1], k[6]![1], k[11]![1], k[12]![1]];
    const cx = xs.reduce((a, b) => a + b, 0) / 4;
    const top = (ys[0]! + ys[1]!) / 2;
    const bottom = (ys[2]! + ys[3]!) / 2;
    const half = Math.max(1, (Math.max(...xs) - Math.min(...xs)) * 0.35);
    x0 = cx - half;
    x1 = cx + half;
    y0 = top + (bottom - top) * 0.15;
    y1 = top + (bottom - top) * 0.85;
  } else {
    const [bx0, by0, bx1, by1] = detection.box;
    x0 = bx0 + (bx1 - bx0) * 0.3;
    x1 = bx0 + (bx1 - bx0) * 0.7;
    y0 = by0 + (by1 - by0) * 0.2;
    y1 = by0 + (by1 - by0) * 0.45;
  }
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(height - 1, Math.ceil(y1)); y += 1) {
    for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(width - 1, Math.ceil(x1)); x += 1) {
      const i = (y * width + x) * 3;
      const r = rgb[i]!;
      const g = rgb[i + 1]!;
      const b = rgb[i + 2]!;
      if (isGrass(r, g, b)) continue;
      rs.push(r);
      gs.push(g);
      bs.push(b);
    }
  }
  if (rs.length < 4) return null;
  return [median(rs), median(gs), median(bs)];
};

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};

export const toLab = ([r, g, b]: Rgb): Lab => {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const R = lin(r);
  const G = lin(g);
  const B = lin(b);
  const x = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  const y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
};

export const labDistance = (a: Lab, b: Lab): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const distance = labDistance;

export const hex = ([r, g, b]: Rgb): string => `#${[r, g, b].map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, "0")).join("")}`;

export type TeamInput = {
  /** Per-frame torso colours of the track (null where unreadable). */
  colours: (Rgb | null)[];
  /** The track's pitch positions (metres) where known. */
  positions: Vec2[];
};

export type TeamResult = {
  roles: { role: TrackRole; confidence: number; colour: string }[];
  teams: { "team-a": string | null; "team-b": string | null };
};

/** Two-cluster weighted k-means in CIELAB. */
const twoMeans = (points: Lab[], weights: number[]): [Lab, Lab] => {
  // Start from the heaviest point and the point farthest from it.
  let first = 0;
  weights.forEach((weight, index) => {
    if (weight > weights[first]!) first = index;
  });
  let second = 0;
  points.forEach((point, index) => {
    if (distance(point, points[first]!) * weights[index]! > distance(points[second]!, points[first]!) * weights[second]!) second = index;
  });
  let centres: [Lab, Lab] = [points[first]!, points[second]!];
  for (let round = 0; round < 20; round += 1) {
    const sums = [[0, 0, 0, 0], [0, 0, 0, 0]];
    points.forEach((point, index) => {
      const c = distance(point, centres[0]) <= distance(point, centres[1]) ? 0 : 1;
      const w = weights[index]!;
      sums[c]![0]! += point[0] * w;
      sums[c]![1]! += point[1] * w;
      sums[c]![2]! += point[2] * w;
      sums[c]![3]! += w;
    });
    centres = centres.map((centre, c) => {
      const s = sums[c]!;
      return s[3]! > 0 ? ([s[0]! / s[3]!, s[1]! / s[3]!, s[2]! / s[3]!] as Lab) : centre;
    }) as [Lab, Lab];
  }
  return centres;
};

/** A track that keeps inside either penalty box most of the time. */
const inBox = (positions: Vec2[]): boolean => {
  if (positions.length === 0) return false;
  const inside = positions.filter(([x, y]) => (x < 18 || x > 87) && y > 12 && y < 56).length;
  return inside / positions.length > 0.7;
};

export const assignTeams = (tracks: TeamInput[]): TeamResult => {
  const medians = tracks.map((track) => {
    const known = track.colours.filter((colour): colour is Rgb => colour !== null);
    if (known.length < 3) return null;
    return [median(known.map((c) => c[0])), median(known.map((c) => c[1])), median(known.map((c) => c[2]))] as Rgb;
  });
  const usable = medians.map((colour, index) => ({ colour, index })).filter((entry): entry is { colour: Rgb; index: number } => entry.colour !== null);
  if (usable.length < 2) {
    return {
      roles: medians.map((colour) => ({ role: "unknown", confidence: 0, colour: colour === null ? "#808080" : hex(colour) })),
      teams: { "team-a": null, "team-b": null },
    };
  }
  const labs = usable.map((entry) => toLab(entry.colour));
  const weights = usable.map((entry) => Math.sqrt(tracks[entry.index]!.colours.length));
  let centres = twoMeans(labs, weights);
  // Outliers (a referee's or keeper's kit) would pull a team centre; cluster again without them.
  const limitFor = (current: [Lab, Lab]): number => {
    const nearest = labs.map((lab) => nearestTo(lab, current));
    const typical = [...nearest].sort((a, b) => a - b)[Math.floor(nearest.length / 2)]!;
    return Math.max(18, typical * 2.5);
  };
  let limit = limitFor(centres);
  const core = labs.map((lab) => nearestTo(lab, centres) <= limit);
  if (core.filter(Boolean).length >= 2) {
    centres = twoMeans(labs.filter((_, index) => core[index]), weights.filter((_, index) => core[index]));
  }
  // With few tracks (one 3D moment) a keeper and a referee in bright kits can claim a cluster of
  // their own and lump both teams into the other: a cluster under a fifth of the weight is outliers.
  for (let pass = 0; pass < 2; pass += 1) {
    const weightOf = [0, 0];
    labs.forEach((lab, index) => {
      if (core[index]) weightOf[distance(lab, centres[0]) <= distance(lab, centres[1]) ? 0 : 1]! += weights[index]!;
    });
    const small = weightOf[0]! <= weightOf[1]! ? 0 : 1;
    if (weightOf[small]! >= 0.2 * (weightOf[0]! + weightOf[1]!)) break;
    labs.forEach((lab, index) => {
      if (core[index] && (distance(lab, centres[0]) <= distance(lab, centres[1]) ? 0 : 1) === small) core[index] = false;
    });
    if (core.filter(Boolean).length < 2) break;
    centres = twoMeans(labs.filter((_, index) => core[index]), weights.filter((_, index) => core[index]));
  }
  limit = limitFor(centres);
  const membership = labs.map((lab) => (distance(lab, centres[0]) <= distance(lab, centres[1]) ? 0 : 1));
  const size = [0, 0];
  membership.forEach((c, index) => {
    if (nearestTo(labs[index]!, centres) <= limit) size[c]! += 1;
  });
  const teamOf = size[0]! >= size[1]! ? ["team-a", "team-b"] : ["team-b", "team-a"];
  const roles: TeamResult["roles"] = medians.map((colour) => ({ role: "unknown", confidence: 0, colour: colour === null ? "#808080" : hex(colour) }));
  usable.forEach((entry, u) => {
    const track = tracks[entry.index]!;
    const lab = labs[u]!;
    if (nearestTo(lab, centres) > limit) {
      const outlying = track.colours.filter((c) => c !== null && nearestTo(toLab(c), centres) > limit).length;
      const known = track.colours.filter((c) => c !== null).length;
      roles[entry.index] = { role: inBox(track.positions) ? "keeper" : "referee", confidence: round2(outlying / Math.max(1, known)), colour: hex(entry.colour) };
      return;
    }
    const c = membership[u]!;
    let votes = 0;
    let known = 0;
    for (const colour of track.colours) {
      if (colour === null) continue;
      known += 1;
      const l = toLab(colour);
      if ((distance(l, centres[0]) <= distance(l, centres[1]) ? 0 : 1) === c) votes += 1;
    }
    roles[entry.index] = { role: teamOf[c] as TrackRole, confidence: round2(votes / Math.max(1, known)), colour: hex(entry.colour) };
  });
  const teamColour = (key: string): string | null => {
    const c = teamOf.indexOf(key);
    return hex(labToRgb(centres[c]!));
  };
  return { roles, teams: { "team-a": teamColour("team-a"), "team-b": teamColour("team-b") } };
};

const nearestTo = (lab: Lab, centres: [Lab, Lab]): number => Math.min(distance(lab, centres[0]), distance(lab, centres[1]));

const round2 = (value: number): number => Math.round(value * 100) / 100;

const labToRgb = ([l, a, b]: Lab): Rgb => {
  const fy = (l + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (t: number) => (t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787);
  const x = inv(fx) * 0.95047;
  const y = inv(fy);
  const z = inv(fz) * 1.08883;
  const R = x * 3.2406 + y * -1.5372 + z * -0.4986;
  const G = x * -0.9689 + y * 1.8758 + z * 0.0415;
  const B = x * 0.0557 + y * -0.204 + z * 1.057;
  const gamma = (c: number) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
  return [gamma(R), gamma(G), gamma(B)];
};
