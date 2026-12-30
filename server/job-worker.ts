/**
 * The job process (ticket scl-eyt.1, server/job-process.ts): runs one Track,
 * one edited-video render or one import's conversion for the web server, or one measure for the Mac
 * track worker (ticket scl-7rb.10), and exits. The request
 * arrives as the first IPC message; progress, then the outcome, go back the
 * same way. SIGTERM (or the server going away) cancels the job: Track stops
 * at its next frame, the render kills its ffmpeg and closes its Chromium.
 */

import { writeFile } from "node:fs/promises";
import { createClipLibrary } from "./clip-library.js";
import { renderEditedVideo, type RenderControl } from "./clip-render.js";
import { runTracking } from "./clip-track.js";
import { runBallPass } from "./clip-ballpass.js";
import { measureBallPass } from "./tracking/ballpass.js";
import type { JobMessage, JobRequest } from "./job-process.js";
import { trackClip } from "./tracking/pipeline.js";
import { runImport } from "./clip-import-job.js";

/** Progress messages at most this often (the last one always goes). */
const PROGRESS_EVERY_MS = 250;

const send = (message: JobMessage): Promise<void> =>
  new Promise((resolve) => {
    if (process.send === undefined || !process.connected) {
      resolve();
      return;
    }
    process.send(message, undefined, {}, () => resolve());
  });

const run = async (request: JobRequest, control: RenderControl): Promise<unknown> => {
  let lastSent = 0;
  const progress = (value: number, stage: string): void => {
    const now = Date.now();
    if (value < 1 && now - lastSent < PROGRESS_EVERY_MS) return;
    lastSent = now;
    void send({ type: "progress", progress: value, stage });
  };
  if (request.kind === "import") return runImport(request.config, request.upload, control, progress);
  const library = createClipLibrary(request.config.libraryDir, { ffmpeg: request.config.ffmpeg });
  if (request.kind === "track") {
    return runTracking(request.config, library, request.id, {
      onProgress: progress,
      isCancelled: () => control.cancelled,
      log: (line) => console.log(`${new Date().toISOString()} track ${request.id}: ${line}`),
      ...(request.range !== null ? { range: request.range } : {}),
    });
  }
  if (request.kind === "measure") {
    const measured = await trackClip({
      ffmpeg: request.config.ffmpeg,
      ffprobe: request.config.ffprobe,
      modelsDir: request.config.modelsDir,
      clipId: request.clipId,
      video: request.video,
      edit: request.edit,
      onProgress: progress,
      isCancelled: () => control.cancelled,
      log: (line) => console.log(`${new Date().toISOString()} track ${request.clipId}: ${line}`),
      ...(request.range !== null ? { range: request.range } : {}),
    });
    await writeFile(request.output, JSON.stringify(measured));
    return { seconds: measured.analysis.seconds, framesPerSecond: measured.analysis.framesPerSecond, frames: measured.analysis.frames, tracks: measured.tracks.length };
  }
  if (request.kind === "ballpass") {
    return runBallPass(request.config, library, request.id, {
      onProgress: progress,
      isCancelled: () => control.cancelled,
      log: (line) => console.log(`${new Date().toISOString()} ball pass ${request.id}: ${line}`),
    });
  }
  if (request.kind === "ballpass-measure") {
    const measured = await measureBallPass({
      ffmpeg: request.config.ffmpeg,
      ffprobe: request.config.ffprobe,
      modelsDir: request.config.modelsDir,
      clipId: request.clipId,
      video: request.video,
      onProgress: progress,
      isCancelled: () => control.cancelled,
      log: (line) => console.log(`${new Date().toISOString()} ball pass ${request.clipId}: ${line}`),
    });
    await writeFile(request.output, JSON.stringify(measured));
    return { seconds: measured.analysis.seconds, frames: measured.analysis.frames };
  }
  return renderEditedVideo(request.config, library, request.id, request.settings, control, (value) => progress(value, "rendering"));
};

const main = (): void => {
  const control: RenderControl = {
    cancelled: false,
    cancel: () => {
      control.cancelled = true;
    },
  };
  const stop = (): void => control.cancel();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // The web server went away: nobody is waiting for this job any more.
  process.on("disconnect", stop);
  process.once("message", (raw) => {
    run(raw as JobRequest, control).then(
      async (result) => {
        await send({ type: "done", result });
        process.exit(0);
      },
      async (error: unknown) => {
        await send({ type: "failed", message: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      },
    );
  });
};

main();
