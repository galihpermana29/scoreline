/**
 * The clip recorder (epic scl-lvy, ADR 0001 "capture clip media on the
 * server"): the self-hosted adapter keeps a rolling buffer of every media
 * segment it relays through /mp for a recording session, and on a Record
 * press turns the trailing 40 seconds of the stream that was on screen into a
 * Clip package - an .mp4 (ffmpeg stream copy, no re-encode) plus a .json
 * description - in the Clip library, a host folder outside Docker.
 *
 * Self-hosted only. The Cloudflare worker twin of the media worker is not
 * wired to this module and never will be (LAN-only deployment from
 * 2026-12-19).
 *
 * Shape of the capture:
 * - The app mints a recording session id per player mount and carries it on
 *   the proxied player URL (`rec=`); the injected script routes media through
 *   /mp with `r=<session>` once it has seen the first playlist.
 * - /mp tags every playlist it rewrites with the session: each segment line
 *   gets `r` (session), `k` (stream identity - the playlist's own name, so a
 *   server chip switch inside one mount lands in a separate partition), `q`
 *   (media sequence) and `d` (EXTINF duration). Discontinuities are recorded
 *   from the playlist text.
 * - When a tagged segment's bytes have streamed through to the player, the
 *   recorder writes them to `<work dir>/<session>/<stream>/<seq>.ts` - keyed
 *   by sequence, so a re-request never duplicates a segment.
 *
 * Buffer: files on disk, ~180 s per session (the clip plus the playhead's lag
 * behind the live edge), idle sessions deleted after a few minutes, the work
 * dir emptied at start-up (orphans of a previous process).
 */

import { mkdir, rm, rename, writeFile, readdir, statfs, unlink } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

/** How much media a session keeps, by arrival time. */
const RETAIN_MS = 180_000;
/** A session with no new segment for this long has its buffer deleted. */
const IDLE_MS = 5 * 60_000;
/** The clip length the viewer asked for: the 40 seconds before the press. */
const CLIP_SECONDS = 40;
/** Under this much contiguous media, Record refuses instead of saving a stub. */
const MIN_CLIP_SECONDS = 10;
const FFMPEG_TIMEOUT_MS = 60_000;

const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;

export const isSessionId = (value: string | null): value is string => value !== null && SESSION_ID.test(value);

export type RecorderConfig = {
  /** Where the rolling buffers live (working files, never kept). */
  workDir: string;
  /** The Clip library: where packages are kept until deleted by hand. */
  libraryDir: string;
  /** Record refuses with storage-full when the library disk has less free. */
  minFreeBytes: number;
  ffmpeg: string;
  ffprobe: string;
};

export const recorderConfigFrom = (env: Record<string, string | undefined>, repoRoot: string): RecorderConfig => {
  const minFreeMb = Number.parseFloat((env["SCORELINE_CLIP_MIN_FREE_MB"] ?? "").trim());
  return {
    workDir: (env["SCORELINE_RECORDER_DIR"] ?? "").trim() || join(tmpdir(), "scoreline-recorder"),
    libraryDir: (env["SCORELINE_CLIP_LIBRARY"] ?? "").trim() || join(repoRoot, "clips"),
    minFreeBytes: Number.isFinite(minFreeMb) && minFreeMb >= 0 ? minFreeMb * 1024 * 1024 : 2048 * 1024 * 1024,
    ffmpeg: (env["SCORELINE_FFMPEG"] ?? "").trim() || "ffmpeg",
    ffprobe: (env["SCORELINE_FFPROBE"] ?? "").trim() || "ffprobe",
  };
};

/**
 * The stream identity of a playlist: the channel's own name in its path,
 * stable across the rotating token path and query. Two generations measured
 * 2026-12-19: `.../super/3x_877068.m3u8` (the name is the file) and
 * `.../hedy/sx_1036788/index.m3u8` (the name is the folder, the file is a
 * generic `index`). The nearest path part shaped `<letters>_<digits>` wins;
 * else the file stem, else the folder before a generic file name.
 */
