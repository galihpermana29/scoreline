import type { ClipRun, RunRequest } from "../../shared/clip-run";

/**
 * The app's half of the run (ticket scl-hyt.5, server/clip-run.ts): one press
 * of Start tracks, directs and renders what was ticked. Its one status holds
 * every step, so any page that opens the clip sees the same progress.
 */

const runUrl = (id: string): string => `/api/clips/${encodeURIComponent(id)}/run`;

const answer = async (response: Response): Promise<ClipRun | null> => {
  const body = (await response.json().catch(() => ({}))) as { run?: ClipRun | null; message?: string };
  if (response.ok && body.run !== undefined) return body.run;
  throw new Error(body.message ?? `The clip library answered ${response.status}.`);
};

/** The clip's run, or its last ended one; null when the server knows of none. */
export const fetchRun = async (id: string): Promise<ClipRun | null> => answer(await fetch(runUrl(id), { cache: "no-store" }));

export const startRun = async (id: string, request: RunRequest): Promise<ClipRun | null> =>
  answer(await fetch(runUrl(id), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request), cache: "no-store" }));

/** Asks the run to stop; it reads as `stopping` until its active step is gone. */
export const stopRun = async (id: string): Promise<ClipRun | null> => answer(await fetch(runUrl(id), { method: "DELETE", cache: "no-store" }));
