import type { ClipEdit, EditProblem } from "../../shared/clip-edit";

/**
 * The app's half of the clip edit API (server/selfhost.ts, documented for
 * agents in docs/clip-edit-format.md): read a clip's edit (a starter
 * document when none was saved), save it, and the still-frame URL.
 */

const editUrl = (id: string): string => `/api/clips/${encodeURIComponent(id)}/edit`;

export const fetchClipEdit = async (id: string): Promise<ClipEdit> => {
  const response = await fetch(editUrl(id), { cache: "no-store" });
  if (response.status === 404) throw new Error("This clip is no longer in the library.");
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
  return (await response.json()) as ClipEdit;
};

export type SaveOutcome = { kind: "saved" } | { kind: "invalid"; problems: EditProblem[] } | { kind: "failed"; message: string };

export const saveClipEdit = async (edit: ClipEdit, keepalive = false): Promise<SaveOutcome> => {
  try {
    const response = await fetch(editUrl(edit.clipId), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(edit),
      cache: "no-store",
      keepalive,
    });
    if (response.ok) return { kind: "saved" };
    if (response.status === 422) {
      const body = (await response.json().catch(() => ({}))) as { problems?: EditProblem[] };
      return { kind: "invalid", problems: Array.isArray(body.problems) ? body.problems : [] };
    }
    return { kind: "failed", message: `The clip library answered ${response.status}.` };
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
};

/** A PNG still of the clip's source frame at `t` seconds. */
export const clipFrameUrl = (id: string, t: number, width?: number): string =>
  `/api/clips/${encodeURIComponent(id)}/frame?t=${t.toFixed(3)}${width === undefined ? "" : `&w=${Math.round(width)}`}`;
