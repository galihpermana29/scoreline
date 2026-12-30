/**
 * The Clip library's read side (epic scl-lvy, the Clips screen): list every
 * Clip package newest first with the library's total size, stream a clip's
 * video with Range support (the in-app player seeks and a save-to-device
 * downloads through the same route), and delete a package - all of its
 * files. The write side is the recorder (server/recorder.ts), which names
 * every package `<id>.mp4` + `<id>.json` in the library folder.
 *
 * The clip edit (ticket scl-lvy.4) lives next to them as `<id>.edit.json`:
 * read (a starter document when there is none), validated and written
 * atomically here, with the shared validator (shared/clip-edit.ts) as the
 * authority. A still frame of the clip at any time comes out of ffmpeg as
 * a PNG, for the editor's poster and for an agent placing drawings.
 *
 * The edited video (ticket scl-lvy.8) is `<id>.edited.mp4`, written by the
 * render (server/clip-render.ts): listed with its clip, streamed with Range
 * support like the clip itself, deleted on its own or with the clip. Its
 * notes (ticket scl-7rb.16, docs/clip-edited-notes-format.md) are
 * `<id>.edited.json`, written by the same render: served alone or zipped
 * with the video, and deleted with it. Notes whose recorded video size no
 * longer matches the edited video (an interrupted rename) are not offered.
 *
 * The Draft video (ticket scl-hyt.3) is a second edited video at 720p,
 * `<id>.draft.mp4` with its own notes `<id>.draft.json`: listed, served,
 * judged out of date and deleted apart from the full-resolution one.
 *
 * The tracking (ticket scl-99s.1, server/clip-track.ts) is
 * `<id>.tracking.json`, deleted with the clip.
 *
 * The 3D scene (ticket scl-99s.2, docs/clip-scene3d-format.md) is
 * `<id>.scene3d.json`: the story of each 3D moment of the clip edit,
 * validated by shared/clip-scene3d.ts and written atomically like the edit;
 * a clip without one reads as an empty scene. Deleted with the clip.
 *
 * A package's description can be renamed (ticket scl-7rb.23): `title` in
 * `<id>.json`, the person's own name for the clip (docs/clip-package-format.md).
 *
 * No auth: the self-hosted deployment has one user on a private LAN.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import { copyFile, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { starterEdit, validateClipEdit, type ClipEdit, type EditProblem } from "../shared/clip-edit.js";
import { agentTextProblems, emptyScene3d, sceneFor, validateScene3d, type Scene3d, type SceneProblem } from "../shared/clip-scene3d.js";
import { cleanClipTitle } from "../shared/clip-package.js";
import type { RenderDocument, RenderInputs } from "../shared/clip-edited-notes.js";
import { activeFormat } from "../shared/clip-format.js";
import { RESOLUTIONS, type Resolution } from "../shared/clip-render-options.js";
import type { ClipTracking } from "../shared/clip-tracking.js";
import { digestTracking, type TrackingDigest } from "./clip-plan.js";
import { runProcess, type ClipDescription } from "./recorder.js";
import { storedZip, zipLength, type ZipEntry } from "./zip.js";

/** A package id as the recorder mints it: `20261219-013210-4425161-a1b2`. */
const PACKAGE_ID = /^\d{8}-\d{6}-[A-Za-z0-9]{1,24}-[0-9a-f]{4}$/;

export const isPackageId = (value: string): boolean => PACKAGE_ID.test(value);

/**
 * One of a clip's edited videos (full resolution or the draft), when it was rendered. `stale`: something it is drawn from changed after the render read it, and
 * `changed` says what (ticket scl-7rb.24); `notes`: its notes JSON is there; `format`: the frame it was cut to and its pixel size, read from the notes (null for a render made before
 * them, ticket scl-7rb.21); `fps`: its own frame rate; `fps3d`: the rate its 3D moments were drawn at (null without any, or when the
 * notes do not say).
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

/** `edited`: the full-resolution edited video; `draft`: the 720p Draft video. */
export type LibraryEntry = ClipDescription & { edited: EditedVideo | null; draft: EditedVideo | null };

