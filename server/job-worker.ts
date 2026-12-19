/**
 * The job process (ticket scl-eyt.1, server/job-process.ts): runs one Track
 * or one edited-video render for the web server and exits. The request
 * arrives as the first IPC message; progress, then the outcome, go back the
 * same way. SIGTERM (or the server going away) cancels the job: Track stops
 * at its next frame, the render kills its ffmpeg and closes its Chromium.
 */

import { createClipLibrary } from "./clip-library.js";
import { renderEditedVideo, type RenderControl } from "./clip-render.js";
import { runTracking } from "./clip-track.js";
import type { JobMessage, JobRequest } from "./job-process.js";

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
  const library = createClipLibrary(request.config.libraryDir, { ffmpeg: request.config.ffmpeg });
  let lastSent = 0;
  const progress = (value: number, stage: string): void => {
    const now = Date.now();
    if (value < 1 && now - lastSent < PROGRESS_EVERY_MS) return;
    lastSent = now;
    void send({ type: "progress", progress: value, stage });
  };
  if (request.kind === "track") {
    return runTracking(request.config, library, request.id, {
      onProgress: progress,
      isCancelled: () => control.cancelled,
      log: (line) => console.log(`${new Date().toISOString()} track ${request.id}: ${line}`),
      ...(request.range !== null ? { range: request.range } : {}),
    });
  }
  return renderEditedVideo(request.config, library, request.id, control, (value) => progress(value, "rendering"));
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
