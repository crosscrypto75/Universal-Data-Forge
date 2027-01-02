import { randomUUID } from 'node:crypto';
import { isSealedDigest } from '../blind-vault.mjs';
import { InputError } from '../workspace.mjs';
import { check } from '../dataset-library.mjs';
import { digest as fingerprint } from '../provenance/schema.mjs';
import { createRightsEngine, journalEntry, planDeletion, subjectFromUfdRow, USES, verifyJournal } from './index.mjs';

const supported = Object.freeze(['retain', 'train', 'validate', 'evaluate', 'analyze-metrics', 'remote-transfer',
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

const baseScope = (base) => 'base:' + fingerprint([base.id, base.revision, base.sha256]);

function baseDecision(state, base, now) {
  const entries = state.rights?.scopes?.[baseScope(base)]?.[base.sha256] ?? [];
  const parentId = 'base-model:' + base.id;
  const subject = { id: base.id, kind: 'model-revision', revision: base.revision, parents: [parentId],
    sha256: base.sha256, licenseClaim: base.license,
    licenseStatus: base.license && entries.some((entry) => entry.proof === 'license-verification' && entry.effect === 'grant')
      ? 'verified' : 'declared',
    evidence: entries.map((entry) => ({ id: entry.id, kind: entry.proof, reference: entry.reference,
      recordedAt: entry.at, recordedBy: operator, sha256: base.sha256 })),
    statements: entries.map((entry) => ({ id: entry.id, uses: ['retain'], effect: entry.effect,
      evidence: [entry.id], conditions: { expiresAt: entry.expiresAt } })),
  };
  return createRightsEngine({ policy: { id: 'ufd-dataset-rights', version: '1' }, now,
    catalog: { subjects: [subject, { id: parentId, kind: 'model', licenseClaim: subject.licenseClaim,
      licenseStatus: subject.licenseStatus, evidence: subject.evidence, statements: subject.statements }], events: [] } }).decide({ subjectId: base.id, use: 'retain',
    context: { commercial: false, remote: false } });
}

const emptyBook = { schemaVersion: 1, scopes: {}, journal: [] };

export class RetentionError extends InputError {}
export class AnalysisRightsError extends InputError {}

export function datasetRights(library, ledger) {
  let memo;
  let queue = Promise.resolve();
  async function load(state, full) {
    const legacy = state.rights ?? emptyBook;
    if (!ledger) return state;
    const snapshot = full || !ledger.current() ? await ledger.snapshot({ full }) : ledger.current();
    const history = snapshot.entries.filter(({ body }) => body.kind === 'rights-baseline' || body.kind === 'rights');
    const [baseline] = history;
    const legacyHash = memo?.legacy === legacy ? memo.legacyHash : fingerprint(legacy);
    if (!baseline) {
      verifyJournal(legacy.journal);
      await ledger.append('rights-baseline', { legacyHash, count: legacy.journal.length });
      return { ...state, rights: legacy };
    }
    check(baseline.body.kind === 'rights-baseline' && baseline.body.value.legacyHash === legacyHash,
      'The legacy rights history differs from its authenticated baseline');
    const head = history.at(-1).signature;
    if (memo?.head === head && memo.legacyHash === legacyHash) return { ...state, rights: memo.book };
    const book = structuredClone(legacy);
    for (const { body: { kind, value } } of history.slice(1)) {
      check(kind === 'rights', 'Unexpected rights history baseline');
      const records = book.scopes[value.scope] ??= {};
      for (const id of value.subjects) (records[id] ??= []).push(value.statement);
      book.journal.push(...value.decisions);
    }
    verifyJournal(book.journal);
    memo = { legacy, legacyHash, head, book };
    return { ...state, rights: book };
  }
  function open(state, full = false) {
    const next = queue.then(() => load(state, full));
    queue = next.catch(() => {});
    return next;
  }

  async function receipt(folder, rows, remote, full = false) {
    const state = await open(await library.state(), full);
    const decisions = rows.flatMap((row) => [
      enforce(state, folder, row, row.partition === 'train' ? 'train' : 'validate', { remote }),
      ...(remote ? [enforce(state, folder, row, 'retain', { remote })] : []),
    ]);
    return { journalHead: state.rights?.journal.at(-1)?.hash ?? null,
      policy: decisions[0]?.policy ?? null, count: decisions.length, sha256: fingerprint(decisions),
      checkedAt: decisions[0]?.referenceDate ?? new Date().toISOString() };
  }
  function enforce(state, folder, row, use, context) {
    check(!context?.remote || !isSealedDigest(state, row.sha256), 'SSH transfer excludes final test data');
    const result = decision(state, folder, row, use, context);
    check(result.outcome === 'allowed', 'Dataset rights require review for ' + use + ' (' + result.outcome + ')');
    return result;
  }

  function sourceRetained(state, folder, row) {
    if (!row?.sha256) return true;
    return decision(state, folder, row, 'retain').outcome !== 'denied' &&
      (typeof row.origin !== 'string' || scope(row.origin) === scope(folder) ||
        decision(state, row.origin, row, 'retain').outcome !== 'denied');
  }

  async function requireRows(folder, rows, use, context) {
    const state = await open(await library.state());
    return rows.map((row) => enforce(state, folder, row, typeof use === 'function' ? use(row) : use, context));
  }

  async function outputRights(scopes, { analyze = false, describeAnalysis = false, describeTraining = false, inProcess = false } = {}) {
    if (!scopes.length || scopes.some(({ rows }) => !rows.length))
      throw new RetentionError('No authenticated inputs for result retention');
    const state = await open(await library.state(), !inProcess);
    const seen = new Set();
    const subjects = [];
    for (const { folder, rows } of scopes) for (const row of rows) {
      const key = scope(folder) + '/' + subjectKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      subjects.push({ folder, row });
    }
    const retained = subjects.map(({ folder, row }) => {
      const result = decision(state, folder, row, 'retain');
      if (result.outcome !== 'allowed') throw new RetentionError('Dataset rights require review for retain (' + result.outcome + ')');
      if (typeof row.origin === 'string' && scope(row.origin) !== scope(folder)) {
        const origin = decision(state, row.origin, row, 'retain');
        if (origin.outcome !== 'allowed') throw new RetentionError('Source rights require review for retain (' + origin.outcome + ')');
      }
      return result;
    });
    // An external revision has a separate parent. A pinned digest and a declared licence identify it,
    // but do not grant permission to retain its descendants.
    for (const { externalModel } of scopes) if (externalModel) {
      const result = baseDecision(state, externalModel, () => retained[0].referenceDate);
      if (result.outcome !== 'allowed') throw new RetentionError('Model revision rights require review for retain (' + result.outcome + ')');
    }
    const analysis = (analyze || describeAnalysis) ? subjects.map(({ folder, row }) => analyze
      ? requireAnalysis(state, folder, row) : decision(state, folder, row, 'analyze-metrics')) : [];
    const summarize = (decisions) => {
      const outcomes = { allowed: 0, denied: 0, 'review-required': 0 };
      for (const result of decisions) outcomes[result.outcome]++;
      return outcomes;
    };
    const training = describeTraining ? subjects.map(({ folder, row }) =>
      decision(state, folder, row, row.partition === 'train' ? 'train' : 'validate')) : [];
    return { use: analyze || describeAnalysis ? 'analyze-metrics' : 'retain', checkedAt: retained[0].referenceDate,
      journalHead: state.rights?.journal.at(-1)?.hash ?? null, policy: retained[0].policy, retained: retained.length,
      ...(analysis.length ? { analysis: summarize(analysis) } : {}),
      ...(training.length ? { training: summarize(training) } : {}), sha256: fingerprint({ retained, analysis, training }) };
  }

  function requireAnalysis(state, folder, row) {
    const result = decision(state, folder, row, 'analyze-metrics');
    if (result.outcome !== 'allowed')
      throw new AnalysisRightsError('Dataset rights require review for analyze-metrics (' + result.outcome + ')');
    return result;
  }

  function metricRights(scopes, { consult = false } = {}) {
    return outputRights(scopes, { analyze: !consult, describeAnalysis: consult });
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
    const transaction = ledger ? library.exclusive : library.update;
    return transaction(async (raw) => {
      const state = ledger ? await open(raw, true) : raw;
      const items = (await library.members(state, folder)).map(library.describe)
        .filter((row) => digest.test(row.sha256 ?? ''));
      const selected = Array.isArray(input.ids) ? new Set(input.ids) : null;
      check(selected?.size || input.all === true, 'Choose files or confirm the current dataset');
      const rows = selected ? items.filter(({ id }) => selected.has(id)) : items;
      check(rows.length && (!selected || rows.length === selected.size), 'Unknown or unavailable dataset records');
      const book = state.rights ??= structuredClone(emptyBook);
      if (ledger) state.rights = structuredClone(book);
      const projected = state.rights;
      const decisions = [];
      const records = projected.scopes[scope(folder)] ??= {};
      for (const row of rows) {
        (records[subjectKey(row)] ??= []).push(entry);
        for (const use of kind === 'mark-deletion' ? ['retain'] : uses) {
          const result = decision(state, folder, row, use);
          const journal = journalEntry(result, projected.journal.at(-1));
          projected.journal.push(journal);
          decisions.push(journal);
        }
      }
      if (ledger) await ledger.append('rights', { scope: scope(folder), subjects: rows.map(subjectKey),
        statement: entry, decisions });
      return { folder, affected: rows.length, recordedAt: entry.at };
    });
  }

  async function recordBase(base, input) {
    check(ledger && input.confirmed === true && ['owner-attestation', 'license-verification'].includes(input.proof) &&
      ['grant', 'deny'].includes(input.effect) && typeof input.reference === 'string' &&
      input.reference.trim().length >= 8 && input.reference.length <= 500, 'Confirm evidenced retention rights for this exact model revision');
    return library.exclusive(async (raw) => {
      const state = await open(raw, true);
      const at = new Date().toISOString();
      const statement = { id: randomUUID(), at, effect: input.effect, proof: input.proof, reference: input.reference.trim() };
      const projected = { ...state, rights: structuredClone(state.rights) };
      const scope = baseScope(base);
      const byRevision = projected.rights.scopes[scope] ??= {};
      (byRevision[base.sha256] ??= []).push(statement);
      const result = baseDecision(projected, base, () => at);
      const audit = journalEntry(result, state.rights.journal.at(-1));
      await ledger.append('rights', { scope, subjects: [base.sha256], statement, decisions: [audit] });
      return { id: base.id, revision: base.revision, sha256: base.sha256, retained: result.outcome, recordedAt: at };
    });
  }

  async function deletionPlan(folder, folders, runs) {
    folder = await library.canonical(folder);
    const state = await open(await library.state(), true);
    const candidates = new Map();
    const targets = [];
    const idFor = (name, row) => fingerprint([scope(name), row.id, row.sha256]);
    for (const name of new Set([folder, ...folders])) {
      const members = (await library.members(state, name)).map(library.describe);
      const locked = state.splits[scope(name)]?.rows ?? [];
      for (const row of [...members, ...locked]) {
        if (!digest.test(row.sha256 ?? '')) continue;
        const id = idFor(name, row);
        const denied = decision(state, name, row, 'retain').outcome === 'denied' ||
          (typeof row.origin === 'string' && scope(row.origin) !== scope(name) &&
            decision(state, row.origin, row, 'retain').outcome === 'denied');
        candidates.set(id, { id, kind: 'original', sha256: row.sha256 });
        if (scope(name) === scope(folder) && denied) targets.push(id);
      }
    }
    const split = state.splits[scope(folder)];
    const descendants = [];
    if (split?.lockedAt) {
      for (const run of runs.filter((run) => run.splitId === split.id && scope(run.folder) === scope(folder))) {
        const parents = split.rows.filter((row) => row.partition !== 'test' &&
          (!run.classes.length || run.classes.includes(row.annotation?.fields.class)))
          .map((row) => idFor(folder, row));
        descendants.push({ id: 'run:' + run.id, kind: 'model', parents },
          ...(run.artifact ? [{ id: 'artifact:' + run.id, kind: 'artifact', parents: ['run:' + run.id], sha256: run.artifact.sha256 }] : []));
      }
    }
    const plan = planDeletion({ now: () => new Date().toISOString(), subjectIds: [...new Set(targets)],
      catalog: { subjects: [...candidates.values(), ...descendants], events: [] } });
    // The operator can review obligations without publishing a locked sample fingerprint or path.
    const items = plan.items.map(({ sha256, location, ...item }) => item);
    return { ...plan, items, execution: 'manual-review',
      unresolved: ['source-files', 'raw-metrics', 'derived-metrics', 'reports', 'artifacts'], proofJournal: 'preserved' };
  }

  async function status(folder) {
    folder = await library.canonical(folder);
    const state = await open(await library.state(), true);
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

  return { enforce, open, receipt, requireRows, outputRights, metricRights, sourceRetained, recordBase, deletionPlan, record, status };
}