/** The file name part of each edited video: `<id>.edited.mp4`, `<id>.draft.mp4`. */
const VIDEO_SUFFIX: Record<Resolution, string> = { full: "edited", draft: "draft" };
const VIDEO_WORDS: Record<Resolution, string> = { full: "edited video", draft: "draft video" };

export type ClipListing = { clips: LibraryEntry[]; totalBytes: number };

/** Frame widths the frame route renders: a thumbnail up to a 1080p still. */
const MIN_FRAME_WIDTH = 64;
const MAX_FRAME_WIDTH = 1920;
const FRAME_TIMEOUT_MS = 20_000;

export type EditOutcome =
  | { kind: "saved"; edit: ClipEdit }
  | { kind: "invalid"; problems: EditProblem[] }
  | { kind: "no-clip" };

export type Scene3dOutcome = { kind: "saved"; scene: Scene3d } | { kind: "invalid"; problems: SceneProblem[] } | { kind: "no-clip" };

/** A fingerprint of a document's content. */
const valueFingerprint = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

/** The version of a 3D scene as its route's `etag` carries it: a save can ask to land only on the one it was made from. */
export const sceneVersion = (scene: Scene3d): string => `"${valueFingerprint(scene)}"`;

export const createClipLibrary = (libraryDir: string, tools: { ffmpeg: string } = { ffmpeg: "ffmpeg" }) => {
  const videoPath = (id: string): string => join(libraryDir, `${id}.mp4`);
  const descriptionPath = (id: string): string => join(libraryDir, `${id}.json`);
  const editPath = (id: string): string => join(libraryDir, `${id}.edit.json`);
  const editedPath = (id: string, resolution: Resolution): string => join(libraryDir, `${id}.${VIDEO_SUFFIX[resolution]}.mp4`);
  const editedNotesPath = (id: string, resolution: Resolution): string => join(libraryDir, `${id}.${VIDEO_SUFFIX[resolution]}.json`);
  const trackingPath = (id: string): string => join(libraryDir, `${id}.tracking.json`);
  const scene3dPath = (id: string): string => join(libraryDir, `${id}.scene3d.json`);
  /** The ball pass over the whole clip (ticket scl-7rb.21): what the crop frame's Follow ball follows. */
  const ballPassPath = (id: string): string => join(libraryDir, `${id}.ballpass.json`);

  /** A package's description, or null when it is not a package of this library. */
  const describe = async (id: string): Promise<ClipDescription | null> => {
    const video = await stat(videoPath(id)).catch(() => null);
    if (video === null || !video.isFile()) return null;
    try {
      const description = JSON.parse(await readFile(descriptionPath(id), "utf8")) as ClipDescription;
      return typeof description === "object" && description !== null && description.id === id ? description : null;
    } catch {
      return null;
    }
  };

  /**
   * The clip's edit: the saved document, or the starter document (the whole
   * clip, nothing drawn) when none was saved yet or the saved one no longer
   * reads. Null when the clip does not exist.
   */
  const readEdit = async (id: string): Promise<{ edit: ClipEdit; saved: boolean } | null> => {
    const description = await describe(id);
    if (description === null) return null;
    const text = await readFile(editPath(id), "utf8").catch(() => null);
    if (text !== null) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (validateClipEdit(parsed, { clipId: id }).length === 0) return { edit: parsed as ClipEdit, saved: true };
      } catch {
        // Unreadable: fall back to the starter, the next save replaces it.
      }
    }
    return { edit: starterEdit(id, description.clip.durationSeconds), saved: false };
  };

  /** Validates against the clip and writes atomically (temp file + rename). */
  const writeEdit = async (id: string, value: unknown): Promise<EditOutcome> => {
    const description = await describe(id);
    if (description === null) return { kind: "no-clip" };
    const problems = validateClipEdit(value, { clipId: id, durationSeconds: description.clip.durationSeconds });
    if (problems.length > 0) return { kind: "invalid", problems };
    const temp = `${editPath(id)}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temp, editPath(id));
    return { kind: "saved", edit: value as ClipEdit };
  };

  /**
   * The clip's 3D scene: the saved document, or an empty one (no stories:
   * every 3D moment plays with defaults). `saved` is false for the empty one.
   * Null when the clip does not exist.
   */
  const readScene3d = async (id: string): Promise<{ scene: Scene3d; saved: boolean } | null> => {
    const description = await describe(id);
    if (description === null) return null;
    const text = await readFile(scene3dPath(id), "utf8").catch(() => null);
    if (text !== null) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (validateScene3d(parsed, { clipId: id }).length === 0) return { scene: parsed as Scene3d, saved: true };
      } catch {
        // Unreadable: the empty scene stands in until the next save replaces it.
      }
    }
    return { scene: emptyScene3d(id), saved: false };
  };

  /** Changes to one clip's 3D scene, one after the other: each reads what the one before it saved. */
  const sceneTurns = new Map<string, Promise<unknown>>();
  const inTurn = <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const mine = (sceneTurns.get(id) ?? Promise.resolve()).then(work);
    const settled = mine.then(
      () => undefined,
      () => undefined,
    );
    sceneTurns.set(id, settled);
    void settled.then(() => {
      if (sceneTurns.get(id) === settled) sceneTurns.delete(id);
    });
    return mine;
  };

  /** Validates against the clip and writes atomically (temp file + rename). */
  const saveScene3d = async (id: string, value: unknown): Promise<Scene3dOutcome> => {
    const description = await describe(id);
    if (description === null) return { kind: "no-clip" };
    const problems = validateScene3d(value, { clipId: id, durationSeconds: description.clip.durationSeconds });
    if (problems.length > 0) return { kind: "invalid", problems };
    const temp = `${scene3dPath(id)}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temp, scene3dPath(id));
    return { kind: "saved", scene: value as Scene3d };
  };

  /**
   * Saves the whole 3D scene. With `expected` (a `sceneVersion`) only over
   * that very version: someone else's save in between answers "changed"
   * instead of being lost under this one.
   */
  const writeScene3d = (id: string, value: unknown, expected: string | null = null): Promise<Scene3dOutcome | { kind: "changed" }> =>
    inTurn(id, async () => {
      if (expected !== null) {
        const now = await readScene3d(id);
        if (now !== null && sceneVersion(now.scene) !== expected) return { kind: "changed" };
      }
      return saveScene3d(id, value);
    });

  /** Reads the 3D scene, changes it and saves it, with no other save in between; null from `change` saves nothing. */
  const updateScene3d = (id: string, change: (scene: Scene3d) => Scene3d | null): Promise<Scene3dOutcome | { kind: "unchanged" }> =>
    inTurn(id, async () => {
      const found = await readScene3d(id);
      if (found === null) return { kind: "no-clip" };
      const next = change(found.scene);
      return next === null ? { kind: "unchanged" } : saveScene3d(id, next);
    });

  /**
   * Saves one moment entry into the clip's 3D scene (ticket scl-99s.3, the
   * director agent's write): every saved entry overlapping it is replaced,
   * the rest are kept, and the whole document is validated as one. A
   * problem's path names the entry itself (`callouts[2].track`), not its
   * place in the document.
   */
  const writeScene3dMoment = (id: string, entry: unknown): Promise<Scene3dOutcome> => inTurn(id, () => saveScene3dMoment(id, entry));
  const saveScene3dMoment = async (id: string, entry: unknown): Promise<Scene3dOutcome> => {
    const found = await readScene3d(id);
    if (found === null) return { kind: "no-clip" };
    const span =
      typeof entry === "object" && entry !== null && typeof (entry as { from?: unknown }).from === "number" && typeof (entry as { to?: unknown }).to === "number"
        ? { from: (entry as { from: number }).from, to: (entry as { to: number }).to }
        : null;
    if (span === null) return { kind: "invalid", problems: [{ path: "", message: "must be one moment entry, an object with from and to in source seconds" }] };
    // The agent writes no words into the 3D (ticket scl-7rb.18).
    const words = agentTextProblems(entry);
    if (words.length > 0) return { kind: "invalid", problems: words };
    const kept = found.scene.moments.filter((moment) => moment.to <= span.from + 1e-6 || moment.from >= span.to - 1e-6);
    // What the last finished run was given is the server's own record: the entry written here can neither set nor lose it.
    const { directed: _sent, ...written } = entry as Scene3d["moments"][number];
    void _sent;
    const directed = sceneFor(found.scene, span)?.directed;
    const saved = directed === undefined ? written : { ...written, directed };
    const moments = [...kept, saved].sort((a, b) => a.from - b.from);
    const at = moments.indexOf(saved);
    const outcome = await saveScene3d(id, { ...found.scene, moments });
    if (outcome.kind !== "invalid") return outcome;
    const prefix = `moments[${at}]`;
    return {
      kind: "invalid",
      problems: outcome.problems.map((problem) =>
        problem.path === prefix ? { ...problem, path: "" } : problem.path.startsWith(`${prefix}.`) ? { ...problem, path: problem.path.slice(prefix.length + 1) } : problem,
      ),
    };
  };

  /**
   * A still PNG of the clip's source frame at `t` seconds, `width` pixels
   * wide (height follows the aspect ratio). Null when the clip does not
   * exist; throws with ffmpeg's message when the frame cannot be read.
   */
  const frame = async (id: string, t: number, width: number | null): Promise<Buffer | null> => {
    const description = await describe(id);
    if (description === null) return null;
    const at = Math.min(Math.max(0, t), Math.max(0, description.clip.durationSeconds - 0.05));
    const args = ["-hide_banner", "-loglevel", "error", "-ss", at.toFixed(3), "-i", videoPath(id), "-frames:v", "1"];
    if (width !== null) {
      const clamped = Math.round(Math.min(MAX_FRAME_WIDTH, Math.max(MIN_FRAME_WIDTH, width)) / 2) * 2;
      args.push("-vf", `scale=${clamped}:-2`);
    }
    args.push("-f", "image2pipe", "-c:v", "png", "pipe:1");
    const result = await runProcess(tools.ffmpeg, args, FRAME_TIMEOUT_MS);
    if (result.code !== 0 || result.stdout.byteLength === 0) {
      throw new Error(`ffmpeg could not read the frame: ${result.stderr.trim().slice(-400) || `exit ${result.code}`}`);
    }
    return result.stdout;
  };

  /**
   * Every package whose description parses and whose video exists, newest
   * first, plus the size of everything in the library folder (what the disk
   * actually holds, half-written leftovers included).
   */
  const list = async (): Promise<ClipListing> => {
    const entries = await readdir(libraryDir, { withFileTypes: true });
    let totalBytes = 0;
    const sizes = new Map<string, number>();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const info = await stat(join(libraryDir, entry.name)).catch(() => null);
      totalBytes += info?.size ?? 0;
      sizes.set(entry.name, info?.size ?? 0);
    }
    const clips: LibraryEntry[] = [];
    for (const name of sizes.keys()) {
      const id = name.endsWith(".json") ? name.slice(0, -".json".length) : null;
      if (id === null || !isPackageId(id) || !sizes.has(`${id}.mp4`)) continue;
      try {
        const description = JSON.parse(await readFile(descriptionPath(id), "utf8")) as ClipDescription;
        if (typeof description !== "object" || description === null || description.id !== id) continue;
        const videos = await editedVideos(id);
        clips.push({ ...description, sizeBytes: sizes.get(`${id}.mp4`) ?? description.sizeBytes, edited: videos.full, draft: videos.draft });
      } catch {
        // A description that does not parse is not a package the screen can show.
      }
    }
    clips.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1));
    return { clips, totalBytes };
  };

  /** Fingerprints of the big documents, kept while the file on disk is the same one. */
  const fingerprints = new Map<string, { key: string; hash: string }>();
  const fileFingerprint = async (file: string): Promise<string | null> => {
    const info = await stat(file).catch(() => null);
    if (info === null) return null;
    const key = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const known = fingerprints.get(file);
    if (known?.key === key) return known.hash;
    const bytes = await readFile(file).catch(() => null);
    if (bytes === null) return null;
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 32);
    fingerprints.set(file, { key, hash });
    return hash;
  };

  const digests = new Map<string, { hash: string; digest: TrackingDigest | null }>();
  /** What the planner and the output timeline read of the clip's tracking; null when it was never tracked (or does not read). */
  const trackingDigest = async (id: string): Promise<TrackingDigest | null> => {
    const file = trackingPath(id);
    const hash = await fileFingerprint(file);
    if (hash === null) return null;
    const known = digests.get(id);
    if (known?.hash === hash) return known.digest;
    let digest: TrackingDigest | null = null;
    try {
      digest = digestTracking(JSON.parse(await readFile(file, "utf8")) as ClipTracking);
    } catch {
      // Not a tracking: as if there were none.
    }
    digests.set(id, { hash, digest });
    return digest;
  };

  /** Which documents a render of this clip edit reads: the 3D scene and the tracking only draw 3D moments, the ball pass only moves a crop frame that follows the ball. */
  const documentsOf = (edit: ClipEdit): Record<RenderDocument, boolean> => {
    const three = edit.time.some((effect) => effect.kind === "3d");
    return { edit: true, scene3d: three, tracking: three, ballPass: activeFormat(edit)?.frame === "follow" };
  };

  /**
   * What a render of the clip would read right now, as fingerprints (ticket
   * scl-7rb.24). The render takes them BEFORE it reads anything and stores
   * them in the edited video's notes, so a document saved at any later point -
   * while the render still runs included - differs from what was drawn.
   */
  const renderInputs = async (id: string): Promise<RenderInputs | null> => {
    const edit = (await readEdit(id))?.edit;
    if (edit === undefined) return null;
    const used = documentsOf(edit);
    return {
      edit: valueFingerprint(edit),
      scene3d: used.scene3d ? valueFingerprint((await readScene3d(id))?.scene ?? null) : null,
      tracking: used.tracking ? await fileFingerprint(trackingPath(id)) : null,
      ballPass: used.ballPass ? await fileFingerprint(ballPassPath(id)) : null,
    };
  };

  /**
   * The documents that changed since an edited video was drawn from them;
   * empty when it is up to date. `now`: what a render would read right now;
   * `drawn`: what this video's render read. An edited video without recorded
   * inputs (rendered before ticket scl-7rb.24, or whose notes could not be
   * written) is judged by the files' times instead.
   */
  const changedSince = async (id: string, video: Stats, now: RenderInputs, drawn: RenderInputs | null): Promise<RenderDocument[]> => {
    const names: RenderDocument[] = ["edit", "scene3d", "tracking", "ballPass"];
    if (drawn !== null) return names.filter((name) => (drawn[name] ?? null) !== now[name]);
    const files: Record<RenderDocument, string> = { edit: editPath(id), scene3d: scene3dPath(id), tracking: trackingPath(id), ballPass: ballPassPath(id) };
    const found = await readEdit(id);
    if (found === null) return [];
    const used = documentsOf(found.edit);
    const times = await Promise.all(names.map((name) => (used[name] ? stat(files[name]).then((info) => info.mtimeMs, () => 0) : 0)));
    return names.filter((_, index) => (times[index] ?? 0) > video.mtimeMs);
  };

  /** Both edited videos of a clip as they are now, each null when it was never rendered. */
  const editedVideos = async (id: string): Promise<Record<Resolution, EditedVideo | null>> => {
    const files = await Promise.all(RESOLUTIONS.map((resolution) => stat(editedPath(id, resolution)).catch(() => null)));
    const videos: Record<Resolution, EditedVideo | null> = { full: null, draft: null };
    if (files.every((file) => file === null)) return videos;
    const now = await renderInputs(id);
    for (const [index, resolution] of RESOLUTIONS.entries()) {
      const file = files[index] ?? null;
      if (file === null || !file.isFile()) continue;
      const notes = await readNotes(id, resolution);
      const said = notes === null ? null : (JSON.parse(notes.text) as { inputs?: RenderInputs | null; video?: { fps?: unknown; fps3d?: unknown } });
      const changed = now === null ? [] : await changedSince(id, file, now, said?.inputs ?? null);
      videos[resolution] = {
        sizeBytes: file.size,
        renderedAt: file.mtime.toISOString(),
        stale: changed.length > 0,
        changed,
        notes: notes !== null,
        format: notes === null ? null : notesFormat(notes.text),
        fps: typeof said?.video?.fps === "number" ? said.video.fps : null,
        fps3d: typeof said?.video?.fps3d === "number" ? said.video.fps3d : null,
      };
    }
    return videos;
  };

  /** The format the notes report for their video (`video.format.ratio`, `video.width`, `video.height`). */
  const notesFormat = (text: string): EditedVideo["format"] => {
    try {
      const video = (JSON.parse(text) as { video?: { width?: unknown; height?: unknown; format?: { ratio?: unknown } } }).video;
      const ratio = video?.format?.ratio;
      return typeof video?.width === "number" && typeof video.height === "number" ? { ratio: typeof ratio === "string" ? ratio : "original", width: video.width, height: video.height } : null;
    } catch {
      return null;
    }
  };

  /**
   * An edited video's notes as text, or null when there are none or they
   * do not belong to the edited video on disk (their recorded size differs:
   * a render that died between its two renames).
   */
  const readNotes = async (id: string, resolution: Resolution): Promise<{ text: string; video: Stats } | null> => {
    const [text, video] = await Promise.all([readFile(editedNotesPath(id, resolution), "utf8").catch(() => null), stat(editedPath(id, resolution)).catch(() => null)]);
    if (text === null || video === null) return null;
    try {
      const parsed = JSON.parse(text) as { video?: { sizeBytes?: unknown } };
      return parsed.video?.sizeBytes === video.size ? { text, video } : null;
    } catch {
      return null;
    }
  };

  /**
   * Names a clip (ticket scl-7rb.23): writes `title` into the package's
   * description atomically (temp file + rename), every other field kept as
   * it was; an empty title removes it. The id and every file name stay.
   * Null when the clip does not exist.
   */
  const retitle = async (id: string, title: string): Promise<ClipDescription | null> => {
    const description = await describe(id);
    if (description === null) return null;
    const cleaned = cleanClipTitle(title);
    const { title: _old, ...rest } = description;
    void _old;
    const next: ClipDescription = cleaned === null ? rest : { ...description, title: cleaned };
    const temp = join(libraryDir, `.${id}.json.${process.pid}.${Date.now()}.tmp`);
    await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await rename(temp, descriptionPath(id));
    return next;
  };

  /** Removes every file of a package (video, description, edit, both edited videos and their notes, tracking, 3D scene, ball pass); false when none existed. */
  const remove = async (id: string): Promise<boolean> => {
    const gone = await Promise.all(
      [
        videoPath(id),
        descriptionPath(id),
        editPath(id),
        ...RESOLUTIONS.flatMap((resolution) => [editedPath(id, resolution), editedNotesPath(id, resolution)]),
        trackingPath(id),
        scene3dPath(id),
        ballPassPath(id),
      ].map((file) =>
        unlink(file).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false;
            throw error;
          },
        ),
      ),
    );
    return gone.some(Boolean);
  };

  /** Removes one of a clip's edited videos and its notes (the clip, its edit and the other video stay); false when there was none. */
  const removeEdited = async (id: string, resolution: Resolution): Promise<boolean> => {
    const [video] = await Promise.all(
      [editedPath(id, resolution), editedNotesPath(id, resolution)].map((file) =>
        unlink(file).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false;
            throw error;
          },
        ),
      ),
    );
    return video === true;
  };

  /**
   * Takes over what a run made in its snapshot (ticket scl-hyt.5), a folder
   * of this library's layout on the same disk: the tracking as a copy (the
   * run still reads its own), written as a hidden part file and renamed into
   * place unless `wanted` says the run ended meanwhile.
   */
  const adoptTracking = async (from: string, id: string, wanted: () => boolean): Promise<void> => {
    const part = join(libraryDir, `.${id}.tracking.run.part`);
    try {
      await copyFile(from, part);
      if (wanted()) await rename(part, trackingPath(id));
    } finally {
      await unlink(part).catch(() => undefined);
    }
  };

  /** The same for an edited video and its notes, moved here: the video first, and never beside the previous video's notes. */
  const adoptEdited = async (from: { video: string; notes: string }, id: string, resolution: Resolution): Promise<void> => {
    await rename(from.video, editedPath(id, resolution));
    await rename(from.notes, editedNotesPath(id, resolution)).catch(() => unlink(editedNotesPath(id, resolution)).catch(() => undefined));
  };

  /** Answers an edited video's notes JSON (`filename`: as an attachment), or 404 when there are none. */
  const serveNotes = async (req: IncomingMessage, res: ServerResponse, id: string, resolution: Resolution, filename: string | null): Promise<void> => {
    const text = (await readNotes(id, resolution))?.text ?? null;
    res.setHeader("cache-control", "no-store");
    if (text === null) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: `This clip's ${VIDEO_WORDS[resolution]} has no notes; render it again to write them.` }));
      return;
    }
    const body = Buffer.from(text, "utf8");
    res.statusCode = 200;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("content-length", String(body.byteLength));
    if (filename !== null) res.setHeader("content-disposition", contentDisposition(filename));
    res.end(req.method === "HEAD" ? undefined : body);
  };

  /**
   * Answers one `.zip` holding an edited video and its notes, named
   * `<base>.mp4` and `<base>.json` inside (store-only: the video is already
   * compressed), as an attachment `<base>.zip`; 404 without notes.
   */
  const serveNotesZip = async (req: IncomingMessage, res: ServerResponse, id: string, resolution: Resolution, base: string): Promise<void> => {
    const found = await readNotes(id, resolution);
    res.setHeader("cache-control", "no-store");
    if (found === null) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: `This clip's ${VIDEO_WORDS[resolution]} has no notes; render it again to write them.` }));
      return;
    }
    const { text, video } = found;
    // Opened now, so a render that renames a new video into place meanwhile does not change what this zip sends.
    const videoStream = createReadStream(editedPath(id, resolution));
    const entries: ZipEntry[] = [
      { name: `${base}.mp4`, size: video.size, modified: video.mtime, open: () => videoStream },
      { name: `${base}.json`, size: Buffer.byteLength(text, "utf8"), modified: video.mtime, open: () => Readable.from([Buffer.from(text, "utf8")]) },
    ];
    res.statusCode = 200;
    res.setHeader("content-type", "application/zip");
    res.setHeader("content-length", String(zipLength(entries)));
    res.setHeader("content-disposition", contentDisposition(`${base}.zip`));
    if (req.method === "HEAD") {
      videoStream.destroy();
      res.end();
      return;
    }
    await pipeline(Readable.from(storedZip(entries)), res).catch(() => {
      videoStream.destroy();
      if (!res.destroyed) res.destroy();
    });
  };

  /**
   * Streams a clip's `.mp4` (or, with `which` a resolution, that edited video),
   * honouring a single `Range: bytes=` request with 206 (seeking) and
   * answering 416 to an unsatisfiable one. `filename` makes it an attachment
   * (save to device) under that readable name.
   */
  const serveVideo = async (
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
    filename: string | null,
    which: "clip" | Resolution = "clip",
  ): Promise<void> => {
    const file = which === "clip" ? videoPath(id) : editedPath(id, which);
    const info = await stat(file).catch(() => null);
    if (info === null || !info.isFile()) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: which === "clip" ? "No such clip." : `This clip has no ${VIDEO_WORDS[which]}.` }));
      return;
    }
    const size = info.size;
    res.setHeader("content-type", "video/mp4");
    res.setHeader("accept-ranges", "bytes");
    res.setHeader("cache-control", "no-store");
    if (filename !== null) res.setHeader("content-disposition", contentDisposition(filename));

    let start = 0;
    let end = size - 1;
    const range = req.headers["range"];
    if (typeof range === "string" && range.trim() !== "") {
      const parsed = parseRange(range, size);
      if (parsed === null) {
        res.statusCode = 416;
        res.setHeader("content-range", `bytes */${size}`);
        res.end();
        return;
      }
      if (parsed !== "ignore") {
        [start, end] = parsed;
        res.statusCode = 206;
        res.setHeader("content-range", `bytes ${start}-${end}/${size}`);
      } else res.statusCode = 200;
    } else res.statusCode = 200;
    res.setHeader("content-length", String(size === 0 ? 0 : end - start + 1));
    if (req.method === "HEAD" || size === 0) {
      res.end();
      return;
    }
    await pipeline(createReadStream(file, { start, end }), res).catch(() => {
      // The player cancels ranges it no longer needs on every seek - not an error.
      if (!res.destroyed) res.destroy();
    });
  };

  return {
    list,
    retitle,
    remove,
    removeEdited,
    serveVideo,
    serveNotes,
    serveNotesZip,
    describe,
    readEdit,
    writeEdit,
    readScene3d,
    writeScene3d,
    updateScene3d,
    writeScene3dMoment,
    adoptTracking,
    adoptEdited,
    frame,
    videoPath,
    editPath,
    editedPath,
    editedNotesPath,
    trackingPath,
    trackingDigest,
    scene3dPath,
    ballPassPath,
    renderInputs,
    editedVideos,
  };
};