export const streamKeyOf = (playlistUrl: string): string => {
  const clean = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  try {
    const parts = new URL(playlistUrl).pathname
      .split("/")
      .filter((part) => part !== "")
      .map((part) => part.replace(/\.[A-Za-z0-9]+$/, ""));
    const named = [...parts].reverse().find((part) => /^[A-Za-z0-9]+_\d{3,}$/.test(part));
    if (named !== undefined) return clean(named);
    const stem = parts[parts.length - 1] ?? "";
    const generic = /^(index|playlist|chunklist|master|prog_index|mono|stream|live)$/i.test(stem);
    const key = clean(generic ? `${parts[parts.length - 2] ?? ""}_${stem}` : stem);
    return key === "" || key === "_" ? "stream" : key;
  } catch {
    return "stream";
  }
};

/** What one tagged segment line carries back on its /mp request. */
export type SegmentTag = { session: string; stream: string; sequence: number; duration: number };

export const segmentTagFrom = (params: URLSearchParams): SegmentTag | null => {
  const session = params.get("r");
  const stream = params.get("k");
  const sequence = Number.parseInt(params.get("q") ?? "", 10);
  const duration = Number.parseFloat(params.get("d") ?? "");
  if (!isSessionId(session) || stream === null || !/^[A-Za-z0-9_-]{1,80}$/.test(stream)) return null;
  if (!Number.isSafeInteger(sequence) || sequence < 0 || !(duration > 0 && duration < 60)) return null;
  return { session, stream, sequence, duration };
};

type Segment = { sequence: number; duration: number; arrivedAt: number; file: string };

type StreamBuffer = {
  key: string;
  dir: string;
  segments: Map<number, Segment>;
  /** Sequences that follow an EXT-X-DISCONTINUITY: a clip never reaches back across one. */
  discontinuities: Set<number>;
  lastArrival: number;
};

type Session = {
  id: string;
  dir: string;
  streams: Map<string, StreamBuffer>;
  lastActivity: number;
  /** The stream whose segment arrived last - the one on screen. */
  current: string | null;
};

/** The match context the app knows at the press; the server knows the media. */
export type ClipRequest = {
  session: string;
  /** Seconds the on-screen playhead trailed the newest buffered media, or null when not measurable. */
  playheadLag: number | null;
  match: {
    id: string;
    sport: string;
    sportId: number | null;
    home: string;
    away: string;
    titleOnly: boolean;
    competition: { id: string; name: string };
    status: string | null;
    minute: string | null;
    score: { home: number; away: number } | null;
  };
  /** The source's stream list for this match, so the captured stream can be named. */
  channels: { streamId: number; name: string }[];
  /** The channel the app last switched to, if any (null = their default). */
  activeStreamId: number | null;
  source: "source" | "tim";
  /** The channel's display name when the app knows it directly (a tim channel has no stream id). */
  channelLabel: string | null;
};

/**
 * A Clip package's description, `<id>.json` (docs/clip-package-format.md).
 * Recorded by the recorder below, or imported from a file (server/clip-import.ts,
 * ticket scl-7rb.23): an import carries `import`, its channel source is
 * `"import"`, and its `clip` has no stream sequences.
 */
export type ClipDescription = {
  id: string;
  createdAt: string;
  video: string;
  /** The person's own name for the clip (ticket scl-7rb.23); absent until they give one. */
  title?: string;
  match: ClipRequest["match"] & {
    /** The match date the person typed for an import, `YYYY-MM-DD`. */
    date?: string | null;
  };
  /** Present on an imported clip: the file it came from and what the server did to it. */
  import?: {
    originalName: string;
    originalCodec: string | null;
    transcoded: boolean;
    /** Why it was converted (empty when it was copied as it is). */
    reasons: string[];
    /** True when the file carried its own creation time (clip.startAt is it); false: the upload time. */
    createdFromFile: boolean;
    /** An HDR source (HLG / PQ): whether it was tone-mapped to SDR, or only converted to BT.709 as it is. */
    hdr: { transfer: string; toneMapped: boolean } | null;
  };
  channel: {
    source: "source" | "tim" | "import";
    label: string | null;
    streamId: number | null;
    streamIdentity: string;
  };
  quality: {
    width: number | null;
    height: number | null;
    fps: number | null;
    videoCodec: string | null;
    audioCodec: string | null;
  };
  clip: {
    startAt: string;
    endAt: string;
    durationSeconds: number;
    /** The rest is the recorder's own record of the capture; an import has none of it. */
    requestedSeconds?: number;
    endRule?: "on-screen" | "newest-received";
    playheadLagSeconds?: number | null;
    firstSequence?: number;
    lastSequence?: number;
    segments?: number;
  };
  sizeBytes: number;
};

