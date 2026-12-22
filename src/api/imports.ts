import { IMPORT_CHUNK_BYTES, IMPORT_MAX_BYTES, IMPORT_MAX_SECONDS, isImportableName, IMPORT_EXTENSIONS, type ImportMatchInfo } from "../../shared/clip-package";

/**
 * The app's half of Import (ticket scl-7rb.23, server/clip-import.ts): checks
 * a picked file against the limits, creates the upload, sends it in chunks
 * that survive a dropped connection (each chunk retried until the server has
 * it, continuing from the server's own byte count), and follows the server's
 * conversion until the new clip is in the library.
 *
 * A page reload cannot keep the picked file (the browser forgets it), so the
 * server keeps the unfinished upload: picking the same file again (same
 * name, size and modification time) continues it from where it stopped.
 */

export type ImportState = "uploading" | "queued" | "converting" | "done" | "failed";

export type ImportStatus = {
  id: string;
  name: string;
  size: number;
  lastModified: number | null;
  received: number;
  state: ImportState;
  progress: number;
  stage: string | null;
  info: ImportMatchInfo;
  clipId: string | null;
  message: string | null;
  createdAt: string;
};

export { IMPORT_EXTENSIONS, IMPORT_MAX_BYTES, IMPORT_MAX_SECONDS };

/** The file picker's accept list. */
export const IMPORT_ACCEPT = [...IMPORT_EXTENSIONS.map((extension) => `.${extension}`), "video/*"].join(",");

const asError = async (response: Response): Promise<Error> => {
  const body = (await response.json().catch(() => ({}))) as { message?: string };
  return new Error(body.message ?? `The home server answered ${response.status}.`);
};

/** Every upload the server holds: unfinished ones (to resume), converting ones, and the ones that just ended. */
export const listImports = async (): Promise<ImportStatus[]> => {
  const response = await fetch("/api/imports", { cache: "no-store" });
  if (!response.ok) throw await asError(response);
  const body = (await response.json()) as { imports?: ImportStatus[] };
  return Array.isArray(body.imports) ? body.imports : [];
};

export const importStatus = async (id: string): Promise<ImportStatus | null> => {
  const response = await fetch(`/api/imports/${id}`, { cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) throw await asError(response);
  return (await response.json()) as ImportStatus;
};

export const cancelImport = async (id: string): Promise<void> => {
  const response = await fetch(`/api/imports/${id}`, { method: "DELETE", cache: "no-store" });
  if (!response.ok && response.status !== 404) throw await asError(response);
};

/** Whether an unfinished upload on the server is this file. */
export const isSameFile = (upload: ImportStatus, file: File): boolean =>
  upload.state === "uploading" && upload.name === file.name && upload.size === file.size && (upload.lastModified === null || upload.lastModified === file.lastModified);

/** Why a file cannot be imported, before a byte is sent; null when it can. */
export const importRefusal = (file: File): string | null => {
  if (!isImportableName(file.name)) return `${file.name} is not a video file Import takes (${IMPORT_EXTENSIONS.join(", ")}).`;
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > IMPORT_MAX_BYTES) return `${file.name} is ${(file.size / 1024 ** 3).toFixed(1)} GB; imports are clips of up to 4 GB and ${IMPORT_MAX_SECONDS / 60} minutes.`;
  return null;
};

/**
 * The file's length in seconds as this browser reads it, or null when the
 * browser cannot (an MKV or HEVC some browsers do not open): the server
 * checks the length again either way.
 */
export const readDuration = (file: File): Promise<number | null> =>
  new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    let settled = false;
    const done = (value: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 5000);
    video.preload = "metadata";
    video.muted = true;
    video.onloadedmetadata = () => done(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null);
    video.onerror = () => done(null);
    video.src = url;
  });

export const createImport = async (file: File, info: ImportMatchInfo): Promise<ImportStatus> => {
  const response = await fetch("/api/imports", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: file.name, size: file.size, lastModified: file.lastModified, info }),
    cache: "no-store",
  });
  if (!response.ok) throw await asError(response);
  return (await response.json()) as ImportStatus;
};

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

/** What the uploader reports while it runs. */
export type UploadProgress = { received: number; size: number; retrying: boolean };

/**
 * Sends the file to its upload from wherever the server's copy ends, chunk
 * by chunk, until every byte is there; then answers the server's status (the
 * conversion has started). A failed chunk (a dropped connection, the server
 * restarting a request) is retried with a growing pause, re-reading the
 * server's byte count first, so nothing is sent twice and nothing is lost.
 * Stops quietly when `signal` aborts (cancel, leaving the screen).
 */
export const sendFile = async (
  file: File,
  upload: ImportStatus,
  signal: AbortSignal,
  onProgress: (progress: UploadProgress) => void,
): Promise<ImportStatus | null> => {
  let status = upload;
  let failures = 0;
  while (!signal.aborted && status.state === "uploading" && status.received < status.size) {
    const from = status.received;
    const to = Math.min(status.size, from + IMPORT_CHUNK_BYTES);
    try {
      const response = await fetch(`/api/imports/${status.id}?offset=${from}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: file.slice(from, to),
        cache: "no-store",
        signal,
      });
      const body = (await response.json().catch(() => null)) as (ImportStatus & { message?: string }) | null;
      if (response.status === 404 || response.status === 410) throw new Error(body?.message ?? "The upload is gone from the server; import the file again.");
      if (body !== null && typeof body.received === "number" && typeof body.state === "string") {
        // A 409 says where the server's copy ends: continue from there.
        status = body;
        if (response.ok || response.status === 409) {
          if (response.ok) failures = 0;
          onProgress({ received: status.received, size: status.size, retrying: false });
          if (response.ok) continue;
        }
      }
      if (!response.ok && response.status !== 409) throw new Error(body?.message ?? `The home server answered ${response.status}.`);
      if (response.status === 409) await sleep(500, signal);
    } catch (error) {
      if (signal.aborted) return null;
      if (error instanceof Error && /gone from the server|cancelled/.test(error.message)) throw error;
      failures += 1;
      onProgress({ received: status.received, size: status.size, retrying: true });
      await sleep(Math.min(10_000, 500 * 2 ** Math.min(failures, 5)), signal);
      // Ask where the server's copy ends before sending again.
      const fresh = await importStatus(status.id).catch(() => undefined);
      if (fresh === null) throw new Error("The upload is gone from the server (the server restarted?); import the file again.");
      if (fresh !== undefined) status = fresh;
    }
  }
  return signal.aborted ? null : status;
};
