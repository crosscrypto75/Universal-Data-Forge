import { createHash } from 'node:crypto';

export class AllocationError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'AllocationError';
    this.code = code;
  }
}
export function ensure(condition, code, detail) {
  if (!condition) throw new AllocationError(code, detail);
}
export const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort(compare)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex');

export const MAX_AMOUNT = 2 ** 50;
/** Integers only: bytes, millicores or slots. */
export const amount = (v) => Number.isSafeInteger(v) && v >= 0 && v <= MAX_AMOUNT;
export function sum(values) {
  let total = 0;
  for (const v of values) {
    total += v;
    ensure(Number.isSafeInteger(total), 'arithmetic', 'sum out of range');
  }
  return total;
}
export const token = (v, where) => {
  ensure(typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/.test(v) &&
    !['constructor', 'prototype'].includes(v), 'invalid-input', where);
  return v;
};
export const only = (value, allowed, where) => {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'invalid-input', where);
  for (const key of Object.keys(value)) ensure(allowed.includes(key), 'unknown-field', `${where}.${key}`);
  return value;
};