export type ClipOutcome =
  | { kind: "saved"; description: ClipDescription }
  | { kind: "not-enough-buffered"; availableSeconds: number }
  | { kind: "storage-full"; freeBytes: number }
  | { kind: "no-session" }
  | { kind: "failed"; message: string };

/**
 * Spawns a child process (ffmpeg, ffprobe) and collects its output; stdout
 * stays binary so a caller can take image bytes from it. Killed after
 * `timeoutMs`. `input`, when given, is written to its stdin (raw frames for
 * a PNG encode). Shared with the Clip library's frame route and the render.
 */
export const runProcess = (
  command: string,
  args: readonly string[],
  timeoutMs = FFMPEG_TIMEOUT_MS,
  input: Buffer | null = null,
): Promise<{ code: number; stdout: Buffer; stderr: string }> =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"] });
    if (input !== null && child.stdin !== null) {
      // A child that exits early closes its stdin; the exit code tells the story.
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
    }
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: Buffer.concat(stdout), stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(stdout), stderr });
    });
  });

const run = async (command: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
  const result = await runProcess(command, args);
  return { ...result, stdout: result.stdout.toString() };
};

const pad = (value: number): string => String(value).padStart(2, "0");

/** `20261219-013210-4425161-a1b2` - sortable, filesystem-safe, unique. */
export const packageId = (at: Date, matchId: string): string => {
  const stamp = `${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}-${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}`;
  const safeMatch = matchId.replace(/[^A-Za-z0-9]/g, "").slice(0, 24) || "match";
  return `${stamp}-${safeMatch}-${randomBytes(2).toString("hex")}`;
};

export const parseRate = (rate: unknown): number | null => {
  if (typeof rate !== "string") return null;
  const [num, den] = rate.split("/").map(Number);
  if (num === undefined || !Number.isFinite(num) || num <= 0) return null;
  const fps = den !== undefined && den > 0 ? num / den : num;
  return Math.round(fps * 100) / 100;
};

