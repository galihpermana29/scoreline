/**
 * The tracking's ONNX models (docs/clip-tracking-format.md "Models"):
 * downloaded on first use into a gitignored models folder from a pinned
 * URL and checked against a pinned SHA-256, never committed.
 *
 * - RTMO-m (OpenMMLab, Apache-2.0): one-stage multi-person pose, COCO-17.
 * - YOLOv10s (THU-MIG on Ultralytics, AGPL-3.0): COCO detector, used for
 *   its "sports ball" class only. AGPL is acceptable for this private LAN
 *   deployment; replace it before distributing the server.
 */

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type ModelSpec = { name: string; file: string; url: string; sha256: string; bytes: number };

export const POSE_MODEL: ModelSpec = {
  name: "rtmo-m",
  file: "rtmo-m.onnx",
  url: "https://huggingface.co/Xenova/RTMO-m/resolve/3aba1280472b98ee2bf663482e27e243038d23fe/onnx/model.onnx",
  sha256: "76d82c45e5c4810baf587ecf2638d15cbf7ed196afb2055e977382532021b59e",
  bytes: 89_291_929,
};

export const BALL_MODEL: ModelSpec = {
  name: "yolov10s",
  file: "yolov10s.onnx",
  url: "https://huggingface.co/onnx-community/yolov10s/resolve/7485ebdc9f6c8ffe6396a5b1ae02c09ac173be0c/onnx/model.onnx",
  sha256: "e2df1b4f5190e1ab4b7305181b2a80eb84ed7cc36d11aee0318781e91b0ad0b8",
  bytes: 29_187_904,
};

const sha256Of = async (file: string): Promise<string> => {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
};

/** Files already checked this process (hashing 90 MB on every job is wasted time). */
const verified = new Set<string>();

/**
 * The model's path in `dir`, downloading it first when missing. A file
 * whose hash does not match is replaced; a download whose hash does not
 * match is refused.
 */
export const ensureModel = async (dir: string, spec: ModelSpec, log: (line: string) => void = () => undefined): Promise<string> => {
  const file = join(dir, spec.file);
  if (verified.has(file)) return file;
  const existing = await stat(file).catch(() => null);
  if (existing !== null && existing.size === spec.bytes && (await sha256Of(file)) === spec.sha256) {
    verified.add(file);
    return file;
  }
  await mkdir(dir, { recursive: true });
  const part = `${file}.${process.pid}.part`;
  log(`downloading ${spec.name} (${Math.round(spec.bytes / 1e6)} MB) from ${spec.url}`);
  const response = await fetch(spec.url);
  if (!response.ok || response.body === null) throw new Error(`The ${spec.name} model could not be downloaded (HTTP ${response.status}).`);
  try {
    await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), createWriteStream(part));
    const hash = await sha256Of(part);
    if (hash !== spec.sha256) throw new Error(`The downloaded ${spec.name} model has SHA-256 ${hash}, expected ${spec.sha256}.`);
    await rename(part, file);
  } catch (error) {
    await unlink(part).catch(() => undefined);
    throw error;
  }
  verified.add(file);
  return file;
};
