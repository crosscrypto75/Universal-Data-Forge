import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRightsEngine, journalEntry, loadPolicy, USES, verifyJournal,
} from '../src/rights/index.mjs';

const NOW = '2027-01-01T12:00:00.000Z';
const POLICY = { id: 'synthetic', version: '1' };
const local = { commercial: false, remote: false };

const proof = (extra = {}) => ({
  id: 'e1', kind: 'contract', reference: 'synthetic contract',
  recordedBy: { type: 'person', id: 'curator' }, recordedAt: '2026-01-01', ...extra,
});
const grant = (uses, extra = {}) =>
  ({ id: 'g-' + uses.join('-'), uses, effect: 'grant', evidence: ['e1'], ...extra });
const deny = (uses, extra = {}) => ({ id: 'd-' + uses.join('-'), uses, effect: 'deny', ...extra });
const datum = (statements, extra = {}) =>
  ({ id: 'a', kind: 'original', evidence: [proof()], statements, ...extra });

function decide(subjects, use = 'train', context = {}, options = {}) {
  const engine = createRightsEngine({
    policy: options.policy ?? POLICY,
    catalog: { subjects: [subjects].flat(), events: options.events ?? [] },
    now: () => options.now ?? NOW,
  });
  return engine.decide({
    subjectId: options.subjectId ?? 'a', use, context: { ...local, ...context },
  });
}
const codes = (decision) => [...new Set(decision.reasons.map((r) => r.code))].sort();

test('an explicit evidenced permission allows only its own use', () => {
  const allowed = decide(datum([grant(['evaluate'])]), 'evaluate');
  assert.equal(allowed.outcome, 'allowed');
  assert.deepEqual(allowed.evidence.map((e) => e.id), ['e1']);
  assert.deepEqual(allowed.appliedRules, ['g-evaluate']);
  // Permission to evaluate says nothing about training.
  const training = decide(datum([grant(['evaluate'])]), 'train');
  assert.equal(training.outcome, 'review-required');
  assert.deepEqual(codes(training), ['no-permission-recorded']);
});

test('an unknown permission never authorizes, for any use', () => {
  for (const use of USES) {
    const expected = ['infer', 'modify'].includes(use) ? 'denied' : 'review-required';
    assert.equal(decide(datum([]), use).outcome, expected, use);
    const declared = { id: 'u', uses: [use], effect: 'unknown' };
    assert.equal(decide(datum([declared]), use).outcome, expected, use);
    assert.equal(decide(datum([grant([use]), declared]), use).outcome, expected, use);
  }
  const strict = { ...POLICY, unknown: { train: 'deny', 'remote-transfer': 'deny' } };
  assert.equal(decide(datum([]), 'train', {}, { policy: strict }).outcome, 'denied');
});

test('an explicit refusal prevails over any permission', () => {
  const result = decide(datum([grant(['train']), deny(['train'])]));
  assert.equal(result.outcome, 'denied');
  assert.deepEqual(codes(result), ['explicit-permission', 'explicit-refusal']);
  // A refusal limited to a territory still applies when the territory is not stated.
  const local_ = deny(['train'], { conditions: { territories: ['US'] } });
  assert.equal(decide(datum([grant(['train']), local_])).outcome, 'denied');
  assert.equal(decide(datum([grant(['train']), local_]), 'train', { territory: 'FR' }).outcome,
    'allowed');
});

test('expiry, purpose and territory bound a permission', () => {
  const limited = datum([grant(['train'], {
    conditions: { expiresAt: '2027-06-01', purposes: ['research'], territories: ['FR'] },
  })]);
  const request = { purpose: 'research', territory: 'FR' };
  assert.equal(decide(limited, 'train', request).outcome, 'allowed');
  assert.deepEqual(codes(decide(limited, 'train', request, { now: '2027-06-01T00:00:00Z' })),
    ['expired']);
  assert.deepEqual(codes(decide(limited, 'train', { ...request, purpose: 'sales' })),
    ['outside-purpose']);
  assert.deepEqual(codes(decide(limited, 'train', { ...request, territory: 'US' })),
    ['outside-territory']);
  const vague = decide(limited);
  assert.equal(vague.outcome, 'review-required');
  assert.deepEqual(vague.missing.map((m) => m.what).sort(), ['purpose', 'territory']);
});

test('commercial use and remote transfer need their own permissions', () => {
  const trainOnly = datum([grant(['train'])]);
  assert.equal(decide(trainOnly, 'train', { commercial: true }).outcome, 'review-required');
  assert.equal(decide(trainOnly, 'train', { remote: true }).outcome, 'review-required');
  const restricted = datum([grant(['train']), deny(['commercial']), deny(['remote-transfer'])]);
  assert.equal(decide(restricted).outcome, 'allowed');
  assert.equal(decide(restricted, 'train', { commercial: true }).outcome, 'denied');
  assert.equal(decide(restricted, 'train', { remote: true }).outcome, 'denied');
  const both = decide(datum([grant(['train', 'remote-transfer'])]), 'train', { remote: true });
  assert.equal(both.outcome, 'allowed');
  assert.deepEqual(both.requiredUses, ['train', 'remote-transfer']);
});

