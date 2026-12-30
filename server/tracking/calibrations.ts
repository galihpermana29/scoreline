/**
 * Which pitch calibrations a stretch of the clip is tracked with, and how
 * they are recognised later (ticket scl-hyt.4). The tracker
 * (server/tracking/pipeline.ts) and the planner (server/clip-plan.ts) share
 * these rules, so the plan never asks for a Track that would measure the
 * same thing again.
 */

import { createHash } from "node:crypto";
import type { PitchCalibration } from "../../shared/clip-pitch.js";

/** How far (seconds) a range tracking decodes beyond its stretch to reach a calibration to carry the camera from. */
export const CARRY_SECONDS = 15;

/** A calibration's content as the tracker reads it: its four points (its moment is compared apart; the preset and the camera only describe them). */
export const calibrationFingerprint = (calibration: Pick<PitchCalibration, "points">): string =>
  createHash("sha256")
    .update(JSON.stringify(calibration.points.map((point) => [point.image, point.pitch])))
    .digest("hex")
    .slice(0, 32);

/**
 * The calibrations a stretch can take its camera from: every one inside it,
 * the nearest one on each side within `limit` seconds, and any without a
 * moment (the tracker finds its frame itself).
 */
export const reachingCalibrations = <T extends { at?: number | null }>(calibrations: readonly T[], from: number, to: number, limit = CARRY_SECONDS): T[] => {
  const before = calibrations.reduce<number | null>((best, { at }) => (typeof at === "number" && at <= from && at >= from - limit && (best === null || at > best) ? at : best), null);
  const after = calibrations.reduce<number | null>((best, { at }) => (typeof at === "number" && at >= to && at <= to + limit && (best === null || at < best) ? at : best), null);
  return calibrations.filter(({ at }) => typeof at !== "number" || (at > from && at < to) || at === before || at === after);
};
