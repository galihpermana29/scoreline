import type { Match } from "../domain/match";
import type { StreamOption } from "./streams";
import type { RenderDocument } from "../../shared/clip-edited-notes";
import type { Fps3d, RenderOptions, Resolution } from "../../shared/clip-render-options";

/**
 * The app's half of the clip recorder (server/recorder.ts, ADR 0001): a
 * recording session id per player mount, the playhead-lag measurement at the
 * press, and the create-clip call. The server owns the media; the app only
 * says which session, how far behind the live edge the picture was, and what
 * match it was.
 */

/**
 * A fresh recording session id. `crypto.randomUUID` needs a secure context,
 * which the LAN deployment (plain http on a private address) is not -
 * `getRandomValues` works everywhere.
 */
export const newRecordingSession = (): string => {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * How many seconds the on-screen playhead trails the newest media the player
 * has buffered - so the clip can end at the moment on screen rather than at
 * the live edge. The proxied player frame is same-origin on the self-hosted
 * deployment, so its <video> is readable; null whenever it is not (the
 * server then ends the clip at the newest received media and says so).
 */
export const measurePlayheadLag = (frame: HTMLIFrameElement | null): number | null => {
  try {
    const video = frame?.contentDocument?.querySelector("video");
    if (video == null || video.buffered.length === 0) return null;
    const now = video.currentTime;
    let end: number | null = null;
    for (let index = 0; index < video.buffered.length; index += 1) {
      if (video.buffered.start(index) <= now + 0.5 && now <= video.buffered.end(index) + 0.5) end = video.buffered.end(index);
    }
    if (end === null) end = video.buffered.end(video.buffered.length - 1);
    const lag = end - now;
    return Number.isFinite(lag) && lag >= 0 ? Math.round(lag * 100) / 100 : null;
  } catch {
    return null;
  }
};

export type ClipDescription = {
  id: string;
  createdAt: string;
  video: string;
  clip: { durationSeconds: number; endRule: "on-screen" | "newest-received" };
  match: { home: string; away: string; titleOnly: boolean };
};

export type ClipOutcome =
  | { kind: "saved"; description: ClipDescription }
  | { kind: "not-enough-buffered"; availableSeconds: number }
  | { kind: "storage-full"; freeBytes: number }
  | { kind: "no-session" }
  | { kind: "failed"; message: string };

export type ClipPress = {
  session: string;
  playheadLag: number | null;
  match: Match;
  channels: readonly StreamOption[];
  activeStreamId: number | null;
  /** Which player the clip comes from: the source's, or a tim channel (named by `channelLabel`). */
  source?: "source" | "tim";
  channelLabel?: string | null;
};

/** Asks the server to save the clip that ended at the moment on screen. */
export const createClip = async ({
  session,
  playheadLag,
  match,
  channels,
  activeStreamId,
  source = "source",
  channelLabel = null,
}: ClipPress): Promise<ClipOutcome> => {
  const body = {
    session,
    playheadLag,
    source,
    channelLabel,
    activeStreamId,
    channels: channels.map((channel) => ({ streamId: channel.streamId, name: channel.name })),
    match: {
      id: match.id,
      sport: match.sport,
      sportId: match.sportId ?? null,
      home: match.home.name,
      away: match.away.name,
      titleOnly: match.titleOnly === true,
      competition: { id: match.league.id, name: match.league.name },
      status: match.status.kind,
      // The feed's live clock text ("67'", "HT") when it carries one; a bare
      // "LIVE" says nothing about the minute.
      minute: match.status.kind === "live" && match.status.label.toUpperCase() !== "LIVE" ? match.status.label : null,
      score:
        match.homeScore !== null && match.awayScore !== null ? { home: match.homeScore, away: match.awayScore } : null,
    },
  };
  try {
    const response = await fetch("/api/clips", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
    const outcome = (await response.json()) as Partial<ClipOutcome>;
    if (typeof outcome.kind === "string") return outcome as ClipOutcome;
    return { kind: "failed", message: `The recorder answered ${response.status}.` };
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
};

/** The toast for one press: short enough to read without looking away for long. */
export const clipToast = (outcome: ClipOutcome): string => {
  switch (outcome.kind) {
    case "saved": {
      const { clip, match } = outcome.description;
      const who = match.titleOnly || match.away === "" ? match.home : `${match.home} v ${match.away}`;
      return `Clip saved · ${Math.round(clip.durationSeconds)}s · ${who}`;
    }
    case "not-enough-buffered":
    case "no-session":
      return "Not enough buffered yet - try again in a few seconds";
    case "storage-full":
      return "Server storage full - the clip was not saved";
    case "failed":
      return "Recording failed - the clip was not saved";
  }
};

// ---------- the Clip library (the Clips screen) ----------

/**
 * One of a clip's edited videos. `stale`: what it was drawn from changed since (`changed` says what); `fps3d`: the
 * rate its 3D was drawn at, null without 3D moments or when it does not say.
 */
export type EditedVideo = {
  sizeBytes: number;
  renderedAt: string;
  stale: boolean;
  changed: RenderDocument[];
  notes: boolean;
  format: { ratio: string; width: number; height: number } | null;
  fps: number | null;
  fps3d: number | null;
};

/** One Clip package as the library lists it (server/recorder.ts ClipDescription). */
export type LibraryClip = {
  id: string;
  createdAt: string;
  video: string;
  /** The person's own name for the clip (ticket scl-7rb.23). */
  title?: string;
  match: {
    id: string;
    sport: string;
    home: string;
    away: string;
    titleOnly: boolean;
    competition: { id: string; name: string };
    minute: string | null;
    score: { home: number; away: number } | null;
    /** The match date typed for an import, `YYYY-MM-DD`. */
    date?: string | null;
  };
  channel: { source: "source" | "tim" | "import"; label: string | null };
  /** Present on an imported clip (ticket scl-7rb.23). */
  import?: { originalName: string; originalCodec: string | null; transcoded: boolean; reasons?: string[] };
  quality: { width: number | null; height: number | null; fps: number | null };
  clip: { startAt: string; endAt: string; durationSeconds: number };
  sizeBytes: number;
  /** The clip's running render: which of its videos and how far (0..1), or null when none runs. */
  rendering?: { resolution: Resolution; progress: number } | null;
  /** The full-resolution edited video, when there is one. */
  edited?: EditedVideo | null;
  /** The 720p Draft video, kept apart from it (ticket scl-hyt.3). */
  draft?: EditedVideo | null;
};

export type ClipListing = { clips: LibraryClip[]; totalBytes: number };

/** Every clip in the library, newest first, and the library's total size. */
export const listClips = async (): Promise<ClipListing> => {
  const response = await fetch("/api/clips", { cache: "no-store" });
  if (!response.ok) throw new Error(`The clip library answered ${response.status}.`);
  const listing = (await response.json()) as Partial<ClipListing>;
  if (!Array.isArray(listing.clips)) throw new Error("The clip library answered something unexpected.");
  return { clips: listing.clips, totalBytes: typeof listing.totalBytes === "number" ? listing.totalBytes : 0 };
};

/** Removes both files of a package. */
export const deleteClip = async (id: string): Promise<void> => {
  const response = await fetch(`/api/clips/${encodeURIComponent(id)}`, { method: "DELETE", cache: "no-store" });
  // Already gone is the outcome the viewer asked for.
  if (!response.ok && response.status !== 404) throw new Error(`The clip library answered ${response.status}.`);
};

/** The match a clip shows: "Home v Away", the single title of a title-only fixture, or "" when an import named none. */
export const matchLine = (clip: LibraryClip): string =>
  clip.match.titleOnly || clip.match.away === "" ? clip.match.home : clip.match.home === "" ? clip.match.away : `${clip.match.home} v ${clip.match.away}`;

/** The clip's title: the person's own (ticket scl-7rb.23), else its match line, else "Clip". */
export const clipTitle = (clip: LibraryClip): string => clip.title ?? (matchLine(clip) || "Clip");

/**
 * Names a clip (an empty title clears it); answers the saved description.
 * The id and the files on the server never change.
 */
export const renameClip = async (id: string, title: string): Promise<LibraryClip> => {
  const response = await fetch(`/api/clips/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
    cache: "no-store",
  });
  const body = (await response.json().catch(() => ({}))) as Partial<LibraryClip> & { message?: string };
  if (!response.ok || typeof body.id !== "string") throw new Error(body.message ?? `The clip library answered ${response.status}.`);
  return body as LibraryClip;
};

/** The in-app player's source: the .mp4, streamed with Range support. */
export const clipVideoUrl = (id: string): string => `/api/clips/${encodeURIComponent(id)}/video`;

const two = (value: number): string => String(value).padStart(2, "0");

/**
 * A readable file name: the clip's title when it has one (`Saka's run.mp4`),
 * else the match in the viewer's own clock (`Arsenal v Chelsea 2026-12-19 21.32.mp4`).
 */
export const clipFileName = (clip: LibraryClip): string => {
  if (clip.title !== undefined) {
    const named = clip.title.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim();
    if (named !== "" && !named.startsWith(".")) return `${named}.mp4`;
  }
  const at = new Date(clip.clip.endAt || clip.createdAt);
  const stamp = Number.isNaN(at.getTime())
    ? clip.id
    : `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}.${two(at.getMinutes())}`;
  return `${clipTitle(clip).replace(/[\\/:*?"<>|]/g, " ")} ${stamp}.mp4`;
};

/** Save to device: the same video as an attachment under the readable name. */
export const clipDownloadUrl = (clip: LibraryClip): string =>
  `${clipVideoUrl(clip.id)}?download=${encodeURIComponent(clipFileName(clip))}`;

/** `1.2 GB`, `340 MB`, `12 KB`. */
export const formatBytes = (bytes: number): string => {
  // A no-break space keeps the number and its unit on one line.
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}\u00a0GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)}\u00a0MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}\u00a0KB`;
  return `${bytes}\u00a0B`;
};

// ---------- the edited videos (ticket scl-lvy.8; the draft scl-hyt.3) ----------

/** The clip's edited video of a resolution, or null when it was never rendered. */
export const videoOf = (clip: LibraryClip, resolution: Resolution): EditedVideo | null => (resolution === "draft" ? clip.draft : clip.edited) ?? null;

/** What a person calls each of the two. */
export const VIDEO_NAME: Record<Resolution, string> = { full: "edited video", draft: "draft video" };

/** An edited video's player source, streamed with Range support. */
export const editedVideoUrl = (id: string, resolution: Resolution): string => `/api/clips/${encodeURIComponent(id)}/${resolution === "draft" ? "draft" : "edited"}`;

/**
 * The same video for watching, with its render time in the address: the
 * browser keeps a video it already loaded for an address (`no-store` does not
 * stop that), and would play the old one after a new render.
 */
export const editedWatchUrl = (id: string, resolution: Resolution, renderedAt: string): string => `${editedVideoUrl(id, resolution)}?rendered=${encodeURIComponent(renderedAt)}`;

/** The ratio a social-format edited video was cut to (`9:16`), or null for the clip's own frame (ticket scl-7rb.21). */
export const editedRatio = (clip: LibraryClip, resolution: Resolution): string | null => {
  const ratio = videoOf(clip, resolution)?.format?.ratio;
  return ratio === undefined || ratio === "original" ? null : ratio;
};

/** Save to device: the edited video under the clip's readable name, marked as edited or as the draft (and with its ratio when cropped, `edited 9x16`). */
export const editedFileName = (clip: LibraryClip, resolution: Resolution): string => {
  const ratio = editedRatio(clip, resolution);
  const mark = resolution === "draft" ? "draft 720p" : "edited";
  return clipFileName(clip).replace(/\.mp4$/, ratio === null ? ` ${mark}.mp4` : ` ${mark} ${ratio.replace(":", "x")}.mp4`);
};

export const editedDownloadUrl = (clip: LibraryClip, resolution: Resolution): string =>
  `${editedVideoUrl(clip.id, resolution)}?download=${encodeURIComponent(editedFileName(clip, resolution))}`;

/**
 * Save to device with its notes (ticket scl-7rb.16): one `.zip` holding the
 * edited video and the notes JSON the render wrote beside it, both under the
 * edited video's readable name.
 */
export const editedNotesZipUrl = (clip: LibraryClip, resolution: Resolution): string =>
  `${editedVideoUrl(clip.id, resolution)}/zip?download=${encodeURIComponent(editedFileName(clip, resolution).replace(/\.mp4$/, ""))}`;

/** Removes one edited video alone; the clip, its clip edit and the other video stay. */
export const deleteEditedVideo = async (id: string, resolution: Resolution): Promise<void> => {
  const response = await fetch(editedVideoUrl(id, resolution), { method: "DELETE", cache: "no-store" });
  if (response.ok || response.status === 404) return;
  const body = (await response.json().catch(() => ({}))) as { message?: string };
  throw new Error(body.message ?? `The clip library answered ${response.status}.`);
};

/** A clip's render job (one at a time; `done` is the video rendered last), both its videos, and what the render dialog offers. */
export type RenderStatus = (
  | { state: "idle" }
  | { state: "running"; resolution: Resolution; progress: number; startedAt: string }
  | { state: "done"; resolution: Resolution; renderedAt: string; sizeBytes: number; durationSeconds: number | null; renderSeconds: number | null; stale: boolean; changed: RenderDocument[] }
  | { state: "failed"; resolution: Resolution; message: string; finishedAt: string }
) & { videos: Record<Resolution, EditedVideo | null>; options: RenderOptions | null };

const CHANGED_NAMES: Record<RenderDocument, string> = {
  edit: "the clip edit",
  scene3d: "the 3D scene",
  tracking: "the tracking",
  ballPass: "the ball pass",
};

/** What changed after a render, in words: "the clip edit and the 3D scene". */
export const changedWords = (changed: readonly RenderDocument[] | undefined): string => {
  const names = (changed ?? []).map((name) => CHANGED_NAMES[name]);
  if (names.length === 0) return "the clip edit";
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
};

const renderUrl = (id: string): string => `/api/clips/${encodeURIComponent(id)}/render`;

const asStatus = async (response: Response): Promise<RenderStatus> => {
  const body = (await response.json().catch(() => ({}))) as Partial<RenderStatus> & { message?: string };
  if (typeof body.state === "string") return body as RenderStatus;
  throw new Error(body.message ?? `The clip library answered ${response.status}.`);
};

export const fetchRenderStatus = async (id: string): Promise<RenderStatus> => asStatus(await fetch(renderUrl(id), { cache: "no-store" }));

/**
 * Starts rendering the saved clip edit into one of its two videos; an already
 * running render answers its own status. Without `fps3d` the server uses the
 * rate that video was last made with.
 */
export const startRender = async (id: string, resolution: Resolution, fps3d?: Fps3d): Promise<RenderStatus> =>
  asStatus(
    await fetch(renderUrl(id), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resolution, ...(fps3d === undefined ? {} : { fps3d }) }),
      cache: "no-store",
    }),
  );
