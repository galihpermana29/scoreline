/**
 * Turns an uploaded video file into a Clip package (ticket scl-7rb.23): runs
 * in a job process (server/job-worker.ts, at the job niceness) once the
 * upload is complete. The upload side is server/clip-import.ts.
 *
 * - ffprobe reads the file. No video stream, or longer than the import
 *   limit: refused with a message the Clips screen shows.
 * - H.264 (8-bit 4:2:0, limited range, SDR), constant frame rate, no
 *   rotation, with AAC or no audio: stream-copied into the package `.mp4`
 *   (faststart) - the video bytes stay exactly the file's.
 * - Anything else is transcoded to H.264 (libx264 crf 18, the file's own
 *   size and nominal frame rate, constant) + AAC: phone rotation is applied
 *   (ffmpeg's autorotate), variable frame rate becomes constant at the
 *   nominal rate (Track and the editor's frame steps assume it), and the
 *   picture is converted to and tagged BT.709 for HD (BT.601 under 720
 *   lines) - the matrix the renderer reads (server/clip-render.ts). An HDR
 *   source (HLG or PQ, an iPhone's default) is tone-mapped to SDR when
 *   ffmpeg has zscale; without it, its matrix is still converted and the
 *   description says it was not tone-mapped.
 * - The package is written like the recorder's: the `.mp4` renamed into
 *   place from a hidden part file, then the `.json` (the library lists a
 *   package only once both exist).
 */

import { spawn } from "node:child_process";
import { rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IMPORT_MAX_SECONDS, type ImportMatchInfo } from "../shared/clip-package.js";
import { packageId, parseRate, runProcess, type ClipDescription } from "./recorder.js";

export type ImportConfig = { ffmpeg: string; ffprobe: string; libraryDir: string };

/** What the job process is asked to do with one finished upload. */
export type ImportRequestBody = {
  /** The uploaded file. */
  file: string;
  originalName: string;
  /** When the upload finished (ISO), the fallback for the clip's own time. */
  uploadedAt: string;
  info: ImportMatchInfo;
};

export type ImportControl = { cancelled: boolean };

type ProbeStream = {
  index: number;
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  color_range?: string;
  color_space?: string;
  color_transfer?: string;
  color_primaries?: string;
  disposition?: { attached_pic?: number };
  tags?: Record<string, string>;
  side_data_list?: { side_data_type?: string; rotation?: number }[];
};

export type ProbedFile = {
  streams: ProbeStream[];
  format: { format_name?: string; duration?: string; size?: string; tags?: Record<string, string> };
};

const run = async (command: string, args: readonly string[], timeoutMs = 120_000) => {
  const result = await runProcess(command, args, timeoutMs);
  return { ...result, stdout: result.stdout.toString() };
};

/** ffprobe's view of a file; throws with a message for a person when it is not a readable video. */
export const probeFile = async (ffprobe: string, file: string): Promise<ProbedFile> => {
  const probe = await run(ffprobe, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]);
  let parsed: Partial<ProbedFile> = {};
  try {
    parsed = JSON.parse(probe.stdout) as Partial<ProbedFile>;
  } catch {
    /* handled below */
  }
  if (probe.code !== 0 || !Array.isArray(parsed.streams)) {
    throw new Error("This file is not a video the server can read.");
  }
  return { streams: parsed.streams, format: parsed.format ?? {} };
};

