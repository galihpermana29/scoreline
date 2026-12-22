/**
 * Rules of a Clip package's description (`<id>.json`, docs/clip-package-format.md)
 * shared by the server and the app (ticket scl-7rb.23): the person's title for
 * a clip, and the limits of an imported video.
 */

/** A clip's title is at most this many characters (after trimming). */
export const CLIP_TITLE_MAX = 120;

/**
 * The title a person typed, cleaned the way it is stored: control characters
 * dropped, runs of whitespace made one space, trimmed, cut to
 * {@link CLIP_TITLE_MAX}. Null for an empty title (it clears the title).
 */
export const cleanClipTitle = (value: string): string | null => {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CLIP_TITLE_MAX)
    .trim();
  return cleaned === "" ? null : cleaned;
};

/** Imports are clips, not whole matches: refused above this size... */
export const IMPORT_MAX_BYTES = 4 * 1024 ** 3;
/** ...or this length. */
export const IMPORT_MAX_SECONDS = 20 * 60;
/** What the Import picker accepts (by file extension; the server probes the content itself). */
export const IMPORT_EXTENSIONS = ["mp4", "mov", "m4v", "mkv", "webm"] as const;
/** The upload's chunk size: one PUT each, the unit a dropped connection loses at most. */
export const IMPORT_CHUNK_BYTES = 8 * 1024 * 1024;

/** The extension of a file name, lower case, or "" (`IMG_0042.MOV` -> `mov`). */
export const extensionOf = (name: string): string => {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
  return match?.[1]?.toLowerCase() ?? "";
};

export const isImportableName = (name: string): boolean => (IMPORT_EXTENSIONS as readonly string[]).includes(extensionOf(name));

/** The match info a person types for an import; every field optional, but a title or a team is needed. */
export type ImportMatchInfo = {
  title: string | null;
  home: string | null;
  away: string | null;
  competition: string | null;
  sport: string | null;
  /** `YYYY-MM-DD`. */
  date: string | null;
};

const field = (value: unknown, max: number): string | null =>
  typeof value === "string" ? (value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim() || null) : null;

/** Validates typed match info; a string says what is wrong. */
export const importMatchInfoFrom = (value: unknown): ImportMatchInfo | string => {
  const input = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const title = typeof input["title"] === "string" ? cleanClipTitle(input["title"]) : null;
  const home = field(input["home"], 200);
  const away = field(input["away"], 200);
  const competition = field(input["competition"], 200);
  const sport = field(input["sport"], 60);
  const rawDate = field(input["date"], 10);
  if (rawDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) return "The match date must be a date (YYYY-MM-DD).";
  if (rawDate !== null && Number.isNaN(Date.parse(`${rawDate}T00:00:00Z`))) return "The match date is not a real date.";
  if (title === null && home === null && away === null) return "Give the clip a title, or the teams.";
  return { title, home, away, competition, sport, date: rawDate };
};
