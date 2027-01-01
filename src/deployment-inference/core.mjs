import { canonical, compare, digest, safePath } from '../provenance/schema.mjs';

export { canonical, compare, digest, safePath };

export class DeploymentError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'DeploymentError';
    this.code = code;
  }
}
export function ensure(condition, code, detail) {
  if (!condition) throw new DeploymentError(code, detail);
}
export const token = (v, where) => {
  ensure(typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v) &&
    !['constructor', 'prototype'].includes(v), 'invalid-input', where);
  return v;
};
export const only = (value, allowed, where) => {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'invalid-input', where);
  for (const key of Object.keys(value)) ensure(allowed.includes(key), 'unknown-field', `${where}.${key}`);
  return value;
};
export const positive = (v) => Number.isSafeInteger(v) && v > 0;
