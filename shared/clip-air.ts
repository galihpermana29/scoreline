/**
 * An arrow in the air (ticket scl-hyt.8): a lofted ball drawn as a real path
 * over the pitch. Its tail and tip stay on the grass, the ground under it is
 * the straight line between them, and its height is a parabola along that
 * line. A line that rises and a line that bends away across the grass look
 * the same from the broadcast camera, so the person says which one they mean
 * (the clip edit item's `air`).
 *
 * The footage overlay (shared/clip-scene.ts) and the 3D
 * (shared/clip-drawings3d.ts, shared/clip-scene3d-state.ts) both build the
 * path here, so it does not move where one fades into the other.
 *
 * Pure functions only: imported by the app and the server.
 */

import { AIR_PEAK_RANGE, clamp, type EditItem, type Point } from "./clip-edit.js";
import { pictureRay, pitchToWorld, poseFromHomography, projectPoint, worldToPitch, type CameraPose } from "./clip-camera3d.js";
import { project, type Mat3, type PitchMapping, type Vec2 } from "./clip-pitch.js";

/** Where the drawn bend gives no usable height, the peak is this share of the arrow's length, within these metres. */
const FALLBACK_SHARE = 0.12;
const FALLBACK_RANGE = [1.5, 6] as const;
/** The bend must stand over this part of the ground line: near an end, a small slip of the hand would mean a huge peak. */
const BEND_SHARE = [0.05, 0.95] as const;
/** Sine of the smallest angle between the camera's view and the arrow (seen from above) at which the bend still says how high it is. */
const ALONG_ARROW = 0.1;
const STEPS = 40;

/** Metres above the grass at a share (0..1) of the way from the tail to the tip. */
export const airHeightAt = (peak: number, share: number): number => 4 * peak * share * (1 - share);

/** Fitted cameras by picture and mapping: the overlay asks for the same few again on every frame it draws. */
const poses = new Map<string, CameraPose | null>();
const MOST_POSES = 200;

const poseOf = (toImage: Mat3, aspect: number): CameraPose | null => {
  const key = `${aspect}|${toImage.join(",")}`;
  const known = poses.get(key);
  if (known !== undefined) return known;
  if (poses.size >= MOST_POSES) poses.clear();
  const pose = poseFromHomography(toImage, aspect);
  poses.set(key, pose);
  return pose;
};

/** The peak at which the path passes through the drawn bend, or null when the bend does not say. */
const drawnPeak = (tail: Vec2, tip: Vec2, bend: Point, mapping: PitchMapping, aspect: number): number | null => {
  const pose = poseOf(mapping.toImage, aspect);
  const length = Math.hypot(tip[0] - tail[0], tip[1] - tail[1]);
  if (pose === null || length < 1e-6) return null;
  // Where the camera ray through the bend meets the upright plane through the tail and the tip.
  const { origin, direction } = pictureRay(pose, aspect, bend);
  const from = worldToPitch(origin);
  const across: Vec2 = [-(tip[1] - tail[1]) / length, (tip[0] - tail[0]) / length];
  const speed = direction[0] * across[0] + direction[2] * across[1];
  if (Math.abs(speed) < ALONG_ARROW * Math.hypot(direction[0], direction[2])) return null;
  const reach = ((tail[0] - from[0]) * across[0] + (tail[1] - from[1]) * across[1]) / speed;
  const height = origin[1] + direction[1] * reach;
  const at: Vec2 = [from[0] + direction[0] * reach, from[1] + direction[2] * reach];
  const share = ((at[0] - tail[0]) * (tip[0] - tail[0]) + (at[1] - tail[1]) * (tip[1] - tail[1])) / length ** 2;
  if (reach <= 0 || height <= 0 || share < BEND_SHARE[0] || share > BEND_SHARE[1]) return null;
  return clamp(height / (4 * share * (1 - share)), ...AIR_PEAK_RANGE);
};

/**
 * How high an arrow in the air rises, in metres: the person's own number,
 * else the height its bend was drawn at on its first keyframe. One height for
 * the whole arrow. Null when it is not in the air, or nothing maps its
 * picture onto the pitch.
 */
export const airPeakOf = (item: Pick<EditItem, "kind" | "air" | "keyframes" | "from" | "to">, mappingAt: (t: number) => PitchMapping | null, aspect: number): number | null => {
  if (item.kind !== "arrow" || item.air === undefined) return null;
  if (item.air.peak !== undefined) return item.air.peak;
  const key = item.keyframes.reduce((first, other) => (other.t < first.t ? other : first));
  const mapping = mappingAt(clamp(key.t, item.from, item.to));
  const tail = mapping === null ? null : project(mapping.toPitch, key.points[0]!);
  const tip = mapping === null ? null : project(mapping.toPitch, key.points[key.points.length - 1]!);
  if (mapping === null || tail === null || tip === null) return null;
  const drawn = key.points.length >= 3 ? drawnPeak(tail, tip, key.points[1]!, mapping, aspect) : null;
  return drawn ?? clamp(FALLBACK_SHARE * Math.hypot(tip[0] - tail[0], tip[1] - tail[1]), ...FALLBACK_RANGE);
};

/** The path from tail to tip (pitch metres): each point's place on the grass and its height above it. */
export const airPath = (tail: Vec2, tip: Vec2, peak: number): { at: Vec2; height: number }[] =>
  Array.from({ length: STEPS + 1 }, (_, step) => {
    const share = step / STEPS;
    return { at: [tail[0] + (tip[0] - tail[0]) * share, tail[1] + (tip[1] - tail[1]) * share], height: airHeightAt(peak, share) };
  });

/** The path in the picture (frame units) through the frame's own camera, or null when it cannot be drawn there. */
export const airPathInPicture = (tail: Point, tip: Point, peak: number, mapping: PitchMapping, aspect: number): Point[] | null => {
  const from = project(mapping.toPitch, tail);
  const to = project(mapping.toPitch, tip);
  const pose = poseOf(mapping.toImage, aspect);
  if (from === null || to === null || pose === null) return null;
  const out: Point[] = [];
  for (const { at, height } of airPath(from, to, peak)) {
    // The camera is fitted to the mapping, so only the rise is taken from it: the ground stays exactly where the mapping puts it.
    const ground = project(mapping.toImage, at);
    const low = projectPoint(pose, aspect, pitchToWorld(at));
    const high = projectPoint(pose, aspect, pitchToWorld(at, height));
    if (ground === null || low === null || high === null) return null;
    out.push([ground[0] + high[0] - low[0], ground[1] + high[1] - low[1]]);
  }
  return out;
};
