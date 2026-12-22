/**
 * Import a video file into the Clip library (ticket scl-7rb.23): the upload
 * side. The conversion into a Clip package is server/clip-import-job.ts, run
 * in a job process.
 *
 * The upload is chunked and resumable, so a dropped Wi-Fi or a page reload
 * continues where it stopped instead of starting over:
 *
 *   POST   /api/imports            {name, size, lastModified, info} -> a new upload (201)
 *   GET    /api/imports            every unfinished or just-finished upload, plus the limits
 *   GET    /api/imports/<upload>   one upload's state
 *   PUT    /api/imports/<upload>?offset=<bytes>   the next chunk, as the raw body
 *   DELETE /api/imports/<upload>   cancel: stops its conversion, removes its files
 *
 * A PUT must start exactly where the server's copy ends (`received`), else
 * 409 with `received`, so a client that lost track (a reload, a chunk that
 * died mid-way) asks and continues from there. A chunk is written only once
 * all its bytes arrived: a connection dropped mid-chunk loses that chunk,
 * never corrupts the file. The last chunk queues the conversion; imports are
 * converted one at a time.
 *
 * Refused up front: a file name that is not a video (415), a file over the
 * size limit (413), and a library disk without room for the upload and its
 * converted copy above SCORELINE_CLIP_MIN_FREE_MB (507). The length limit is
 * checked by the conversion (ffprobe), since only the file knows it.
 *
 * Nothing half-written is ever listed: the uploads live in
 * `<library>/.imports/<upload>/` (not a package name), are removed when
 * converted, failed, cancelled, abandoned (no chunk for
 * {@link ABANDONED_MS}) and at start-up.
 */

import { randomBytes } from "node:crypto";
import { mkdir, open, rm, statfs } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  IMPORT_CHUNK_BYTES,
  IMPORT_EXTENSIONS,
  IMPORT_MAX_BYTES,
  IMPORT_MAX_SECONDS,
  importMatchInfoFrom,
  isImportableName,
  type ImportMatchInfo,
} from "../shared/clip-package.js";
import type { ClipDescription } from "./recorder.js";
import type { ImportConfig } from "./clip-import-job.js";
import { startJobProcess, type JobProcess } from "./job-process.js";

/** An upload with no new chunk for this long is given up and removed. */
const ABANDONED_MS = 6 * 60 * 60_000;
/** A converted or failed import is still reported this long, so a reloaded page learns how it ended. */
const FINISHED_KEPT_MS = 30 * 60_000;

export type ImportState = "uploading" | "queued" | "converting" | "done" | "failed";

/** One upload as the app sees it. */
export type ImportStatus = {
  id: string;
  name: string;
  size: number;
  lastModified: number | null;
  received: number;
  state: ImportState;
  /** 0..1 of the conversion while converting. */
  progress: number;
  stage: string | null;
  info: ImportMatchInfo;
  /** The new clip, once done. */
  clipId: string | null;
  message: string | null;
  createdAt: string;
};

type Upload = ImportStatus & { dir: string; file: string; touchedAt: number; writing: boolean; job: JobProcess<ClipDescription> | null };

const UPLOAD_ID = /^[0-9a-f]{16}$/;
const ROUTE = /^\/api\/imports(?:\/([^/]+))?$/;

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
};

const gb = (bytes: number): string => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);

