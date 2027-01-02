import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createRightsEngine, lifecycle, lineageFromUfd, loadCatalog, MODEL_NOTICE, planDeletion,
  subjectFromUfdRow,
} from '../src/rights/index.mjs';
import { datasetLibrary } from '../src/dataset-library.mjs';
import { createUfdServer } from '../src/web-app.mjs';
import { workspace } from '../src/workspace.mjs';

const NOW = '2027-01-01T00:00:00.000Z';
const now = () => NOW;
const event = (id, type, at, extra = {}) =>
  ({ id, subjectId: 'a', type, at, by: 'curator', reason: 'synthetic', ...extra });
const stateOf = (events, subject = {}) => {
  const catalog = loadCatalog({ subjects: [{ id: 'a', kind: 'original', ...subject }], events });
  return lifecycle(catalog.subjects[0], catalog.events.get('a'), NOW).state;
};

test('derives the seven logical states and refuses impossible transitions', () => {
  assert.equal(stateOf([]), 'active');
  assert.equal(stateOf([event('1', 'restrict', '2026-01-01', { uses: ['train'] })]), 'restricted');
  assert.equal(stateOf([], { retention: { expiresAt: '2026-01-01' } }), 'expired');
  assert.equal(stateOf([event('1', 'revoke', '2026-01-01')]), 'revoked');
  assert.equal(stateOf([event('1', 'quarantine', '2026-01-01')]), 'quarantined');
  assert.equal(stateOf([event('1', 'mark-deletion', '2026-01-01')]), 'to-delete');
  assert.equal(stateOf([
    event('1', 'mark-deletion', '2026-01-01'), event('2', 'declare-deleted', '2026-02-01'),
  ]), 'deletion-declared');
  assert.equal(stateOf([
    event('1', 'quarantine', '2026-01-01'), event('2', 'release', '2026-02-01'),
  ]), 'active');
  assert.equal(stateOf([event('1', 'revoke', '2028-01-01')]), 'active');
  for (const events of [
    [event('1', 'declare-deleted', '2026-01-01')],
    [event('1', 'release', '2026-01-01')],
    [event('1', 'revoke', '2026-01-01'), event('2', 'release', '2026-02-01')],
  ])
    assert.throws(() => stateOf(events), { code: 'invalid-transition' });
  assert.throws(() => stateOf([event('1', 'revoke', '2026-01-01', { subjectId: 'typo' })]),
    { code: 'unknown-subject' });
});

test('every blocking state refuses use', () => {
  for (const events of [
    [event('1', 'revoke', '2026-01-01')],
    [event('1', 'quarantine', '2026-01-01')],
    [event('1', 'mark-deletion', '2026-01-01')],
  ]) {
    const engine = createRightsEngine({
      policy: { id: 'p', version: '1' }, now,
      catalog: { subjects: [{ id: 'a', kind: 'original' }], events },
    });
    const result = engine.decide({
      subjectId: 'a', use: 'consult', context: { commercial: false, remote: false },
    });
    assert.equal(result.outcome, 'denied');
  }
});

const catalog = (location) => ({
  subjects: [
    { id: 'a', kind: 'original', sha256: 'aa', location },
    { id: 'a-crop', kind: 'transformed', parents: ['a'], sha256: 'bb' },
    { id: 'a-tmp', kind: 'temporary', parents: ['a-crop'] },
    { id: 'twin', kind: 'original', sha256: 'cc' },
    { id: 'a-copy', kind: 'transformed', parents: ['a'], sha256: 'cc' },
    { id: 'set', kind: 'dataset', parents: ['a-crop', 'other'] },
    { id: 'other', kind: 'original' },
    { id: 'model', kind: 'model', parents: ['set'] },
    { id: 'unrelated-model', kind: 'model', parents: ['other'] },
    { id: 'black-box', kind: 'model' },
    { id: 'gap', kind: 'transformed', parents: ['lost'] },
  ],
  events: [event('1', 'revoke', '2026-01-01')],
});

test('plans a deletion through copies, datasets and models without deleting', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-rights-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'source.txt');
  await writeFile(file, 'synthetic');
  const plan = planDeletion({ catalog: catalog(file), now });
  assert.equal(plan.executed, false);
  assert.deepEqual(plan.items.map((i) => [i.subjectId, i.action]), [
    ['a', 'delete'], ['a-copy', 'keep-shared-content'], ['a-crop', 'delete'], ['a-tmp', 'delete'],
  ]);
  assert.deepEqual(plan.datasets.map((d) => d.subjectId), ['set']);
  assert.deepEqual(plan.models.map((m) => [m.subjectId, m.removable]), [['model', false]]);
  assert.deepEqual(plan.untraceableModels, ['black-box']);
  assert.deepEqual(plan.lineageGaps, [{ subjectId: 'gap', missingParent: 'lost' }]);
  assert.equal(plan.notice, MODEL_NOTICE);
  assert.equal(planDeletion({ catalog: catalog(file), now }).planId, plan.planId);
  assert.equal(await readFile(file, 'utf8'), 'synthetic');
  assert.deepEqual(await readdir(dir), ['source.txt']);
});

