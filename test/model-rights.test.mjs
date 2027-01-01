import assert from 'node:assert/strict';
import test from 'node:test';
import { createRightsEngine, planDeletion, journalEntry, verifyJournal } from '../src/rights/index.mjs';

const date = () => '2027-01-01T00:00:00.000Z';
const policy = { id: 'operator-policy', version: '1' };
const setup = (subjects, events = []) => createRightsEngine({ policy, catalog: { subjects, events }, now: date });
const useList = ['consult', 'retain', 'infer', 'modify', 'redistribute', 'commercial', 'remote-transfer'];
const context = { commercial: false, remote: false };
const subject = (id, kind, parents, char) => {
  const sha256 = char?.repeat(64);
  return {
    id, kind, parents, ...(sha256 ? { sha256, revision: 'release-1' } : {}),
    evidence: [{ id: 'proof', kind: 'written-permission', reference: 'Synthetic written permission',
      recordedBy: { type: 'person', id: 'curator' }, recordedAt: '2026-12-01', ...(sha256 ? { sha256 } : {}) }],
    statements: [{ id: 'grant', effect: 'grant', evidence: ['proof'], uses: useList }],
  };
};

test('one rights engine governs the model family, revisions, adapters, derivatives and artifacts', () => {
  const family = subject('family', 'model', []);
  const revision = subject('release', 'model-revision', ['family'], 'a');
  const adapter = subject('lora', 'adapter', ['release'], 'b');
  const derivative = subject('merged', 'derived-model', ['release', 'lora'], 'c');
  const file = subject('weights', 'artifact', ['merged'], 'd');
  const engine = setup([family, revision, adapter, derivative, file]);
  const decisions = [revision, adapter, derivative, file].map((object) =>
    engine.decide({ subjectId: object.id, expectedSha256: object.sha256, use: 'infer', context }));
  assert.ok(decisions.every(({ outcome }) => outcome === 'allowed'));
  assert.equal(engine.decide({ subjectId: 'family', use: 'infer', context }).outcome, 'review-required');
  assert.equal(engine.decide({ subjectId: 'family', use: 'retain', context }).outcome, 'allowed');
  assert.ok(decisions.at(-1).evidence.some(({ subjectId }) => subjectId === 'lora'));
  const entry = journalEntry(decisions.at(-1));
  assert.deepEqual(entry.subjectBinding, { kind: 'artifact', revision: 'release-1', sha256: file.sha256 });
  assert.equal(verifyJournal([entry]), entry.hash);
  assert.equal(engine.decide({ subjectId: 'weights', expectedSha256: file.sha256, use: 'infer',
    context: { commercial: true, remote: true } }).outcome, 'allowed');
});

test('unknown, contradictory, evidence without the expected digest, and incomplete lineage fail closed', () => {
  const family = subject('family', 'model', []);
  const release = subject('release', 'model-revision', ['family'], 'a');
  const decide = (candidate, expectedSha256 = candidate.sha256) => setup([family, candidate]).decide({
    subjectId: candidate.id, use: 'infer', expectedSha256, context,
  });
  assert.equal(decide({ ...release, licenseClaim: 'MIT', statements: [] }).outcome, 'review-required');
  assert.equal(decide({ ...release, licenseStatus: 'conflicting' }).outcome, 'denied');
  assert.equal(decide({ ...release, revision: undefined }).outcome, 'review-required');
  assert.equal(decide({ ...release, parents: [] }).outcome, 'review-required');
  assert.equal(decide({ ...release, evidence: [{ ...release.evidence[0], sha256: 'f'.repeat(64) }] }).outcome, 'review-required');
  const licensed = { ...release, licenseClaim: 'MIT', licenseStatus: 'declared',
    evidence: [{ ...release.evidence[0], kind: 'license-verification' }] };
  assert.equal(decide(licensed).outcome, 'review-required');
  assert.equal(decide({ ...licensed, licenseStatus: 'verified' }).outcome, 'allowed');
  assert.equal(decide(release, null).outcome, 'review-required');
  assert.equal(decide(release, 'f'.repeat(64)).outcome, 'denied');
  assert.equal(setup([{ id: 'data', kind: 'original' }]).decide({ subjectId: 'data', use: 'infer', context }).outcome, 'denied');
});

test('model use scopes are independent and ancestor restrictions still take precedence', () => {
  const family = subject('family', 'model', []);
  const release = subject('release', 'model-revision', ['family'], 'a');
  const adapter = subject('adapter', 'adapter', ['release'], 'b');
  adapter.statements[0].uses = ['infer', 'redistribute'];
  adapter.statements[0].conditions = { requiresAttribution: true };
  release.statements.push({ id: 'no-distribution', effect: 'deny', uses: ['redistribute'] });
  const engine = setup([family, release, adapter]);
  const decide = (use, extra = {}) => engine.decide({
    subjectId: adapter.id, expectedSha256: adapter.sha256, use, context: { ...context, ...extra },
  });
  assert.equal(decide('infer').outcome, 'allowed');
  assert.equal(decide('evaluate').outcome, 'review-required');
  assert.equal(decide('modify').outcome, 'review-required');
  assert.equal(decide('infer', { commercial: true }).outcome, 'review-required');
  assert.equal(decide('infer', { remote: true }).outcome, 'review-required');
  assert.equal(decide('redistribute', { attribution: true }).outcome, 'denied');
  assert.equal(decide('redistribute').outcome, 'denied');
});

test('model descendants of a due source are flagged for review without deleting their artifacts', () => {
  const root = { id: 'data', kind: 'original', retention: { expiresAt: '2026-12-31' } };
  const family = subject('family', 'model', ['data']);
  const release = subject('release', 'model-revision', ['family'], 'a');
  const file = subject('weights', 'artifact', ['release'], 'b');
  const plan = planDeletion({ catalog: { subjects: [root, family, release, file] }, now: date });
  assert.equal(plan.executed, false);
  assert.deepEqual(plan.models.map(({ subjectId, action }) => [subjectId, action]),
    [['family', 'human-review'], ['release', 'human-review'], ['weights', 'human-review']]);
});