export const createRecorder = (config: RecorderConfig) => {
  const sessions = new Map<string, Session>();

  const dropSession = async (id: string): Promise<void> => {
    const session = sessions.get(id);
    sessions.delete(id);
    if (session !== undefined) await rm(session.dir, { recursive: true, force: true }).catch(() => undefined);
  };

  /** Start-up: the work dir holds only orphans of a previous process. */
  const start = async (): Promise<void> => {
    await mkdir(config.workDir, { recursive: true });
    for (const entry of await readdir(config.workDir).catch(() => [] as string[])) {
      await rm(join(config.workDir, entry), { recursive: true, force: true }).catch(() => undefined);
    }
    await mkdir(config.libraryDir, { recursive: true });
    const sweep = setInterval(() => {
      const now = Date.now();
      for (const session of [...sessions.values()]) {
        if (now - session.lastActivity > IDLE_MS) void dropSession(session.id);
      }
    }, 60_000);
    sweep.unref();
  };

  const sessionFor = (id: string): Session => {
    let session = sessions.get(id);
    if (session === undefined) {
      session = { id, dir: join(config.workDir, id), streams: new Map(), lastActivity: Date.now(), current: null };
      sessions.set(id, session);
    }
    return session;
  };

  const streamFor = (session: Session, key: string): StreamBuffer => {
    let stream = session.streams.get(key);
    if (stream === undefined) {
      stream = { key, dir: join(session.dir, key), segments: new Map(), discontinuities: new Set(), lastArrival: 0 };
      session.streams.set(key, stream);
    }
    return stream;
  };

  /** A tagged playlist passed through /mp: remember where the stream breaks. */
  const notePlaylist = (sessionId: string, streamKey: string, discontinuities: readonly number[]): void => {
    const session = sessionFor(sessionId);
    session.lastActivity = Date.now();
    const stream = streamFor(session, streamKey);
    for (const sequence of discontinuities) stream.discontinuities.add(sequence);
  };

  /** Drops what fell out of the retention window, across every stream of the session. */
  const prune = async (session: Session): Promise<void> => {
    const newest = Math.max(0, ...[...session.streams.values()].map((stream) => stream.lastArrival));
    for (const stream of [...session.streams.values()]) {
      for (const segment of [...stream.segments.values()]) {
        if (segment.arrivedAt < newest - RETAIN_MS) {
          stream.segments.delete(segment.sequence);
          await unlink(segment.file).catch(() => undefined);
        }
      }
      if (stream.segments.size === 0 && stream.key !== session.current) {
        session.streams.delete(stream.key);
        await rm(stream.dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    for (const stream of session.streams.values()) {
      const oldest = Math.min(...[...stream.segments.keys()]);
      for (const sequence of [...stream.discontinuities]) if (sequence < oldest - 50) stream.discontinuities.delete(sequence);
    }
  };

  /** A tagged segment finished streaming to the player: keep its bytes. */
  const noteSegment = async (tag: SegmentTag, bytes: Uint8Array): Promise<void> => {
    // MPEG-TS starts with the 0x47 sync byte; anything else (an error page,
    // a disguised payload we cannot cut) is not buffered.
    if (bytes.byteLength < 188 || bytes[0] !== 0x47) return;
    const session = sessionFor(tag.session);
    const stream = streamFor(session, tag.stream);
    const now = Date.now();
    session.lastActivity = now;
    session.current = tag.stream;
    stream.lastArrival = now;
    if (stream.segments.has(tag.sequence)) return;
    const file = join(stream.dir, `${tag.sequence}.ts`);
    stream.segments.set(tag.sequence, { sequence: tag.sequence, duration: tag.duration, arrivedAt: now, file });
    try {
      await mkdir(stream.dir, { recursive: true });
      await writeFile(`${file}.part`, bytes);
      await rename(`${file}.part`, file);
    } catch {
      stream.segments.delete(tag.sequence);
      return;
    }
    await prune(session);
  };

  /**
   * The contiguous run of the current stream ending at its newest segment,
   * newest first: it stops at a missing sequence or a discontinuity, so a
   * clip never spans a gap.
   */
  const contiguousRun = (stream: StreamBuffer): Segment[] => {
    const ordered = [...stream.segments.values()].sort((a, b) => b.sequence - a.sequence);
    const run: Segment[] = [];
    for (const segment of ordered) {
      const later = run[run.length - 1];
      if (later !== undefined) {
        if (segment.sequence !== later.sequence - 1) break;
        if (stream.discontinuities.has(later.sequence)) break;
      }
      run.push(segment);
    }
    return run;
  };

  const makeClip = async (request: ClipRequest): Promise<ClipOutcome> => {
    const pressedAt = Date.now();
    const session = sessions.get(request.session);
    if (session === undefined || session.current === null) return { kind: "no-session" };
    const stream = session.streams.get(session.current);
    if (stream === undefined) return { kind: "no-session" };

    const chain = contiguousRun(stream);
    const total = chain.reduce((sum, segment) => sum + segment.duration, 0);
    const measured = request.playheadLag !== null && Number.isFinite(request.playheadLag) && request.playheadLag >= 0;
    const lag = measured ? Math.min(request.playheadLag as number, total) : 0;
    const endRule = measured ? "on-screen" : "newest-received";

    // Offsets are seconds before the newest captured media's end. Keep every
    // segment overlapping (lag, lag + 40]; the oldest one's start is the
    // snapped clip start (a segment boundary - where a keyframe sits).
    const picked: Segment[] = [];
    let endOffset = 0;
    let startOffset = lag;
    for (const segment of chain) {
      const segmentEnd = endOffset;
      const segmentStart = endOffset + segment.duration;
      endOffset = segmentStart;
      if (segmentStart <= lag) continue;
      if (segmentEnd >= lag + CLIP_SECONDS) break;
      picked.push(segment);
      startOffset = segmentStart;
    }
    const newestPicked = picked[0];
    const available = startOffset - lag;
    if (newestPicked === undefined || available < MIN_CLIP_SECONDS) {
      return { kind: "not-enough-buffered", availableSeconds: Math.max(0, Math.round(available * 10) / 10) };
    }

    try {
      const disk = await statfs(config.libraryDir);
      const freeBytes = Number(disk.bavail) * Number(disk.bsize);
      if (freeBytes < config.minFreeBytes) return { kind: "storage-full", freeBytes };
    } catch (error) {
      return { kind: "failed", message: `The clip library is not reachable: ${error instanceof Error ? error.message : String(error)}` };
    }

    const chronological = [...picked].reverse();
    const at = new Date(pressedAt);
    const id = packageId(at, request.match.id);
    const videoName = `${id}.mp4`;
    const videoPath = join(config.libraryDir, videoName);
    const partPath = join(config.libraryDir, `.${id}.part.mp4`);
    const seconds = Math.round(available * 1000) / 1000;
    const remux = await run(config.ffmpeg, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      `concat:${chronological.map((segment) => segment.file).join("|")}`,
      "-map",
      "0:v:0?",
      "-map",
      "0:a:0?",
      "-c",
      "copy",
      "-t",
      String(seconds),
      "-avoid_negative_ts",
      "make_zero",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      partPath,
    ]);
    if (remux.code !== 0) {
      await unlink(partPath).catch(() => undefined);
      return { kind: "failed", message: `ffmpeg failed: ${remux.stderr.trim().slice(0, 300) || `exit ${remux.code}`}` };
    }

    const probe = await run(config.ffprobe, [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name,width,height,avg_frame_rate:format=duration,size",
      "-of",
      "json",
      partPath,
    ]);
    type ProbeStream = { codec_type?: string; codec_name?: string; width?: number; height?: number; avg_frame_rate?: string };
    let probed: { streams?: ProbeStream[]; format?: { duration?: string; size?: string } } = {};
    try {
      probed = JSON.parse(probe.stdout) as typeof probed;
    } catch {
      /* quality stays unknown */
    }
    const video = probed.streams?.find((entry) => entry.codec_type === "video");
    const audio = probed.streams?.find((entry) => entry.codec_type === "audio");
    const duration = Number.parseFloat(probed.format?.duration ?? "") || seconds;
    const sizeBytes = Number.parseInt(probed.format?.size ?? "", 10) || 0;

    const streamIdMatch = /(\d+)$/.exec(stream.key);
    const capturedStreamId = streamIdMatch?.[1] !== undefined ? Number.parseInt(streamIdMatch[1], 10) : null;
    const channel =
      request.channels.find((entry) => entry.streamId === capturedStreamId) ??
      (request.activeStreamId !== null ? request.channels.find((entry) => entry.streamId === request.activeStreamId) : undefined);

    // Wall clock: the on-screen rule ends at the press (what was on screen
    // then); the fallback ends when the newest picked segment arrived.
    const endAtMs = measured ? pressedAt : newestPicked.arrivedAt;
    const description: ClipDescription = {
      id,
      createdAt: at.toISOString(),
      video: videoName,
      match: request.match,
      channel: {
        source: request.source,
        label: channel?.name ?? request.channelLabel,
        // A tim channel has no source stream id; its identity is the label.
        streamId: request.source === "tim" ? null : (channel?.streamId ?? capturedStreamId),
        streamIdentity: stream.key,
      },
      quality: {
        width: video?.width ?? null,
        height: video?.height ?? null,
        fps: parseRate(video?.avg_frame_rate),
        videoCodec: video?.codec_name ?? null,
        audioCodec: audio?.codec_name ?? null,
      },
      clip: {
        startAt: new Date(endAtMs - duration * 1000).toISOString(),
        endAt: new Date(endAtMs).toISOString(),
        durationSeconds: Math.round(duration * 100) / 100,
        requestedSeconds: CLIP_SECONDS,
        endRule,
        playheadLagSeconds: measured ? Math.round((request.playheadLag as number) * 100) / 100 : null,
        firstSequence: chronological[0]?.sequence ?? newestPicked.sequence,
        lastSequence: newestPicked.sequence,
        segments: chronological.length,
      },
      sizeBytes,
    };
    try {
      await rename(partPath, videoPath);
      await writeFile(join(config.libraryDir, `${id}.json`), `${JSON.stringify(description, null, 2)}\n`);
    } catch (error) {
      await unlink(partPath).catch(() => undefined);
      await unlink(videoPath).catch(() => undefined);
      return { kind: "failed", message: `Saving the clip failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    return { kind: "saved", description };
  };

  return { start, notePlaylist, noteSegment, makeClip };
};

export type Recorder = ReturnType<typeof createRecorder>;

/** The /mp hooks the media worker calls; absent everywhere but the self-hosted adapter. */
export type CaptureHooks = Pick<Recorder, "notePlaylist" | "noteSegment">;