/** The picture stream: the first video stream that is not cover art. */
export const videoStreamOf = (probe: ProbedFile): ProbeStream | null =>
  probe.streams.find((stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1) ?? null;

const audioStreamOf = (probe: ProbedFile): ProbeStream | null => probe.streams.find((stream) => stream.codec_type === "audio") ?? null;

/** The rotation a player applies (degrees, 0 when none): the display matrix, or the old `rotate` tag. */
export const rotationOf = (stream: ProbeStream): number => {
  const matrix = stream.side_data_list?.find((entry) => typeof entry.rotation === "number");
  const raw = matrix?.rotation ?? Number.parseFloat(stream.tags?.["rotate"] ?? "0");
  const degrees = Number.isFinite(raw) ? Math.round(raw) % 360 : 0;
  return degrees === 0 ? 0 : degrees;
};

const ratio = (value: string | undefined): number | null => {
  if (value === undefined) return null;
  const [num, den] = value.split("/").map(Number);
  if (num === undefined || !Number.isFinite(num) || num <= 0) return null;
  const rate = den !== undefined && Number.isFinite(den) && den > 0 ? num / den : num;
  return rate > 0 ? rate : null;
};

/** Broadcast and phone rates, with their exact rational form. */
const STANDARD_RATES: { fps: number; rational: string }[] = [
  { fps: 24000 / 1001, rational: "24000/1001" },
  { fps: 24, rational: "24" },
  { fps: 25, rational: "25" },
  { fps: 30000 / 1001, rational: "30000/1001" },
  { fps: 30, rational: "30" },
  { fps: 48, rational: "48" },
  { fps: 50, rational: "50" },
  { fps: 60000 / 1001, rational: "60000/1001" },
  { fps: 60, rational: "60" },
  { fps: 100, rational: "100" },
  { fps: 120000 / 1001, rational: "120000/1001" },
  { fps: 120, rational: "120" },
];

/**
 * The rate a constant-rate copy should play at: the stream's own nominal
 * rate (`r_frame_rate`, unless it is a container's timebase guess above
 * 120), else its average, snapped to the nearest standard rate within 1.5%.
 */
export const nominalRate = (stream: ProbeStream): { fps: number; rational: string } => {
  const r = ratio(stream.r_frame_rate);
  const avg = ratio(stream.avg_frame_rate);
  const pick = r !== null && r <= 121 ? r : (avg ?? r ?? 30);
  const nearest = STANDARD_RATES.reduce((best, rate) => (Math.abs(rate.fps - pick) < Math.abs(best.fps - pick) ? rate : best));
  if (Math.abs(nearest.fps - pick) / pick <= 0.015) return nearest;
  const clamped = Math.min(120, Math.max(1, pick));
  const rounded = Math.round(clamped * 1000) / 1000;
  return { fps: rounded, rational: String(rounded) };
};

/**
 * Whether the picture's frames sit at a constant rate: the container's
 * nominal and average rates agree within 0.5%, and the first frames'
 * timestamps (sorted - B-frames arrive out of order) step evenly.
 */
export const isConstantRate = async (ffprobe: string, file: string, stream: ProbeStream): Promise<boolean> => {
  const r = ratio(stream.r_frame_rate);
  const avg = ratio(stream.avg_frame_rate);
  if (r === null || avg === null || Math.abs(r - avg) / r > 0.005) return false;
  const packets = await run(ffprobe, [
    "-v", "error", "-select_streams", String(stream.index), "-read_intervals", "%+30",
    "-show_entries", "packet=pts_time", "-of", "csv=p=0", file,
  ]);
  if (packets.code !== 0) return false;
  const times = packets.stdout
    .split("\n")
    .map((line) => Number.parseFloat(line))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  if (times.length < 3) return true;
  const frame = 1 / r;
  for (let index = 1; index < times.length; index += 1) {
    const step = (times[index] ?? 0) - (times[index - 1] ?? 0);
    if (Math.abs(step - frame) > frame * 0.25) return false;
  }
  return true;
};

const HDR_TRANSFERS = new Set(["arib-std-b67", "smpte2084"]);

/** What the import does with a file, and why. */
export type ImportPlan = {
  copy: boolean;
  /** Why it is transcoded (empty for a copy). */
  reasons: string[];
  rate: { fps: number; rational: string };
  /** The picture size after rotation. */
  height: number;
  /** BT.709 for HD, BT.601 under 720 lines: the matrix the stored file is converted to and tagged with. */
  matrix: "bt709" | "bt601";
  /** The source's own matrix, as ffmpeg's scale filter names it. */
  sourceMatrix: "bt709" | "bt601" | "bt2020";
  sourceRange: "tv" | "full";
  hdr: string | null;
  copyAudio: boolean;
  hasAudio: boolean;
};

/** The plan for one probed file (pure; `constantRate` measured by {@link isConstantRate}). */
export const planImport = (probe: ProbedFile, video: ProbeStream, constantRate: boolean): ImportPlan => {
  const audio = audioStreamOf(probe);
  const rotation = rotationOf(video);
  const turned = Math.abs(rotation) === 90 || Math.abs(rotation) === 270;
  const height = (turned ? video.width : video.height) ?? 0;
  const hdr = video.color_transfer !== undefined && HDR_TRANSFERS.has(video.color_transfer) ? video.color_transfer : null;
  const space = video.color_space ?? "";
  const sourceMatrix = space.startsWith("bt2020") ? "bt2020" : space === "bt709" ? "bt709" : space === "smpte170m" || space === "bt470bg" ? "bt601" : height >= 720 ? "bt709" : "bt601";
  const sourceRange = video.color_range === "pc" || video.pix_fmt?.startsWith("yuvj") === true ? "full" : "tv";
  const reasons: string[] = [];
  if (video.codec_name !== "h264") reasons.push(`${(video.codec_name ?? "unknown").toUpperCase()} video`);
  else if (video.pix_fmt !== "yuv420p") reasons.push(`${video.pix_fmt ?? "unknown"} pixels`);
  if (sourceRange === "full" && !reasons.some((reason) => reason.endsWith("pixels"))) reasons.push("full-range pixels");
  if (hdr !== null) reasons.push(`HDR (${hdr === "arib-std-b67" ? "HLG" : "PQ"})`);
  if (sourceMatrix === "bt2020" && hdr === null) reasons.push("BT.2020 colour");
  if (rotation !== 0) reasons.push(`rotated ${rotation}°`);
  if (!constantRate) reasons.push("variable frame rate");
  if (audio !== null && audio.codec_name !== "aac") reasons.push(`${(audio.codec_name ?? "unknown").toUpperCase()} audio`);
  return {
    copy: reasons.length === 0,
    reasons,
    rate: nominalRate(video),
    height,
    matrix: height >= 720 ? "bt709" : "bt601",
    sourceMatrix,
    sourceRange,
    hdr,
    copyAudio: audio?.codec_name === "aac",
    hasAudio: audio !== null,
  };
};

const COLOUR_TAGS = {
  bt709: ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"],
  bt601: ["-colorspace", "smpte170m", "-color_primaries", "smpte170m", "-color_trc", "smpte170m", "-color_range", "tv"],
} as const;

let zscaleKnown: Promise<boolean> | null = null;
/** Whether this ffmpeg has the zscale filter (libzimg), which the HDR tone-map needs. */
const hasZscale = (ffmpeg: string): Promise<boolean> => {
  zscaleKnown ??= run(ffmpeg, ["-hide_banner", "-filters"]).then((result) => /\bzscale\b/.test(result.stdout), () => false);
  return zscaleKnown;
};

/** The video filter chain of a transcode: tone-map (HDR with zscale), even size, the target matrix, 8-bit 4:2:0. */
export const videoFilters = (plan: ImportPlan, zscale: boolean): { chain: string; toneMapped: boolean } => {
  const parts: string[] = [];
  let sourceMatrix: string = plan.sourceMatrix;
  let sourceRange: string = plan.sourceRange;
  let toneMapped = false;
  if (plan.hdr !== null && zscale) {
    parts.push(
      "zscale=t=linear:npl=100",
      "format=gbrpf32le",
      "zscale=p=bt709",
      "tonemap=tonemap=hable:desat=0",
      `zscale=t=${plan.matrix === "bt709" ? "bt709" : "smpte170m"}:m=${plan.matrix === "bt709" ? "bt709" : "smpte170m"}:r=tv`,
      "format=yuv420p",
    );
    sourceMatrix = plan.matrix;
    sourceRange = "tv";
    toneMapped = true;
  }
  const tag = plan.matrix === "bt709" ? "bt709" : "smpte170m";
  parts.push(
    `scale=trunc(iw/2)*2:trunc(ih/2)*2:in_color_matrix=${sourceMatrix}:out_color_matrix=${plan.matrix}:in_range=${sourceRange}:out_range=tv`,
    "format=yuv420p",
    // The frames carry the tags too, so the encoder writes all of them (not only the matrix).
    `setparams=color_primaries=${tag}:color_trc=${tag}:colorspace=${tag}:range=tv`,
  );
  return { chain: parts.join(","), toneMapped };
};

/** Runs ffmpeg with `-progress`, reporting 0..1 of `duration`, killed when the import is cancelled. */
const runFfmpeg = (ffmpeg: string, args: string[], duration: number, control: ImportControl, onProgress: (value: number) => void): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostats", "-y", "-progress", "pipe:1", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let pending = "";
    child.stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        const match = /^out_time_us=(\d+)/.exec(line);
        if (match !== null && duration > 0) onProgress(Math.min(1, Number.parseInt(match[1] ?? "0", 10) / 1e6 / duration));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-4000);
    });
    const watch = setInterval(() => {
      if (control.cancelled) child.kill("SIGKILL");
    }, 200);
    child.on("error", (error) => {
      clearInterval(watch);
      reject(error);
    });
    child.on("close", (code) => {
      clearInterval(watch);
      if (control.cancelled) reject(new Error("cancelled"));
      else if (code === 0) resolve();
      else reject(new Error(`ffmpeg could not convert the video: ${stderr.trim().split("\n").slice(-3).join(" ") || `exit ${code}`}`));
    });
  });

