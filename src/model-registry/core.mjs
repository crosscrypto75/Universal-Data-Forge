// Canonical form, digests and path rules are those of the provenance module.
import { canonical, compare, digest, loadProvenance, safePath } from '../provenance/schema.mjs';

export { canonical, compare, digest, safePath };

export class RegistryError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'RegistryError';
    this.code = code;
  }
}
export function ensure(condition, code, detail) {
  if (!condition) throw new RegistryError(code, detail);
}
export const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
export const token = (v, where) => {
  ensure(typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(v) &&
    !['constructor', 'prototype', '__proto__'].includes(v), 'invalid-input', where);
  return v;
};
export const words = (v, where, max = 2000) => {
  ensure(typeof v === 'string' && v.trim() && v.length <= max, 'invalid-input', where);
  return v;
};

/** Reuses the provenance rules for free metadata: bounded, JSON only, no secrets. */
export function clean(value, where) {
  try {
    loadProvenance({ schemaVersion: 1, nodes: [{ id: 'check', type: 'run', environment: { value } }] });
  } catch (error) {
    ensure(false, error.code === 'secret-in-metadata' ? 'secret-in-metadata' : 'invalid-input', where);
  }
  return structuredClone(value);
}
