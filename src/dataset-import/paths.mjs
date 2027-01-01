import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { InputError } from '../workspace.mjs';

export class ImportError extends InputError {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

export function ensure(condition, code) {
  if (!condition) throw new ImportError(code);
}

const device = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** A relative "/" path that means the same thing on Windows and Linux. */
export function safePath(path) {
  ensure(typeof path === 'string' && path && path.length <= 1024, 'unsafe-path');
  ensure(!/[\\:*?"<>|\x00-\x1f]/.test(path), 'unsafe-path');
  for (const part of path.split('/'))
    ensure(
      part && part !== '.' && part !== '..' && !/[. ]$/.test(part) && !device.test(part),
      'unsafe-path',
    );
  return path;
}

/** Collision key: two paths with the same key can overwrite each other on some system. */
export const pathKey = (path) => path.normalize('NFC').toLowerCase();

/** Resolves a file below `root` without following any symbolic link or junction. */
export async function fileBelow(root, path) {
  let current = await realpath(root);
  let info;
  for (const part of safePath(path).split('/')) {
    current = join(current, part);
    try {
      info = await lstat(current);
    } catch (error) {
      ensure(error.code !== 'ENOENT', 'missing-file');
      throw error;
    }
    ensure(!info.isSymbolicLink(), 'linked-path');
  }
  ensure(info.isFile(), 'not-a-file');
  return { path: current, size: info.size };
}
