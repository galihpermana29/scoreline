import type { GrassLook } from "../../shared/clip-grass";
import type { Scene3d, SceneProblem } from "../../shared/clip-scene3d";
import type { ClipTracking } from "../../shared/clip-tracking";

/**
 * The app's half of the 3D moment API (server/selfhost.ts, documented in
 * docs/clip-scene3d-format.md and docs/clip-tracking-format.md): a clip's
 * 3D scene document, the tracking stretch a 3D moment draws from, and the
 * tracking job that measures a moment.
 */

const clipUrl = (id: string, rest: string): string => `/api/clips/${encodeURIComponent(id)}/${rest}`;

/** The clip's 3D scene (an empty one when none was saved) and its version, for a save that must not overwrite a newer one. */
export const fetchScene3dVersion = async (id: string): Promise<{ scene: Scene3d; version: string | null }> => {
  const response = await fetch(clipUrl(id, "scene3d"), { cache: "no-store" });
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
  return { scene: (await response.json()) as Scene3d, version: response.headers.get("etag") };
};

export const fetchScene3d = async (id: string): Promise<Scene3d> => (await fetchScene3dVersion(id)).scene;

/** `changed`: someone else (the agent) saved the scene since `version` was read; nothing was written. */
export type Scene3dSave = { kind: "saved" } | { kind: "changed" } | { kind: "invalid"; problems: SceneProblem[] } | { kind: "failed"; message: string };

export const saveScene3d = async (scene: Scene3d, version: string | null = null): Promise<Scene3dSave> => {
  try {
    const response = await fetch(clipUrl(scene.clipId, "scene3d"), {
      method: "PUT",
      headers: { "content-type": "application/json", ...(version === null ? {} : { "if-match": version }) },
      body: JSON.stringify(scene),
      cache: "no-store",
    });
    if (response.ok) return { kind: "saved" };
    if (response.status === 412) return { kind: "changed" };
    if (response.status === 422) {
      const body = (await response.json().catch(() => ({}))) as { problems?: SceneProblem[] };
      return { kind: "invalid", problems: Array.isArray(body.problems) ? body.problems : [] };
    }
    return { kind: "failed", message: `The clip library answered ${response.status}.` };
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * The clip's tracking between two source times (the server adds a second
 * either side - the same slice the render reads), or null when the clip
 * has none yet.
 */
export const fetchTrackingSlice = async (id: string, from: number, to: number): Promise<ClipTracking | null> => {
  const response = await fetch(`${clipUrl(id, "tracking")}?from=${from}&to=${to}`, { cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
  return (await response.json()) as ClipTracking;
};

/** The grass a 3D moment's pitch takes from its footage (server/clip-grass.ts); null when none could be measured. */
export const fetchGrass = async (id: string, from: number, to: number): Promise<GrassLook | null> => {
  const response = await fetch(`${clipUrl(id, "grass")}?from=${from}&to=${to}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
  return ((await response.json()) as { grass: GrassLook | null }).grass;
};

export type TrackRange = { from: number; to: number };

/** Where a Track runs: the home server, or the Mac track worker (ticket scl-7rb.10, server/track-remote.ts). */
export type TrackWhere = "server" | "mac";

export type TrackStatus =
  | { state: "idle" }
  | { state: "running"; progress: number; stage: string; startedAt: string; range: TrackRange | null; where: TrackWhere }
  | { state: "done"; trackedAt: string; seconds: number | null; ranges: TrackRange[] | null }
  | { state: "failed"; message: string; finishedAt: string; where: TrackWhere };

/** Whether a Mac track worker is connected to the server right now, and its machine name. */
export type MacWorker = { connected: boolean; name: string | null };

export const fetchTrackStatus = async (id: string): Promise<{ status: TrackStatus; mac: MacWorker }> => {
  const response = await fetch(clipUrl(id, "track"), { cache: "no-store" });
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
  const body = (await response.json()) as TrackStatus & { mac?: MacWorker };
  const { mac, ...status } = body;
  return { status: status as TrackStatus, mac: mac ?? { connected: false, name: null } };
};

/** Starts tracking one 3D moment (the server adds a second each side) on the server or the Mac; answers the job's status or why it could not start. */
export const startTrack = async (
  id: string,
  range: TrackRange,
  where: TrackWhere = "server",
): Promise<{ ok: true; status: TrackStatus } | { ok: false; message: string }> => {
  const response = await fetch(clipUrl(id, "track"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...range, where }),
    cache: "no-store",
  });
  const body = (await response.json().catch(() => ({}))) as TrackStatus & { message?: string };
  if (response.status === 202) return { ok: true, status: body };
  return { ok: false, message: body.message ?? `The clip library answered ${response.status}.` };
};

/** Stops the clip's running Track (on the Mac, its worker hears it within a few seconds). */
export const stopTrack = async (id: string): Promise<void> => {
  const response = await fetch(clipUrl(id, "track"), { method: "DELETE", cache: "no-store" });
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
};

/** The director agent's run for one 3D moment (server/clip-direct.ts, docs/clip-3d-director.md). */
export type DirectJob =
  | { state: "idle" }
  | { state: "running"; range: TrackRange; startedAt: string; phase: "tracking" | "directing"; stage: string; progress: number | null; steps: number }
  | { state: "done"; range: TrackRange; finishedAt: string; seconds: number; costUsd: number | null; turns: number | null; summary: string; workspace: string }
  | { state: "failed"; range: TrackRange; finishedAt: string; message: string; workspace: string | null };

export type DirectStatus = { available: boolean; unavailable: string | null; job: DirectJob };

export const fetchDirectStatus = async (id: string): Promise<DirectStatus> => {
  const response = await fetch(clipUrl(id, "direct"), { cache: "no-store" });
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
  return (await response.json()) as DirectStatus;
};

/** Asks the director agent to write one 3D moment's scene entry (it tracks the moment first when needed). */
export const startDirect = async (
  id: string,
  range: TrackRange,
): Promise<{ ok: true; status: DirectStatus } | { ok: false; message: string; unavailable: boolean }> => {
  const response = await fetch(clipUrl(id, "direct"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(range),
    cache: "no-store",
  });
  const body = (await response.json().catch(() => ({}))) as DirectStatus & { message?: string };
  if (response.status === 202) return { ok: true, status: body };
  return { ok: false, message: body.message ?? `The clip library answered ${response.status}.`, unavailable: response.status === 503 };
};
