import { createHash } from 'node:crypto';

export class ComparisonError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ComparisonError';
    this.code = code;
  }
}
export function ensure(condition, code, detail) {
  if (!condition) throw new ComparisonError(code, detail);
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
