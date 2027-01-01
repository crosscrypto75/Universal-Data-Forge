// Structural validation: the existing UFD type inspectors, plus truncation checks for PNG and
// JPEG. No file is decoded as media or executed.
import { readFile, stat } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { types } from './collection/types.mjs';

const deepLimit = 64 * 1024 ** 2;

function completePng(bytes) {
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const end = offset + 12 + bytes.readUInt32BE(offset);
    if (end > bytes.length) return false;
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return false;
    if (bytes.toString('latin1', offset + 4, offset + 8) === 'IEND') return true;
    offset = end;
  }
  return false;
}

/** 'valid', 'invalid', or 'unchecked' when UFD has no inspector for this type and extension. */
export async function inspectFile(path, type, extension) {
  const spec = Object.hasOwn(types, type) ? types[type] : null;
  if (!spec || !(spec.extensions.includes('*') || spec.extensions.includes(extension)))
    return 'unchecked';
  try {
    const { size } = await stat(path);
    await spec.inspect(path, extension, size);
    if (type === 'image' && ['png', 'jpg', 'jpeg'].includes(extension) && size <= deepLimit) {
      const bytes = await readFile(path);
      const complete = extension === 'png'
        ? completePng(bytes)
        // Cameras may append data after the end marker, so it only has to be present.
        : bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) > 2;
      if (!complete) return 'invalid';
    }
    return 'valid';
  } catch (error) {
    // A file system failure is not evidence that the content is bad.
    if (typeof error.code === 'string' && /^E[A-Z]+$/.test(error.code)) throw error;
    return 'invalid';
  }
}