export const createImports = (config: ImportConfig & { minFreeBytes: number }) => {
  const root = join(config.libraryDir, ".imports");
  const uploads = new Map<string, Upload>();
  let converting: Upload | null = null;

  const status = (upload: Upload): ImportStatus => ({
    id: upload.id,
    name: upload.name,
    size: upload.size,
    lastModified: upload.lastModified,
    received: upload.received,
    state: upload.state,
    progress: upload.progress,
    stage: upload.stage,
    info: upload.info,
    clipId: upload.clipId,
    message: upload.message,
    createdAt: upload.createdAt,
  });

  const removeFiles = (upload: Upload): Promise<void> => rm(upload.dir, { recursive: true, force: true }).catch(() => undefined);

  const forget = async (upload: Upload): Promise<void> => {
    uploads.delete(upload.id);
    await removeFiles(upload);
  };

  const freeBytes = async (): Promise<number> => {
    const disk = await statfs(config.libraryDir);
    return Number(disk.bavail) * Number(disk.bsize);
  };

  /** Converts the next queued upload, one at a time. */
  const pump = (): void => {
    if (converting !== null) return;
    const next = [...uploads.values()].find((upload) => upload.state === "queued");
    if (next === undefined) return;
    converting = next;
    next.state = "converting";
    next.stage = "starting";
    next.progress = 0;
    const finish = (): void => {
      next.job = null;
      next.touchedAt = Date.now();
      if (converting === next) converting = null;
      void removeFiles(next);
      pump();
    };
    void (async () => {
      try {
        if ((await freeBytes()) < next.size + config.minFreeBytes) {
          throw new Error(`The home server's disk is too full to convert this video (${gb(next.size)} needed above the ${gb(config.minFreeBytes)} it keeps free).`);
        }
      } catch (error) {
        next.state = "failed";
        next.message = error instanceof Error ? error.message : String(error);
        finish();
        return;
      }
      if (!uploads.has(next.id)) {
        finish();
        return;
      }
      const job = startJobProcess<ClipDescription>(
        { kind: "import", config: { ffmpeg: config.ffmpeg, ffprobe: config.ffprobe, libraryDir: config.libraryDir }, upload: { file: next.file, originalName: next.name, uploadedAt: new Date(next.touchedAt).toISOString(), info: next.info } },
        (message) => {
          if (message.type === "progress") {
            next.progress = message.progress;
            next.stage = message.stage;
          }
        },
      );
      next.job = job;
      job.result.then(
        (description) => {
          next.state = "done";
          next.progress = 1;
          next.stage = null;
          next.clipId = description.id;
          console.log(`${new Date().toISOString()} imported ${next.name} as ${description.id} (${description.import?.transcoded === true ? `converted: ${description.import.reasons.join(", ")}` : "copied"})`);
          finish();
        },
        (error: unknown) => {
          if (job.killed) {
            finish();
            return;
          }
          next.state = "failed";
          next.message = error instanceof Error ? error.message : String(error);
          console.error(`${new Date().toISOString()} import of ${next.name} failed: ${next.message}`);
          finish();
        },
      );
    })();
  };

  /** Start-up: uploads of a previous process cannot be resumed (their state was in memory). */
  const start = async (): Promise<void> => {
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    const sweep = setInterval(() => {
      const now = Date.now();
      for (const upload of [...uploads.values()]) {
        if (upload.state === "uploading" && !upload.writing && now - upload.touchedAt > ABANDONED_MS) void forget(upload);
        else if ((upload.state === "done" || upload.state === "failed") && now - upload.touchedAt > FINISHED_KEPT_MS) uploads.delete(upload.id);
      }
    }, 10 * 60_000);
    sweep.unref();
  };

  const create = async (res: ServerResponse, body: unknown): Promise<void> => {
    const input = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const name = typeof input["name"] === "string" ? input["name"].replace(/[\u0000-\u001f\u007f/\\]/g, " ").trim().slice(0, 200) : "";
    const size = typeof input["size"] === "number" && Number.isSafeInteger(input["size"]) ? input["size"] : -1;
    const lastModified = typeof input["lastModified"] === "number" && Number.isFinite(input["lastModified"]) ? input["lastModified"] : null;
    if (name === "" || size < 0) return json(res, 400, { message: "An import needs the file's name and size." });
    if (!isImportableName(name)) {
      return json(res, 415, { message: `${name} is not a video file the import takes (${IMPORT_EXTENSIONS.join(", ")}).` });
    }
    if (size === 0) return json(res, 400, { message: `${name} is empty.` });
    if (size > IMPORT_MAX_BYTES) {
      return json(res, 413, { message: `${name} is ${gb(size)}; imports are clips of up to ${gb(IMPORT_MAX_BYTES)} and ${IMPORT_MAX_SECONDS / 60} minutes.` });
    }
    const info = importMatchInfoFrom(input["info"]);
    if (typeof info === "string") return json(res, 400, { message: info });
    let free: number;
    try {
      free = await freeBytes();
    } catch (error) {
      return json(res, 500, { message: `The clip library is not reachable: ${error instanceof Error ? error.message : String(error)}` });
    }
    // Room for the upload and its converted copy, above what the library keeps free.
    if (free < size * 2 + config.minFreeBytes) {
      return json(res, 507, { message: `The home server's disk has ${gb(free)} free; importing ${name} needs ${gb(size * 2)} above the ${gb(config.minFreeBytes)} it keeps free.` });
    }
    const id = randomBytes(8).toString("hex");
    const dir = join(root, id);
    await mkdir(dir, { recursive: true });
    const file = join(dir, "upload.bin");
    await (await open(file, "w")).close();
    const now = Date.now();
    const upload: Upload = {
      id,
      name,
      size,
      lastModified,
      received: 0,
      state: "uploading",
      progress: 0,
      stage: null,
      info,
      clipId: null,
      message: null,
      createdAt: new Date(now).toISOString(),
      dir,
      file,
      touchedAt: now,
      writing: false,
      job: null,
    };
    uploads.set(id, upload);
    json(res, 201, status(upload));
  };

  /** One chunk at `offset`: buffered whole, then written; a short or broken body writes nothing. */
  const putChunk = async (req: IncomingMessage, res: ServerResponse, upload: Upload, offset: number): Promise<void> => {
    if (upload.state !== "uploading") return json(res, 409, { ...status(upload), message: "This upload is already complete." });
    if (upload.writing) return json(res, 409, { ...status(upload), message: "Another chunk of this upload is being written." });
    if (offset !== upload.received) return json(res, 409, { ...status(upload), message: `The upload continues at byte ${upload.received}.` });
    const declared = Number.parseInt(String(req.headers["content-length"] ?? ""), 10);
    const max = Math.min(IMPORT_CHUNK_BYTES * 2, upload.size - upload.received);
    if (!Number.isSafeInteger(declared) || declared <= 0 || declared > max) {
      return json(res, 400, { ...status(upload), message: `A chunk is 1 to ${max} bytes, with its Content-Length.` });
    }
    upload.writing = true;
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      let broken = false;
      req.on("aborted", () => {
        broken = true;
      });
      for await (const chunk of req) {
        const buffer = chunk as Buffer;
        length += buffer.byteLength;
        if (length > declared) break;
        chunks.push(buffer);
      }
      if (broken || length !== declared || req.readableAborted) {
        if (!res.destroyed && !res.headersSent) json(res, 400, { ...status(upload), message: "The chunk arrived incomplete; send it again." });
        return;
      }
      if (!uploads.has(upload.id)) return json(res, 410, { message: "This upload was cancelled." });
      try {
        const handle = await open(upload.file, "r+");
        try {
          await handle.write(Buffer.concat(chunks, length), 0, length, offset);
        } finally {
          await handle.close();
        }
      } catch (error) {
        // Cancelled while this chunk was arriving: its folder is gone.
        if (!uploads.has(upload.id)) return json(res, 410, { message: "This upload was cancelled." });
        throw error;
      }
      upload.received += length;
      upload.touchedAt = Date.now();
      if (upload.received === upload.size) {
        upload.state = "queued";
        pump();
      }
      json(res, 200, status(upload));
    } finally {
      upload.writing = false;
    }
  };

  const cancel = async (upload: Upload): Promise<void> => {
    upload.job?.kill();
    await forget(upload);
  };

  /** Answers the `/api/imports` routes; false for any other path. */
  const route = async (req: IncomingMessage, res: ServerResponse, pathname: string, readJson: () => Promise<unknown>): Promise<boolean> => {
    const match = ROUTE.exec(pathname);
    if (match === null) return false;
    const id = match[1];
    if (id === undefined) {
      if (req.method === "GET") {
        json(res, 200, {
          imports: [...uploads.values()].map(status),
          limits: { maxBytes: IMPORT_MAX_BYTES, maxSeconds: IMPORT_MAX_SECONDS, chunkBytes: IMPORT_CHUNK_BYTES, extensions: IMPORT_EXTENSIONS },
        });
      } else if (req.method === "POST") await create(res, await readJson());
      else {
        res.setHeader("allow", "GET, POST");
        json(res, 405, { message: "GET or POST only." });
      }
      return true;
    }
    const upload = UPLOAD_ID.test(id) ? uploads.get(id) : undefined;
    if (upload === undefined) {
      json(res, 404, { message: "No such upload: it finished, was cancelled, or the server restarted." });
      return true;
    }
    if (req.method === "GET") json(res, 200, status(upload));
    else if (req.method === "PUT") {
      const offset = Number.parseInt(new URL(req.url ?? "", "http://x").searchParams.get("offset") ?? "", 10);
      if (!Number.isSafeInteger(offset) || offset < 0) json(res, 400, { ...status(upload), message: "A chunk needs its ?offset=." });
      else await putChunk(req, res, upload, offset);
    } else if (req.method === "DELETE") {
      await cancel(upload);
      json(res, 200, { cancelled: upload.id });
    } else {
      res.setHeader("allow", "GET, PUT, DELETE");
      json(res, 405, { message: "GET, PUT or DELETE only." });
    }
    return true;
  };

  return { start, route };
};
