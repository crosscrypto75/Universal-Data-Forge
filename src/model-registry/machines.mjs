// The only way to change the state of a revision. `revoked` has no way out.
import { ensure } from './core.mjs';

export const STATES = Object.freeze({
  unverified: ['registered', 'archived', 'revoked'],
  registered: ['qualifying', 'unverified', 'archived', 'revoked'],
  qualifying: ['qualified', 'approved', 'rejected', 'registered', 'unverified', 'archived', 'revoked'],
  qualified: ['approved', 'rejected', 'qualifying', 'unverified', 'deprecated', 'archived', 'revoked'],
  rejected: ['qualifying', 'unverified', 'archived', 'revoked'],
  approved: ['qualifying', 'qualified', 'rejected', 'unverified', 'deprecated', 'archived', 'revoked'],
  deprecated: ['archived', 'revoked'],
  // A restored revision proves itself again.
  archived: ['unverified', 'revoked'],
  revoked: [],
});

// Leaving a standing voids the human approvals given to it: they are never revived.
const voiding = ['unverified', 'rejected', 'deprecated', 'archived', 'revoked'];

export function move(record, to) {
  ensure(STATES[record.state]?.includes(to), 'invalid-transition', `${record.state} -> ${to}`);
  record.state = to;
  if (voiding.includes(to)) for (const approval of record.approvals ?? []) approval.void = true;
}
