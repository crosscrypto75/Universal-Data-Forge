import { createHash } from 'node:crypto';

export class ExperimentError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ExperimentError';
    this.code = code;
  }
}
export function ensure(condition, code, detail) {
  if (!condition) throw new ExperimentError(code, detail);
}
export const LIMITS = Object.freeze({
  manifestBytes: 1024 ** 2, parameters: 32, values: 100, combinations: 10_000, experiments: 500,
  seeds: 32, rules: 64, magnitude: 1e12,
});
export const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort(compare)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex');

// Identifiers and categorical values: no spaces, quotes or shell characters, so no code or command.
export const token = (v, where) => {
  ensure(typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+:@/-]{0,127}$/.test(v) && !v.includes('..'),
    'invalid-input', where);
  return v;
};
export const sentence = (v, where) => {
  ensure(typeof v === 'string' && v.trim() && v.length <= 500 && !/[\x00-\x08\x0b-\x1f]/.test(v),
    'invalid-input', where);
  return v;
};
export const finite = (v, where) => {
  ensure(Number.isFinite(v) && Math.abs(v) <= LIMITS.magnitude, 'invalid-number', where);
  return v;
};
export const positive = (v, where) => {
  ensure(finite(v, where) > 0, 'invalid-number', where);
  return v;
};
export const natural = (v, where) => {
  ensure(Number.isSafeInteger(v) && v >= 0, 'invalid-number', where);
  return v;
};
export const oneOf = (list) => (v, where) => {
  ensure(list.includes(v), 'invalid-input', where);
  return v;
};
export const listOf = (each, max = LIMITS.values, min = 0) => (v, where) => {
  ensure(Array.isArray(v) && v.length >= min, 'invalid-input', where);
  ensure(v.length <= max, 'too-large', where);
  return v.map((item) => each(item, where));
};
export const object = (fields, required = []) => (v, where) => {
  ensure(v && typeof v === 'object' && !Array.isArray(v), 'invalid-input', where);
  const result = {};
  for (const [key, item] of Object.entries(v)) {
    ensure(Object.hasOwn(fields, key), 'unknown-field', `${where}.${key}`);
    if (item !== undefined && item !== null) result[key] = fields[key](item, `${where}.${key}`);
  }
  for (const key of required) ensure(key in result, 'invalid-input', `${where}.${key}`);
  return result;
};