/** A file's own creation time, when it carries a believable one (phones write it; 1904/1970 zero dates are ignored). */
export const fileCreationTime = (probe: ProbedFile, video: ProbeStream | null): Date | null => {
  const tags = probe.format.tags ?? {};
  const candidates = [tags["com.apple.quicktime.creationdate"], tags["creation_time"], video?.tags?.["creation_time"]];
  for (const value of candidates) {
    if (value === undefined) continue;
    const at = new Date(value);
    if (!Number.isNaN(at.getTime()) && at.getUTCFullYear() >= 1990 && at.getTime() <= Date.now() + 86_400_000) return at;
  }
  return null;
};

/** The feed's sport ids for the sports the import form offers (CLAUDE.md "feed sport ids"). */
const SPORT_IDS: Record<string, number> = {
  football: 1,
  basketball: 2,
  tennis: 3,
  baseball: 4,
  cricket: 6,
  motorsport: 7,
  rugby: 8,
  "american football": 9,
  "ice hockey": 11,
  badminton: 12,
  volleyball: 13,
  handball: 16,
};

/** The match block of an imported clip, from what the person typed. */
export const importedMatch = (info: ImportMatchInfo): ClipDescription["match"] => {
  const sport = info.sport ?? "Football";
  const home = info.home ?? info.away ?? "";
  const away = info.home !== null ? (info.away ?? "") : "";
  return {
    id: "import",
    sport,
    sportId: SPORT_IDS[sport.toLowerCase()] ?? null,
    home,
    away,
    // One name and no opponent reads as a single title (a race, a card), like the feed's title-only rows.
    titleOnly: away === "",
    competition: { id: "", name: info.competition ?? "" },
    status: null,
    minute: null,
    score: null,
    date: info.date,
  };
};