test('revocation and consent withdrawal are effective from their date', () => {
  const subject = datum([grant(['train'], { evidence: ['e1', 'c1'] })], {
    personalData: true,
    evidence: [proof(), proof({ id: 'c1', kind: 'consent', reference: 'synthetic consent' })],
  });
  assert.equal(decide(subject).outcome, 'allowed');
  const event = (type, extra) =>
    ({ id: 'v', subjectId: 'a', type, at: '2026-12-01', by: 'curator', reason: 'synthetic', ...extra });
  for (const [events, code] of [
    [[event('revoke')], 'state-revoked'],
    [[event('revoke', { uses: ['train'] })], 'state-revoked'],
    [[event('revoke-statement', { statementId: 'g-train' })], 'revoked-statement'],
    [[event('withdraw-consent', { evidenceId: 'c1' })], 'consent-withdrawn'],
  ]) {
    const result = decide(subject, 'train', {}, { events });
    assert.equal(result.outcome, 'denied', code);
    assert.ok(codes(result).includes(code), code);
    assert.equal(decide(subject, 'train', {}, { events, now: '2026-11-01' }).outcome, 'allowed');
  }
});

test('missing or weak evidence requires a human', () => {
  const cases = [
    datum([grant(['train'], { evidence: [] })]),
    datum([grant(['train'])], { evidence: [proof({ kind: 'license-claim' })] }),
    datum([grant(['train'])], { evidence: [proof({ kind: 'model-output' })] }),
    datum([grant(['train'])], { evidence: [proof({ recordedBy: { type: 'automated', id: 'agent' } })] }),
    datum([grant(['train'])], { evidence: [proof({ recordedAt: '2028-01-01' })] }),
    datum([grant(['train'])], { personalData: true }),
    datum([], { licenseClaim: 'CC0-1.0' }),
  ];
  for (const subject of cases)
    assert.equal(decide(subject).outcome, 'review-required', JSON.stringify(subject));
});

test('derived data and datasets inherit every source restriction', () => {
  const source = (id, statements) => ({ id, kind: 'original', evidence: [proof()], statements });
  const crop = (id, parent) => ({ id, kind: 'transformed', parents: [parent] });
  const both = grant(['train', 'transform']);
  assert.equal(decide([crop('a', 'p'), source('p', [both])]).outcome, 'allowed');
  // Training is permitted on the source but transforming it is not.
  assert.equal(decide([crop('a', 'p'), source('p', [grant(['train'])])]).outcome, 'review-required');
  assert.equal(decide([crop('a', 'p'), source('p', [both, deny(['train'])])]).outcome, 'denied');
  const own = { ...crop('a', 'p'), evidence: [proof()], statements: [grant(['train'])] };
  assert.equal(decide([own, source('p', [deny(['train']), both])]).outcome, 'denied');
  const set = { id: 'a', kind: 'dataset', parents: ['ok', 'no'] };
  assert.equal(decide([set, source('ok', [both]), source('no', [deny(['train'])])]).outcome, 'denied');
  assert.deepEqual(codes(decide([crop('a', 'absent')])), ['missing-lineage']);
  assert.throws(() => decide([crop('a', 'b'), crop('b', 'a')]), { code: 'lineage-cycle' });
});

test('decisions are reproducible whatever the input order, and journaled', () => {
  const statements = [grant(['train']), deny(['redistribute']), grant(['evaluate'])];
  const first = decide(datum(statements), 'train', { commercial: true });
  const second = decide(datum([...statements].reverse()), 'train', { commercial: true });
  assert.deepEqual(first, second);
  assert.equal(first.referenceDate, NOW);
  assert.match(first.policy.digest, /^[a-f0-9]{64}$/);

  const one = journalEntry(first);
  const two = journalEntry(decide(datum(statements), 'evaluate'), one);
  assert.equal(verifyJournal([one, two], two.hash), two.hash);
  for (const key of ['policy', 'subjectId', 'use', 'decision', 'reasons', 'evidence', 'referenceDate'])
    assert.ok(key in one, key);
  assert.throws(() => verifyJournal([{ ...one, decision: 'allowed' }, two]), { code: 'journal-tampered' });
  assert.throws(() => verifyJournal([two]), { code: 'journal-tampered' });
  assert.throws(() => verifyJournal([one], two.hash), { code: 'journal-tampered' });
});