test('a requested subject is planned, and an unknown one is an error', () => {
  const subjects = [{ id: 'a', kind: 'original' }];
  const plan = planDeletion({ catalog: { subjects }, now, subjectIds: ['a'] });
  assert.equal(plan.items[0].reason, 'requested');
  assert.throws(() => planDeletion({ catalog: { subjects }, now, subjectIds: ['b'] }),
    { code: 'unknown-subject' });
});

test('adapts real UFD records and split plans without granting training', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-rights-'));
  const server = createUfdServer({ dataDir: dir });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await rm(dir, { recursive: true, force: true });
  });
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/local/import?folder=Set&name=a.txt&type=text`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' },
      body: 'synthetic',
    },
  );
  assert.equal(response.status, 201);
  const library = datasetLibrary(dir, workspace(dir, new Map([['Local', {}]])));
  const [row] = (await library.list('Set')).records;
  const subject = subjectFromUfdRow(row, { recordedAt: '2026-01-01' });
  const subjects = [subject, ...lineageFromUfd({
    plans: [{ id: 's1', rows: [{ id: row.id, partition: 'train' }, { id: 't', partition: 'test' }] }],
    runs: [{ id: 'r1', splitId: 's1', artifact: { sha256: 'ff' } }, { id: 'r2', splitId: 's1' }],
  })];
  const engine = createRightsEngine({
    policy: { id: 'p', version: '1' }, catalog: { subjects }, now,
  });
  const decide = (use, extra = {}) => engine.decide({
    subjectId: row.id, use, context: { commercial: false, remote: false, ...extra },
  }).outcome;
  assert.equal(decide('consult'), 'allowed');
  assert.equal(decide('train'), 'review-required');
  assert.equal(decide('redistribute'), 'denied');
  assert.equal(decide('consult', { remote: true }), 'review-required');
  assert.equal(decide('consult', { commercial: true }), 'denied');
  const plan = planDeletion({ catalog: { subjects }, now, subjectIds: [row.id] });
  assert.deepEqual(plan.models.map((m) => m.subjectId), ['ufd-run:r1']);

  const claimed = subjectFromUfdRow(
    { id: 'x', license: 'CC0-1.0', rights: 'eligible', source: 'GBIF' }, { recordedAt: NOW });
  assert.deepEqual(claimed.statements, []);
});

test('copies of a source declared deleted are still planned', () => {
  const subjects = [
    { id: 'a', kind: 'original' }, { id: 'copy', kind: 'temporary', parents: ['a'] },
  ];
  const events = [
    event('1', 'mark-deletion', '2026-01-01'), event('2', 'declare-deleted', '2026-01-01'),
  ];
  for (const order of [events, [...events].reverse()]) {
    const plan = planDeletion({ catalog: { subjects, events: order }, now });
    assert.deepEqual(plan.items.map((i) => [i.subjectId, i.action]),
      [['a', 'already-declared'], ['copy', 'delete']]);
  }
});

test('A006-01 quarantine keeps expiry actionable through the entire lineage', () => {
  const input = catalog();
  input.subjects[0].retention = { expiresAt: '2026-01-01' };
  input.events = [event('q', 'quarantine', '2026-02-01')];
  const plan = planDeletion({ catalog: input, now });
  assert.equal(plan.executed, false);
  assert.deepEqual(plan.items.map((item) => [item.subjectId, item.action]), [
    ['a', 'delete'], ['a-copy', 'keep-shared-content'], ['a-crop', 'delete'], ['a-tmp', 'delete'],
  ]);
  assert.deepEqual([plan.items[0].state, plan.items[0].reason], ['quarantined', 'expired']);
  assert.deepEqual(plan.datasets.map(({ subjectId }) => subjectId), ['set']);
  assert.deepEqual(plan.models.map(({ subjectId }) => subjectId), ['model']);
});

test('retention of a pretrained revision requires exact evidence and a later grant cannot overturn a denial', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { datasetRights } = await import('../src/rights/service.mjs');
  const { provenanceLedger } = await import('../src/provenance/ledger.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'ufd-base-rights-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const state = { splits: {} };
  const library = { state: async () => state, exclusive: async (run) => run(state) };
  const open = () => datasetRights(library, provenanceLedger(dir));
  let rights = open();
  const base = { id: 'test-base', revision: 'r1', sha256: 'a'.repeat(64), license: 'MIT' };
  const row = { id: 'a', sha256: 'b'.repeat(64), rights: 'private-use-only' };
  const inputs = [{ folder: 'Fixture', rows: [row], externalModel: base }];
  const statement = { confirmed: true, proof: 'license-verification', reference: 'Evidence for the fixture revision', effect: 'grant' };
  await assert.rejects(() => rights.outputRights(inputs), /Model revision rights.*review-required/);
  assert.equal((await rights.recordBase(base, statement)).retained, 'allowed');
  await rights.outputRights(inputs);
  await assert.rejects(() => rights.outputRights([{ ...inputs[0], externalModel: { ...base, revision: 'r2' } }]), /review-required/);
  assert.equal((await rights.recordBase(base, { ...statement, effect: 'deny' })).retained, 'denied');
  rights = open();
  assert.equal((await rights.recordBase(base, statement)).retained, 'denied');
  await assert.rejects(() => rights.outputRights(inputs), /Model revision rights.*denied/);
});
