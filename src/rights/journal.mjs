// Decision journal format. Persistence belongs to the integrator.
import { digest, ensure } from './schema.mjs';

const GENESIS = '0'.repeat(64);

export function journalEntry(decision, previous) {
  const entry = {
    schemaVersion: 1,
    sequence: previous ? previous.sequence + 1 : 1,
    previousHash: previous ? previous.hash : GENESIS,
    policy: decision.policy,
    subjectId: decision.subjectId,
    ...(decision.subjectBinding ? { subjectBinding: decision.subjectBinding } : {}),
    use: decision.use,
    requiredUses: decision.requiredUses,
    context: decision.context,
    decision: decision.outcome,
    reasons: decision.reasons,
    evidence: decision.evidence,
    missing: decision.missing,
    referenceDate: decision.referenceDate,
  };
  return { ...entry, hash: digest(entry) };
}

/**
 * Detects edited, reordered or removed entries inside the chain. It is not a signature:
 * keep the last hash elsewhere to detect truncation or a complete rewrite.
 */
export function verifyJournal(entries, expectedHead) {
  let previousHash = GENESIS;
  entries.forEach(({ hash, ...entry }, index) => {
    ensure(
      entry.sequence === index + 1 && entry.previousHash === previousHash && hash === digest(entry),
      'journal-tampered', `entry ${index + 1}`,
    );
    previousHash = hash;
  });
  ensure(expectedHead === undefined || expectedHead === previousHash, 'journal-tampered', 'head');
  return previousHash;
}
