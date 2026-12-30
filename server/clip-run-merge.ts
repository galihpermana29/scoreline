/**
 * How the agent's story from a run joins the live clip (ticket scl-hyt.5).
 * The agent worked on a snapshot, and the person may have edited the same
 * moment since. The merge goes by fixed groups, the ones a person can edit:
 * a group that differs between the snapshot and the live entry was changed
 * by the person and stays theirs as a whole; every other group, and
 * everything else in the entry, is the agent's.
 */

import { isDeepStrictEqual } from "node:util";
import { sceneFor, type Corrections, type MomentScene, type Scene3d } from "../shared/clip-scene3d.js";
import type { TimeRange } from "../shared/clip-tracking.js";

const GROUPS: readonly { fields: readonly (keyof MomentScene)[]; corrections?: readonly (keyof Corrections)[] }[] = [
  { fields: ["shots", "camera", "shotsBy"] },
  { fields: ["ballBy"], corrections: ["ball", "ballWith", "ballAir"] },
  { fields: ["identities"] },
  { fields: ["look"] },
  { fields: ["players"] },
  { fields: ["grass"] },
  { fields: ["overlays"] },
];

/** `base`: the entry at Start; `live`: as it is now; `agent`: what the agent saved. The first two are undefined for a moment without one. */
export const mergeEntry = (base: MomentScene | undefined, live: MomentScene | undefined, agent: MomentScene): MomentScene => {
  const merged: MomentScene = { ...agent };
  let kept = false;
  for (const { fields, corrections = [] } of GROUPS) {
    const changed =
      fields.some((field) => !isDeepStrictEqual(base?.[field], live?.[field])) || corrections.some((field) => !isDeepStrictEqual(base?.corrections?.[field], live?.corrections?.[field]));
    if (!changed) continue;
    kept = true;
    const put = <T extends object>(target: T, source: T | undefined, field: keyof T): void => {
      if (source?.[field] === undefined) delete target[field];
      else target[field] = source[field];
    };
    for (const field of fields) put(merged, live, field);
    if (corrections.length > 0) {
      const next: Corrections = { ...merged.corrections };
      for (const field of corrections) put(next, live?.corrections, field);
      if (Object.keys(next).length > 0) merged.corrections = next;
      else delete merged.corrections;
    }
  }
  // The story keeps the footage times it was told for; what the person changed may lie outside them, and must fit too.
  if (kept && live !== undefined) {
    merged.from = Math.min(merged.from, live.from);
    merged.to = Math.max(merged.to, live.to);
  }
  return merged;
};

/**
 * The live scene with the agent's entry for one moment merged in. `moment`:
 * the 3D moment at Start; `now`: the same one in the live clip edit. An
 * entry the person made or changed elsewhere since Start is never dropped:
 * if the story runs into it, the result does not validate.
 */
export const mergeStory = (args: { base: Scene3d; live: Scene3d; agent: MomentScene; moment: TimeRange; now: TimeRange }): Scene3d => {
  const { base, live, agent, moment, now } = args;
  const before = sceneFor(base, moment);
  const current = sceneFor(live, now);
  const merged = mergeEntry(before, current, agent);
  const replaced = (entry: MomentScene): boolean =>
    entry === current || (entry.from < merged.to - 1e-6 && entry.to > merged.from + 1e-6 && base.moments.some((old) => isDeepStrictEqual(old, entry)));
  return { ...live, moments: [...live.moments.filter((entry) => !replaced(entry)), merged].sort((a, b) => a.from - b.from) };
};