test('requests, policies and catalogs cannot be used to bypass the rules', () => {
  const subject = datum([grant(['train']), deny(['train'])]);
  const engine = createRightsEngine({
    policy: POLICY, catalog: { subjects: [subject] }, now: () => NOW,
  });
  const request = { subjectId: 'a', use: 'train', context: local };
  for (const bad of [
    { ...request, at: '2000-01-01' },
    { ...request, override: true },
    { ...request, use: 'toString' },
    { ...request, context: {} },
    { ...request, context: { ...local, force: true } },
  ])
    assert.throws(() => engine.decide(bad), JSON.stringify(bad));
  assert.equal(engine.decide({ ...request, subjectId: '__proto__' }).outcome, 'review-required');
  // Mutating the caller's objects afterwards changes nothing.
  subject.statements.length = 1;
  assert.equal(engine.decide(request).outcome, 'denied');

  for (const policy of [
    { ...POLICY, rules: [{ id: 'r', uses: ['train'], effect: 'grant' }] },
    { ...POLICY, unknown: { train: 'allow' } },
    { ...POLICY, allowUnknown: true },
  ])
    assert.throws(() => loadPolicy(policy), JSON.stringify(policy));
  // A misspelled limit must not become an unlimited permission.
  assert.throws(() => decide(datum([grant(['train'], { conditions: { expireAt: '2020-01-01' } })])),
    { code: 'unknown-field' });
  assert.throws(() => decide(datum([grant(['train'], { conditions: { expiresAt: '2027-02-30' } })])),
    { code: 'invalid-date' });
  assert.throws(() => decide(datum([grant(['train'], { evidence: ['absent'] })])),
    { code: 'unknown-evidence' });
});

test('policy rules add refusals and reviews', () => {
  const subject = datum([grant(['train'])], { licenseClaim: 'X', tags: ['sensitive'] });
  const rule = (effect, match) =>
    ({ ...POLICY, rules: [{ id: 'r', uses: ['train'], effect, match }] });
  const refused = decide(subject, 'train', {}, { policy: rule('deny', { licenseClaim: 'X' }) });
  assert.equal(refused.outcome, 'denied');
  assert.ok(refused.appliedRules.includes('r'));
  assert.equal(decide(subject, 'train', {}, { policy: rule('review', { tag: 'sensitive' }) }).outcome,
    'review-required');
  assert.equal(decide(subject, 'train', {}, { policy: rule('deny', { tag: 'other' }) }).outcome,
    'allowed');
});

test('a statement that does not apply never becomes a permission', () => {
  const elsewhere = { conditions: { territories: ['US'] } };
  const expired = { conditions: { expiresAt: '2020-01-01' } };
  for (const statement of [
    deny(['train'], elsewhere),
    deny(['train'], expired),
    { id: 'u', uses: ['train'], effect: 'unknown', ...expired },
  ]) {
    const result = decide(datum([statement]), 'train', { territory: 'FR' });
    assert.equal(result.outcome, 'review-required', JSON.stringify(statement));
    assert.deepEqual(codes(result), ['no-permission-recorded']);
  }
});

test('a refusal cannot be revoked, and withdrawn consent beats another permission', () => {
  const event = (extra) =>
    ({ id: 'v', subjectId: 'a', at: '2026-12-01', by: 'curator', reason: 'synthetic', ...extra });
  assert.throws(() => decide(datum([grant(['train']), deny(['train'])]), 'train', {}, {
    events: [event({ type: 'revoke-statement', statementId: 'd-train' })],
  }), { code: 'unknown-statement' });

  const consent = proof({ id: 'c1', kind: 'consent', reference: 'synthetic consent' });
  const subject = datum([
    grant(['train'], { id: 'by-consent', evidence: ['c1'] }),
    grant(['train'], { id: 'by-contract' }),
  ], { evidence: [proof(), consent] });
  const result = decide(subject, 'train', {}, {
    events: [event({ type: 'withdraw-consent', evidenceId: 'c1' })],
  });
  assert.equal(result.outcome, 'denied');
  assert.ok(codes(result).includes('consent-withdrawn'));
});

test('letter case cannot be used to step around a refusal', () => {
  const subject = datum([
    grant(['train']),
    deny(['train'], { conditions: { purposes: ['Advertising'] } }),
  ], { licenseClaim: 'CC-BY-4.0' });
  assert.equal(decide(subject, 'train', { purpose: 'advertising' }).outcome, 'denied');
  const policy = { ...POLICY,
    rules: [{ id: 'r', uses: ['train'], effect: 'deny', match: { licenseClaim: 'cc-by-4.0' } }] };
  assert.equal(decide(subject, 'train', { purpose: 'x' }, { policy }).outcome, 'denied');
  assert.throws(() => decide(subject, 'train', { territory: 'us' }), { code: 'invalid-input' });
});
