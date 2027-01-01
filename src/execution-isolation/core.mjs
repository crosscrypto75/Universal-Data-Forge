import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

export class IsolationError extends Error {
  constructor(code, message = code) { super(message); this.name = 'IsolationError'; this.code = code; }
}
export const ensure = (ok, code, message) => { if (!ok) throw new IsolationError(code, message); };

export const canonical = (value) => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v);
export const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex');
export const fileDigest = async (path) => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
};

/** Unknown fields are refused: nothing a caller adds may be silently ignored. */
export function only(value, fields, where) {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'invalid-input', where);
  for (const key of Object.keys(value)) ensure(fields.includes(key), 'invalid-input', `${where}.${key} is not accepted`);
  return value;
}
export const token = (value, where) => {
  ensure(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value), 'invalid-input', where);
  return value;
};
export const positive = (value, where) => {
  ensure(Number.isSafeInteger(value) && value > 0, 'invalid-input', where);
  return value;
};

export const within = (root, path) => {
  const r = relative(root, path);
  return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};
/** The real location (links resolved) of `path`, which must lie under one of `roots`. */
export async function contained(path, roots, where) {
  ensure(typeof path === 'string' && isAbsolute(path) && !path.includes('\0'), 'invalid-input', where);
  let real;
  try { real = await realpath(path); } catch { ensure(false, 'path-unavailable', where); }
  for (const root of roots) {
    let base;
    try { base = await realpath(root); } catch { continue; }
    if (within(base, real)) return real;
  }
  ensure(false, 'path-not-allowed', `${where} is outside what the host allows`);
}
