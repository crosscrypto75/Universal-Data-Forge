import { randomUUID } from 'node:crypto';
import { isSealedDigest } from '../blind-vault.mjs';
import { check } from '../dataset-library.mjs';
import { createRightsEngine, journalEntry, subjectFromUfdRow, USES } from './index.mjs';

const supported = Object.freeze(['retain', 'train', 'validate', 'evaluate', 'remote-transfer',
  'redistribute', 'publish-model']);
const digest = /^[a-f0-9]{64}$/;
const scope = (folder) => 'folder:' + folder.toLowerCase();
const subjectKey = (row) => row.id + ':' + row.sha256;
const operator = { type: 'person', id: 'ufd-local-operator' };

function decision(state, folder, row, use, { remote = false, attribution = false } = {}) {
  const stored = state.rights?.scopes?.[scope(folder)]?.[subjectKey(row)];
  const subject = subjectFromUfdRow(row, { recordedAt: '1970-01-01T00:00:00.000Z' });
  let deletion;
  for (const entry of stored ?? []) {
    if (entry.retentionUntil) subject.retention = { expiresAt: entry.retentionUntil };
    if (entry.requiresConsent) subject.personalData = true;
    if (entry.kind === 'mark-deletion') {
      deletion ??= entry.at;
      continue;
    }
    subject.evidence.push({ id: entry.id, kind: entry.proof, reference: entry.reference,
      recordedAt: entry.at, recordedBy: operator });
    subject.statements.push({ id: entry.id, uses: entry.uses, effect: entry.effect,
      evidence: [entry.id], conditions: { expiresAt: entry.expiresAt, requiresAttribution: entry.requiresAttribution } });
  }
  if (deletion) subject.retention = { expiresAt: deletion };
  return createRightsEngine({ policy: { id: 'ufd-dataset-rights', version: '1' },
    now: () => new Date().toISOString(), catalog: { subjects: [subject], events: [] } })
    .decide({ subjectId: row.id, use, context: { commercial: false, remote, attribution } });
}

export function datasetRights(library) {
  function enforce(state, folder, row, use, context) {
    check(!context?.remote || !isSealedDigest(state, row.sha256), 'SSH transfer excludes final test data');
    const result = decision(state, folder, row, use, context);
    check(result.outcome === 'allowed', 'Dataset rights require review for ' + use + ' (' + result.outcome + ')');
    return result;
  }

  async function requireRows(folder, rows, use, context) {
    const state = await library.state();
    return rows.map((row) => enforce(state, folder, row, typeof use === 'function' ? use(row) : use, context));
  }

  async function record(input) {
    const folder = await library.canonical(input.folder);
    const kind = input.kind ?? 'statement';
    const uses = [...new Set(Array.isArray(input.uses) ? input.uses : [])];
    check(input.confirmed === true && typeof input.reference === 'string' &&
      input.reference.trim().length >= 8 && input.reference.length <= 500 &&
      ['statement', 'mark-deletion'].includes(kind) &&
      (input.proof === undefined || ['owner-attestation', 'license-verification'].includes(input.proof)),
    'Confirm an evidenced rights decision');
    check(kind === 'mark-deletion' || uses.length > 0 && uses.every((use) => supported.includes(use) && USES.includes(use)) &&
      ['grant', 'deny'].includes(input.effect), 'Choose an explicit supported use and decision');
    const expiry = (value) => {
      if (!value) return undefined;
      check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) &&
        Number.isFinite(Date.parse(value)), 'Invalid rights expiry');
      return new Date(value).toISOString();
    };
    const entry = { id: randomUUID(), at: new Date().toISOString(), kind, uses, effect: input.effect,
      proof: input.proof === 'license-verification' ? input.proof : 'owner-attestation', reference: input.reference.trim(),
      expiresAt: expiry(input.expiresAt), retentionUntil: expiry(input.retentionUntil),
      requiresAttribution: input.requiresAttribution === true, requiresConsent: input.personalData === true };
    return library.update(async (state) => {
      const items = (await library.members(state, folder)).map(library.describe)
        .filter((row) => digest.test(row.sha256 ?? ''));
      const selected = Array.isArray(input.ids) ? new Set(input.ids) : null;
      check(selected?.size || input.all === true, 'Choose files or confirm the current dataset');
      const rows = selected ? items.filter(({ id }) => selected.has(id)) : items;
      check(rows.length && (!selected || rows.length === selected.size), 'Unknown or unavailable dataset records');
      const book = state.rights ??= { schemaVersion: 1, scopes: {}, journal: [] };
      const records = book.scopes[scope(folder)] ??= {};
      for (const row of rows) {
        (records[subjectKey(row)] ??= []).push(entry);
        for (const use of kind === 'mark-deletion' ? ['retain'] : uses) {
          const result = decision(state, folder, row, use);
          book.journal.push(journalEntry(result, book.journal.at(-1)));
        }
      }
      return { folder, affected: rows.length, recordedAt: entry.at };
    });
  }

  async function status(folder) {
    folder = await library.canonical(folder);
    const state = await library.state();
    const counts = {};
    for (const row of (await library.members(state, folder)).map(library.describe)) {
      if (!digest.test(row.sha256 ?? '')) continue;
      for (const use of supported) {
        const outcome = decision(state, folder, row, use).outcome;
        const tally = counts[use] ??= {};
        tally[outcome] = (tally[outcome] ?? 0) + 1;
      }
    }
    return { schemaVersion: 1, folder, counts };
  }

  return { enforce, requireRows, record, status };
}
