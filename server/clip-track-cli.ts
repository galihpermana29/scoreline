/**
 * `npm run clip:track -- <clip id>`: tracks one clip of the Clip library
 * into `<id>.tracking.json` without the server (ticket scl-99s.1). The
 * library is `SCORELINE_CLIP_LIBRARY` (default `<repo>/clips`), the models
 * `SCORELINE_MODELS_DIR` (default `<repo>/models`), downloaded on first use.
 * `--seconds N` analyses only the first N seconds (a quick look while tuning).
 */

import { setPriority } from "node:os";
import { fileURLToPath } from "node:url";
import { createClipLibrary, isPackageId } from "./clip-library.js";
import { modelsDirFrom, runTracking } from "./clip-track.js";
import { jobNiceFrom } from "./job-process.js";
import { recorderConfigFrom } from "./recorder.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const main = async (): Promise<number> => {
  // The CLI is its own process already; it runs at the same low priority as the server's job processes
  // (set before onnxruntime makes its threads, which inherit it).
  try {
    setPriority(0, jobNiceFrom(process.env));
  } catch {
    // Best effort.
  }
  const args = process.argv.slice(2);
  const limitAt = args.indexOf("--seconds");
  const limitSeconds = limitAt >= 0 ? Number.parseFloat(args[limitAt + 1] ?? "") : undefined;
  if (limitAt >= 0) args.splice(limitAt, 2);
  const id = args[0] ?? "";
  if (!isPackageId(id)) {
    console.error("usage: npm run clip:track -- <clip id> [--seconds N]   (an id from GET /api/clips; --seconds analyses only the first N seconds)");
    return 2;
  }
  const config = recorderConfigFrom(process.env, REPO_ROOT);
  const library = createClipLibrary(config.libraryDir, { ffmpeg: config.ffmpeg });
  if ((await library.describe(id)) === null) {
    console.error(`No clip ${id} in ${config.libraryDir}.`);
    return 1;
  }
  let lastShown = -1;
  const result = await runTracking(
    { ffmpeg: config.ffmpeg, ffprobe: config.ffprobe, modelsDir: modelsDirFrom(process.env, REPO_ROOT), libraryDir: config.libraryDir },
    library,
    id,
    {
      onProgress: (progress, stage) => {
        const percent = Math.floor(progress * 100);
        if (percent !== lastShown) {
          lastShown = percent;
          process.stdout.write(`\r${stage} ${percent}%   `);
        }
      },
      log: (line) => console.log(`\n${line}`),
      ...(limitSeconds !== undefined && Number.isFinite(limitSeconds) && limitSeconds > 0 ? { limitSeconds } : {}),
    },
  );
  console.log(
    `\ntracked ${id}: ${result.frames} frames in ${result.seconds}s (${result.framesPerSecond} analysed frames/s), ${result.tracks} tracks, ball in ${result.ballFrames} frames, cuts at ${result.cuts.join(", ") || "none"} s`,
  );
  console.log(`wrote ${library.trackingPath(id)}`);
  return 0;
};

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`\ntracking failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
