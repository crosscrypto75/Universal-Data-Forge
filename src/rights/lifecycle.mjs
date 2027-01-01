// Logical states derived from events and the reference date. Nothing is stored or deleted.
import { compare, ensure, USES } from './schema.mjs';

export const STATES = Object.freeze([
  'active', 'restricted', 'expired', 'revoked', 'quarantined', 'to-delete', 'deletion-declared',
]);
const ended = ['to-delete', 'deletion-declared'];

export function lifecycle(subject, events, now) {
  let revoked = false;
  let quarantined = false;
  let deletion = null;
  const blocked = new Map(); // use -> 'restricted' | 'revoked'
  const statements = new Set();
  const consents = new Set();
  for (const event of (events ?? []).filter((e) => e.at <= now)) {
    const { type, uses, id } = event;
    ensure(deletion !== 'deletion-declared', 'invalid-transition', id);
    if (type === 'declare-deleted') {
      ensure(deletion === 'to-delete', 'invalid-transition', id);
      deletion = 'deletion-declared';
    } else if (type === 'mark-deletion') deletion = 'to-delete';
    else if (type === 'quarantine') quarantined = true;
    else if (type === 'release') {
      // Lifts a quarantine or a restriction. A revocation is permanent.
      const restricted = [...blocked].filter(([, why]) => why === 'restricted').map(([use]) => use);
      ensure(!deletion && (quarantined || restricted.length), 'invalid-transition', id);
      quarantined = false;
      for (const use of restricted) blocked.delete(use);
    } else if (type === 'restrict') {
      for (const use of uses) if (blocked.get(use) !== 'revoked') blocked.set(use, 'restricted');
    } else if (type === 'revoke') {
      if (!uses) revoked = true;
      else for (const use of uses) blocked.set(use, 'revoked');
    } else if (type === 'revoke-statement') statements.add(event.statementId);
    else consents.add(event.evidenceId);
  }
  const expired = subject.retention.expiresAt !== undefined && subject.retention.expiresAt <= now;
  const state = ended.includes(deletion) ? deletion
    : revoked ? 'revoked'
    : quarantined ? 'quarantined'
    : expired ? 'expired'
    : blocked.size ? 'restricted'
    : 'active';
  return {
    state,
    blocked: new Map([...blocked].sort(([a], [b]) => USES.indexOf(a) - USES.indexOf(b) || compare(a, b))),
    revokedStatements: statements,
    withdrawnConsents: consents,
    expired,
  };
}
