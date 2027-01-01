// Bounded ZIP reader. The whole directory is validated before any entry is extracted.
// Stored and deflated entries only. ZIP64, encryption, links and split archives are refused.
import { createWriteStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createInflateRaw } from 'node:zlib';
import { ensure, ImportError, pathKey, safePath } from './paths.mjs';

const MiB = 1024 ** 2;
export const zipLimits = {
  maxArchiveBytes: 512 * MiB,
  maxEntries: 500,
  maxEntryBytes: 64 * MiB,
  maxTotalBytes: 512 * MiB,
  maxRatio: 200,
};
// Small files can legitimately compress very well; the total cap still bounds them.
const ratioFloor = MiB;

async function read(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  ensure(bytesRead === length, 'bad-archive');
  return buffer;
}

function entryName(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ImportError('unsafe-path');
  }
}

async function directory(handle, size, limits) {
  const tail = await read(handle, Math.max(0, size - 65557), Math.min(size, 65557));
  let at = tail.length - 22;
  while (
    at >= 0 &&
    !(tail.readUInt32LE(at) === 0x06054b50 && at + 22 + tail.readUInt16LE(at + 20) === tail.length)
  )
    at--;
  ensure(at >= 0, 'bad-archive');
  const end = size - tail.length + at;
  const count = tail.readUInt16LE(at + 10);
  const length = tail.readUInt32LE(at + 12);
  const start = tail.readUInt32LE(at + 16);
  ensure(
    !tail.readUInt16LE(at + 4) && !tail.readUInt16LE(at + 6) &&
      tail.readUInt16LE(at + 8) === count && start + length === end,
    'bad-archive',
  );
  // Directories count too, so the bound covers twice the number of files.
  ensure(count <= limits.maxEntries * 2 && length <= 4 * MiB, 'too-many-entries');
  const data = await read(handle, start, length);
  const entries = [];
  const names = new Set();
  const ranges = [];
  let total = 0;
  let offset = 0;
  for (let i = 0; i < count; i++) {
    ensure(offset + 46 <= data.length && data.readUInt32LE(offset) === 0x02014b50, 'bad-archive');
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const crc = data.readUInt32LE(offset + 16);
    const packed = data.readUInt32LE(offset + 20);
    const unpacked = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28);
    const next = offset + 46 + nameLength + data.readUInt16LE(offset + 30) +
      data.readUInt16LE(offset + 32);
    const kind = (data.readUInt32LE(offset + 38) >>> 16) & 0xf000;
    const local = data.readUInt32LE(offset + 42);
    ensure(data.readUInt16LE(offset + 34) === 0, 'bad-archive');
    ensure(next <= data.length, 'bad-archive');
    const rawName = data.subarray(offset + 46, offset + 46 + nameLength);
    const name = entryName(rawName);
    offset = next;
    ensure(!(flags & 0x41), 'encrypted-entry');
    ensure(!(flags & ~0x080e), 'bad-archive');
    ensure(kind !== 0xa000, 'linked-path');
    ensure(kind === 0 || kind === 0x8000 || kind === 0x4000, 'bad-archive');
    const folder = name.endsWith('/');
    const path = safePath(folder ? name.slice(0, -1) : name);
    const key = pathKey(path);
    ensure(!names.has(key), 'name-collision');
    names.add(key);
    if (folder) {
      ensure(unpacked === 0, 'bad-archive');
      continue;
    }
    ensure(method === 0 || method === 8, 'unsupported-compression');
    ensure(method !== 0 || packed === unpacked, 'bad-archive');
    total += unpacked;
    ensure(unpacked <= limits.maxEntryBytes && total <= limits.maxTotalBytes, 'archive-too-large');
    ensure(unpacked <= ratioFloor || unpacked <= packed * limits.maxRatio, 'compression-bomb');
    ensure(local + 30 <= start, 'bad-archive');
    const header = await read(handle, local, 30);
    ensure(header.readUInt32LE(0) === 0x04034b50, 'bad-archive');
    ensure(header.readUInt16LE(6) === flags && header.readUInt16LE(8) === method, 'bad-archive');
    const localNameLength = header.readUInt16LE(26);
    const body = local + 30 + localNameLength + header.readUInt16LE(28);
    ensure(
      localNameLength === nameLength &&
        (await read(handle, local + 30, nameLength)).equals(rawName) && body + packed <= start,
      'bad-archive',
    );
    let limit = body + packed;
    if (flags & 8) {
      const descriptor = await read(handle, limit, Math.min(16, start - limit));
      const valid = (at) => descriptor.length >= at + 12 && descriptor.readUInt32LE(at) === crc &&
        descriptor.readUInt32LE(at + 4) === packed && descriptor.readUInt32LE(at + 8) === unpacked;
      if (valid(0)) limit += 12;
      else {
        ensure(descriptor.length === 16 && descriptor.readUInt32LE(0) === 0x08074b50 && valid(4), 'bad-archive');
        limit += 16;
      }
    } else ensure(header.readUInt32LE(14) === crc && header.readUInt32LE(18) === packed &&
      header.readUInt32LE(22) === unpacked, 'bad-archive');
    ranges.push([local, limit]);
    entries.push({ path, method, crc, packed, size: unpacked, body });
    ensure(entries.length <= limits.maxEntries, 'too-many-entries');
  }
  ensure(offset === data.length, 'bad-archive');
  // Entries sharing bytes are the basis of overlapping-file bombs.
  ranges.sort((a, b) => a[0] - b[0]);
  ensure(ranges.every(([from], i) => !i || from >= ranges[i - 1][1]), 'bad-archive');
  // A file cannot also be the parent folder of another entry.
  const files = new Set(entries.map((entry) => pathKey(entry.path)));
  for (const name of names) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++)
      ensure(!files.has(parts.slice(0, i).join('/')), 'name-collision');
  }
  return entries;
}

async function extract(handle, entry, destination) {
  let bytes = 0;
  let crc = 0;
  async function* compressed() {
    for (let done = 0; done < entry.packed; ) {
      const length = Math.min(65536, entry.packed - done);
      yield await read(handle, entry.body + done, length);
      done += length;
    }
  }
  const verify = new Transform({
    transform(chunk, _, callback) {
      bytes += chunk.length;
      if (bytes > entry.size) return callback(new ImportError('compression-bomb'));
      crc = crc32(chunk, crc);
      callback(null, chunk);
    },
  });
  const steps = [Readable.from(compressed())];
  if (entry.method === 8) steps.push(createInflateRaw());
  steps.push(verify, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  try {
    await pipeline(...steps);
  } catch (error) {
    if (error.code?.startsWith('Z_')) throw new ImportError('corrupt-entry');
    throw error;
  }
  ensure(bytes === entry.size && crc === entry.crc, 'corrupt-entry');
}

export async function openZip(path, overrides = {}) {
  const limits = { ...zipLimits, ...overrides };
  const info = await lstat(path);
  ensure(info.isFile() && !info.isSymbolicLink(), 'not-a-file');
  ensure(info.size >= 22, 'bad-archive');
  ensure(info.size <= limits.maxArchiveBytes, 'archive-too-large');
  const handle = await open(path, 'r');
  try {
    const entries = await directory(handle, info.size, limits);
    return {
      entries,
      extract: (entry, destination) => extract(handle, entry, destination),
      close: () => handle.close(),
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