/**
 * Converts (or copies) the upload into a new Clip package and returns its
 * description. Throws with a message for a person; nothing of the package
 * stays behind on failure or cancel.
 */
export const runImport = async (
  config: ImportConfig,
  request: ImportRequestBody,
  control: ImportControl,
  onProgress: (value: number, stage: string) => void,
): Promise<ClipDescription> => {
  onProgress(0, "reading the video");
  const probe = await probeFile(config.ffprobe, request.file);
  const video = videoStreamOf(probe);
  if (video === null || !(video.width! > 0) || !(video.height! > 0)) throw new Error("This file has no video the server can read.");
  const duration = Number.parseFloat(probe.format.duration ?? "");
  if (!(duration > 0)) throw new Error("This video has no length the server can read.");
  if (duration > IMPORT_MAX_SECONDS + 1) {
    throw new Error(`This video is ${Math.round(duration / 60)} minutes long; imports are clips of up to ${IMPORT_MAX_SECONDS / 60} minutes.`);
  }
  const constantRate = await isConstantRate(config.ffprobe, request.file, video);
  const plan = planImport(probe, video, constantRate);
  if (control.cancelled) throw new Error("cancelled");

  const now = new Date();
  const id = packageId(now, "import");
  const part = join(config.libraryDir, `.${id}.part.mp4`);
  const final = join(config.libraryDir, `${id}.mp4`);
  let toneMapped = false;
  try {
    const common = ["-map", `0:${video.index}`, "-map", "0:a:0?", "-dn", "-sn", "-max_muxing_queue_size", "1024"];
    if (plan.copy) {
      onProgress(0, "copying");
      await runFfmpeg(config.ffmpeg, ["-i", request.file, ...common, "-c", "copy", "-movflags", "+faststart", "-f", "mp4", part], duration, control, (value) => onProgress(value, "copying"));
    } else {
      const filters = videoFilters(plan, plan.hdr !== null && (await hasZscale(config.ffmpeg)));
      toneMapped = filters.toneMapped;
      onProgress(0, "converting");
      await runFfmpeg(
        config.ffmpeg,
        [
          "-i", request.file, ...common,
          "-vf", filters.chain,
          "-fps_mode", "cfr", "-r", plan.rate.rational,
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
          ...COLOUR_TAGS[plan.matrix],
          ...(plan.copyAudio ? ["-c:a", "copy"] : ["-c:a", "aac", "-b:a", "192k"]),
          "-movflags", "+faststart", "-f", "mp4", part,
        ],
        duration,
        control,
        (value) => onProgress(value, "converting"),
      );
    }

    const stored = await probeFile(config.ffprobe, part);
    const storedVideo = videoStreamOf(stored);
    const storedAudio = audioStreamOf(stored);
    const storedDuration = Number.parseFloat(stored.format.duration ?? "") || duration;
    if (storedVideo === null || storedVideo.codec_name !== "h264") throw new Error("The converted video has no H.264 picture.");
    const sizeBytes = (await stat(part)).size;
    const created = fileCreationTime(probe, video);
    const startAt = created ?? new Date(request.uploadedAt);
    const description: ClipDescription = {
      id,
      createdAt: now.toISOString(),
      video: `${id}.mp4`,
      ...(request.info.title !== null ? { title: request.info.title } : {}),
      match: importedMatch(request.info),
      import: {
        originalName: request.originalName,
        originalCodec: video.codec_name ?? null,
        transcoded: !plan.copy,
        reasons: plan.reasons,
        createdFromFile: created !== null,
        hdr: plan.hdr === null ? null : { transfer: plan.hdr, toneMapped },
      },
      channel: { source: "import", label: request.originalName, streamId: null, streamIdentity: "import" },
      quality: {
        width: storedVideo.width ?? null,
        height: storedVideo.height ?? null,
        fps: parseRate(storedVideo.avg_frame_rate) ?? parseRate(storedVideo.r_frame_rate),
        videoCodec: storedVideo.codec_name ?? null,
        audioCodec: storedAudio?.codec_name ?? null,
      },
      clip: {
        startAt: startAt.toISOString(),
        endAt: new Date(startAt.getTime() + storedDuration * 1000).toISOString(),
        durationSeconds: Math.round(storedDuration * 100) / 100,
      },
      sizeBytes,
    };
    if (control.cancelled) throw new Error("cancelled");
    await rename(part, final);
    const descriptionFile = join(config.libraryDir, `${id}.json`);
    const temp = join(config.libraryDir, `.${id}.json.part`);
    try {
      await writeFile(temp, `${JSON.stringify(description, null, 2)}\n`);
      await rename(temp, descriptionFile);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      await unlink(final).catch(() => undefined);
      throw error;
    }
    return description;
  } finally {
    await unlink(part).catch(() => undefined);
  }
};
