/**
 * The Clip library's read side (epic scl-lvy, the Clips screen): list every
 * Clip package newest first with the library's total size, stream a clip's
 * video with Range support (the in-app player seeks and a save-to-device
 * downloads through the same route), and delete a package - both of its
 * files. The write side is the recorder (server/recorder.ts), which names
 * every package `<id>.mp4` + `<id>.json` in the library folder.
 *
 * No auth: the self-hosted deployment has one user on a private LAN.
 */

import { createReadStream } from "node:fs";
import { readFile, readdir, stat, unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ClipDescription } from "./recorder.js";

/** A package id as the recorder mints it: `20261219-013210-4425161-a1b2`. */
const PACKAGE_ID = /^\d{8}-\d{6}-[A-Za-z0-9]{1,24}-[0-9a-f]{4}$/;

export const isPackageId = (value: string): boolean => PACKAGE_ID.test(value);

export type ClipListing = { clips: ClipDescription[]; totalBytes: number };

export const createClipLibrary = (libraryDir: string) => {
  const videoPath = (id: string): string => join(libraryDir, `${id}.mp4`);
  const descriptionPath = (id: string): string => join(libraryDir, `${id}.json`);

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
      const size = await stat(join(libraryDir, entry.name)).then((info) => info.size, () => 0);
      totalBytes += size;
      sizes.set(entry.name, size);
    }
    const clips: ClipDescription[] = [];
    for (const name of sizes.keys()) {
      const id = name.endsWith(".json") ? name.slice(0, -".json".length) : null;
      if (id === null || !isPackageId(id) || !sizes.has(`${id}.mp4`)) continue;
      try {
        const description = JSON.parse(await readFile(descriptionPath(id), "utf8")) as ClipDescription;
        if (typeof description !== "object" || description === null || description.id !== id) continue;
        clips.push({ ...description, sizeBytes: sizes.get(`${id}.mp4`) ?? description.sizeBytes });
      } catch {
        // A description that does not parse is not a package the screen can show.
      }
    }
    clips.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1));
    return { clips, totalBytes };
  };

  /** Removes both files of a package; false when neither existed. */
  const remove = async (id: string): Promise<boolean> => {
    const gone = await Promise.all(
      [videoPath(id), descriptionPath(id)].map((file) =>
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

  /**
   * Streams a clip's `.mp4`, honouring a single `Range: bytes=` request with
   * 206 (seeking) and answering 416 to an unsatisfiable one. `filename` makes
   * it an attachment (save to device) under that readable name.
   */
  const serveVideo = async (req: IncomingMessage, res: ServerResponse, id: string, filename: string | null): Promise<void> => {
    const file = videoPath(id);
    const info = await stat(file).catch(() => null);
    if (info === null || !info.isFile()) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: "No such clip." }));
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

  return { list, remove, serveVideo };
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
 * A readable, filesystem-safe download name the app proposed, or null: path
 * separators, control characters and reserved punctuation are dropped, and
 * it always ends in `.mp4`.
 */
export const safeDownloadName = (value: string | null): string | null => {
  if (value === null) return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.mp4$/i, "")
    .slice(0, 120)
    .trim();
  return cleaned === "" || cleaned.startsWith(".") ? null : `${cleaned}.mp4`;
};
