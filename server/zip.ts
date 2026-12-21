/**
 * A store-only `.zip` written on the fly (ticket scl-7rb.16: the edited
 * video plus its notes as one download). Entries are copied as they are -
 * the video is already compressed - and streamed: each file's CRC-32 is
 * computed while it passes through and written after it in a data
 * descriptor, so nothing is read twice and the length is known up front
 * (`zipLength`, for Content-Length). Names are UTF-8. No Zip64: every entry
 * and the whole archive must stay under 4 GiB, far above an edited video.
 */

import type { Readable } from "node:stream";
import { crc32 } from "node:zlib";

export type ZipEntry = { name: string; size: number; modified: Date; open: () => Readable };

const LOCAL_HEADER = 30;
const DESCRIPTOR = 16;
const CENTRAL_HEADER = 46;
const END_RECORD = 22;
/** Bit 3: sizes and CRC follow the data; bit 11: the name is UTF-8. */
const FLAGS = 0x0808;
const LIMIT = 0xffffffff;

/** The archive's exact length in bytes. */
export const zipLength = (entries: readonly ZipEntry[]): number =>
  entries.reduce((sum, entry) => {
    const name = Buffer.byteLength(entry.name, "utf8");
    return sum + LOCAL_HEADER + name + entry.size + DESCRIPTOR + CENTRAL_HEADER + name;
  }, END_RECORD);

/** MS-DOS date and time of a moment (local time, two-second steps, from 1980). */
const dosTime = (date: Date): { time: number; date: number } => {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
};

/** The archive's bytes, entry by entry; throws when a file's length differs from its `size`. */
export async function* storedZip(entries: readonly ZipEntry[]): AsyncGenerator<Buffer> {
  if (zipLength(entries) > LIMIT) throw new Error("The archive would be larger than 4 GiB.");
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const when = dosTime(entry.modified);
    const local = Buffer.alloc(LOCAL_HEADER);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAGS, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(when.time, 10);
    local.writeUInt16LE(when.date, 12);
    // CRC and sizes are zero here; the data descriptor after the data carries them.
    local.writeUInt16LE(name.byteLength, 26);
    local.writeUInt16LE(0, 28);
    yield local;
    yield name;
    let crc = 0;
    let length = 0;
    for await (const chunk of entry.open()) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
      crc = crc32(bytes, crc);
      length += bytes.byteLength;
      yield bytes;
    }
    if (length !== entry.size) throw new Error(`${entry.name} changed while it was zipped (${length} bytes, expected ${entry.size}).`);
    const descriptor = Buffer.alloc(DESCRIPTOR);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(length, 8);
    descriptor.writeUInt32LE(length, 12);
    yield descriptor;
    const header = Buffer.alloc(CENTRAL_HEADER);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(FLAGS, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(when.time, 12);
    header.writeUInt16LE(when.date, 14);
    header.writeUInt32LE(crc >>> 0, 16);
    header.writeUInt32LE(length, 20);
    header.writeUInt32LE(length, 24);
    header.writeUInt16LE(name.byteLength, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += LOCAL_HEADER + name.byteLength + length + DESCRIPTOR;
  }
  const directory = Buffer.concat(central);
  yield directory;
  const end = Buffer.alloc(END_RECORD);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  yield end;
}
