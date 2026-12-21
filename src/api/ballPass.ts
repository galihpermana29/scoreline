import type { BallPass } from "../../shared/clip-format";
import type { MacWorker, TrackWhere } from "./scene3d";

/**
 * The app's half of the ball pass API (ticket scl-7rb.21, server/clip-ballpass.ts,
 * docs/clip-ballpass-format.md): the ball detector over the whole clip,
 * which the crop frame's Follow ball follows.
 */

const clipUrl = (id: string, rest: string): string => `/api/clips/${encodeURIComponent(id)}/${rest}`;

export type BallPassStatus =
  | { state: "idle" }
  | { state: "running"; progress: number; stage: string; startedAt: string; where: TrackWhere }
  | { state: "done"; passedAt: string; sizeBytes: number; seconds: number | null; detected: number | null; frames: number | null }
  | { state: "failed"; message: string; finishedAt: string; where: TrackWhere };

export const fetchBallPassStatus = async (id: string): Promise<{ status: BallPassStatus; mac: MacWorker }> => {
  const response = await fetch(clipUrl(id, "ballpass"), { cache: "no-store" });
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
  const body = (await response.json()) as BallPassStatus & { mac?: MacWorker };
  const { mac, ...status } = body;
  return { status: status as BallPassStatus, mac: mac ?? { connected: false, name: null } };
};

/** Starts the clip's ball pass on the server or the Mac; answers its status or why it could not start. */
export const startBallPass = async (id: string, where: TrackWhere): Promise<{ ok: true; status: BallPassStatus } | { ok: false; message: string }> => {
  const response = await fetch(clipUrl(id, "ballpass"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ where }),
    cache: "no-store",
  });
  const body = (await response.json().catch(() => ({}))) as BallPassStatus & { message?: string };
  if (response.status === 202) return { ok: true, status: body };
  return { ok: false, message: body.message ?? `The clip library answered ${response.status}.` };
};

export const stopBallPass = async (id: string): Promise<void> => {
  const response = await fetch(clipUrl(id, "ballpass"), { method: "DELETE", cache: "no-store" });
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
};

/** The clip's ball pass, or null when it has none yet. */
export const fetchBallPass = async (id: string): Promise<BallPass | null> => {
  const response = await fetch(clipUrl(id, "ballpass.json"), { cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
  return (await response.json()) as BallPass;
};
