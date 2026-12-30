import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { basename } from 'node:path';

export async function importPersonalPhoto(path, { fs = { open, stat }, maxBytes = 50 * 1024 * 1024 } = {}) {
  const info = await fs.stat(path);
  if (!info.isFile() || info.size > maxBytes) throw new RangeError('personal photo must be a regular file within maxBytes');
  const handle = await fs.open(path, 'r'); const hash = createHash('sha256');
  try {
    const header = new Uint8Array(12);
    const { bytesRead: headerBytes } = await handle.read(header, 0, header.length, 0);
    const isJpeg = headerBytes >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
    const isPng = headerBytes >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => header[index] === byte);
    const isGif = headerBytes >= 6 && Buffer.from(header.subarray(0, 6)).toString('ascii').match(/^GIF8[79]a$/);
    const isWebp = headerBytes >= 12 && Buffer.from(header.subarray(0, 12)).toString('ascii').startsWith('RIFF') && Buffer.from(header.subarray(8, 12)).toString('ascii') === 'WEBP';
    const isTiff = headerBytes >= 4 && ((header[0] === 0x49 && header[1] === 0x49 && header[2] === 0x2a && header[3] === 0) || (header[0] === 0x4d && header[1] === 0x4d && header[2] === 0 && header[3] === 0x2a));
    if (!isJpeg && !isPng && !isGif && !isWebp && !isTiff) throw new TypeError('personal photo must have a recognized image signature');
    const buffer = new Uint8Array(64 * 1024); let position = 0;
    while (position < info.size) { const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, info.size - position), position); if (!bytesRead) break; hash.update(buffer.subarray(0, bytesRead)); position += bytesRead; }
    const after = await handle.stat();
    if (position !== info.size || after.size !== info.size) throw new Error('personal photo changed during import');
  }
  finally { await handle.close(); }
  return { photoId: `personal:${hash.copy().digest('hex')}`, filename: basename(path), mediaUrl: null, sha256: hash.digest('hex'), owner: 'user', license: null, licenseStatus: 'user-owned; no external license asserted', eligibility: 'eligible', identification: { confidence: 'user supplied', status: 'personal photo; identification not assessed' } };
}
