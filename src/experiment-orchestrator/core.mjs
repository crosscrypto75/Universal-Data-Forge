import { createHash } from 'node:crypto';

export class OrchestratorError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'OrchestratorError';
    this.code = code;
  }
}
export function ensure(condition, code, detail) {
  if (!condition) throw new OrchestratorError(code, detail);
}
export const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Same canonical form as the experiment planner, so that its fingerprints can be checked.
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort(compare)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex');
export const known = (v) => Number.isFinite(v) && v >= 0;
export const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