export type ClipLibrary = ReturnType<typeof createClipLibrary>;

/**
 * One `bytes=` range against a file of `size`: [start, end] inclusive, null
 * when unsatisfiable (416), "ignore" for a shape we do not serve partially
 * (multiple ranges, another unit) - the whole file is a valid answer then.
 */
const parseRange = (header: string, size: number): [number, number] | null | "ignore" => {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return "ignore";
  const [, from = "", to = ""] = match;
  if (from === "" && to === "") return "ignore";
  if (size === 0) return null;
  if (from === "") {
    const suffix = Number.parseInt(to, 10);
    if (suffix === 0) return null;
    return [Math.max(0, size - suffix), size - 1];
  }
  const start = Number.parseInt(from, 10);
  const end = to === "" ? size - 1 : Math.min(Number.parseInt(to, 10), size - 1);
  if (start >= size || end < start) return null;
  return [start, end];
};

/** `attachment` with an ASCII fallback and the exact UTF-8 name (RFC 6266). */
const contentDisposition = (filename: string): string => {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
};

/**
 * A readable, filesystem-safe base name (no extension) from one the app
 * proposed, or null: path separators, control characters and reserved
 * punctuation are dropped, and a trailing `.mp4` / `.zip` / `.json` goes.
 */
export const safeDownloadBase = (value: string | null): string | null => {
  if (value === null) return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.(mp4|zip|json)$/i, "")
    .slice(0, 120)
    .trim();
  return cleaned === "" || cleaned.startsWith(".") ? null : cleaned;
};

/** A readable, filesystem-safe download name the app proposed, or null; it always ends in `.mp4`. */
export const safeDownloadName = (value: string | null): string | null => {
  const base = safeDownloadBase(value);
  return base === null ? null : `${base}.mp4`;
};
