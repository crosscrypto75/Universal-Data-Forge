// Non-regression for DOT-UFD-001 C011-01 to 03 and T011-04. Simulated engine; temporary stores.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPlan, fileStore, ufdTrainingEngine } from '../src/experiment-orchestrator/index.mjs';
import { alice, approve, campaign, drive, hash, launch, setup, SPLITS }
  from '../test-support/orchestrator-fixtures.mjs';

const runs = async (c) => (await c.orchestrator.provenance(c.id)).nodes.filter((n) => n.type === 'run');

test('C011-01: a replaced plan or a rerun does not rewrite an earlier attempt', async () => {
  const c = await setup({ spec: { seeds: [1] } });
  await launch(c);
  await drive(c);
  const [old] = await runs(c);
  const next = campaign({ seeds: [1], acceptance: [{ metric: 'accuracy', min: 0.6 }] });
  await c.orchestrator.replacePlan(c.id, { ...next, ...alice });
  assert.deepEqual((await runs(c))[0], old);
  assert.equal(old.environment.approvedBy, 'alice');
  await approve(c.orchestrator, c.id);
  await c.orchestrator.start(c.id);
  await c.orchestrator.rerun(c.id, c.ids[0], { ...alice, reason: 'new criteria' });
  await c.orchestrator.resume(c.id, alice).catch(() => {});
  await drive(c);
  const [first, second] = await runs(c);
  assert.deepEqual(first, old);
  assert.equal(second.environment.planFingerprint, next.plan.planFingerprint);
  assert.equal(second.environment.acceptance, JSON.stringify([{ metric: 'accuracy', min: 0.6 }]));
});

test('C011-02: a running experiment counts once against the experiment budget', async () => {
  const c = await setup({ spec: { seeds: [1, 2, 3], budgets: { maxConcurrent: 3, maxExperiments: 2 } } });
  await launch(c);
  const status = await c.orchestrator.status(c.id);
  assert.deepEqual(status.counts, { running: 2, queued: 1 });
  assert.equal(status.experiments[2].waiting, 'experiment-budget');
});

test('C011-03: a state that could not be read back is refused and the previous one kept', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ufd-011-limit-'));
  try {
    const store = fileStore(directory, { maxBytes: 4096 });
    await store.transaction((s) => { s.note = 'small'; });
    const before = (await stat(join(directory, 'orchestrator.json'))).size;
    // Two bytes per character: the limit is on bytes.
    for (const note of ['a'.repeat(4096), 'é'.repeat(2100)])
      await assert.rejects(store.transaction((s) => { s.note = note; }), { code: 'store-full' });
    assert.equal((await stat(join(directory, 'orchestrator.json'))).size, before);
    assert.equal((await fileStore(directory, { maxBytes: 4096 }).read()).note, 'small');
    await store.transaction((s) => { s.note = 'after'; });
    assert.equal((await store.read()).note, 'after');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('C011-03: nothing is launched into a nearly full store', async () => {
  const c = await setup({ spec: { seeds: [1] } });
  c.store.maxBytes = 100;
  await launch(c);
  const status = await c.orchestrator.status(c.id);
  assert.equal(status.experiments[0].waiting, 'store-nearly-full');
  assert.equal(c.engine.runs.size, 0);
});

test('T011-04: a fixed target serves one architecture only', async () => {
  const calls = [];
  const client = { get: async () => ({ engines: [{ id: 'ufd-cpu-png', runnable: true, devices: ['cpu'] }] }),
    post: async (path, body) => { calls.push({ path, body }); return { id: 'fixture' }; } };
  const target = { folder: 'f', splitId: 's', engine: 'ufd-cpu-png', classes: ['a', 'b'], device: 'cpu' };
  const engine = ufdTrainingEngine({ client, target, parameterNames: { epochs: 'epochs' } });
  const request = (architecture) => ({ architecture, device: 'cpu', seed: 1, config: { epochs: 1 }, maxSeconds: 20 });
  assert.equal((await engine.validate(request({ id: 'ufd-cpu-png' }))).ok, true);
  for (const other of [{ id: 'resnet18' }, { id: 'ufd-cpu-png', version: '2' }, undefined]) {
    assert.deepEqual(await engine.validate(request(other)), { ok: false, reason: 'architecture-not-served' });
    await assert.rejects(engine.submit(request(other)), { definite: true });
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(engine.binding, { architecture: { id: 'ufd-cpu-png' }, engine: 'ufd-cpu-png' });
});

test('T011-04: a run reporting another engine is not evidence', async () => {
  const c = await setup({ spec: { seeds: [1] } });
  c.engine.binding = { architecture: { id: 'linear' }, engine: 'expected' };
  const status0 = c.engine.status;
  c.engine.status = async (id) => {
    const found = await status0(id);
    return { ...found, executed: { ...found.executed, engine: 'other' } };
  };
  await launch(c);
  const status = await drive(c);
  assert.ok(status.blocks.includes('engine-mismatch'));
  assert.equal((await c.orchestrator.assess(c.id)).models[0].status, 'not-evaluable');
});

test('only one validation split is accepted', () => {
  const planSplits = [...SPLITS, { id: 'split-val-2', datasetId: 'plants', role: 'validation', digest: hash('v2') }];
  const input = campaign({ planSplits });
  assert.throws(() => checkPlan(input.manifest, input.plan), { code: 'invalid-plan' });
});

const bound = (name) => ({ architecture: { id: name }, engine: name });

test('review: recovery submits nothing under a stale approval', async () => {
  const c = await setup({ spec: { seeds: [1] } });
  c.engine.binding = bound('linear');
  c.engine.fail('submit');
  await launch(c);
  c.engine.binding = bound('other');
  await c.restart().recover();
  assert.equal(c.engine.runs.size, 0);
});

test('review: a checkpoint is not continued under another binding', async () => {
  const c = await setup({ spec: { seeds: [1] } });
  c.engine.binding = bound('linear');
  await launch(c);
  c.engine.advance(1);
  await c.orchestrator.tick();
  await c.orchestrator.suspend(c.id, c.ids[0], alice);
  await c.orchestrator.tick();
  await c.orchestrator.pause(c.id, alice);
  c.engine.binding = bound('other');
  await c.orchestrator.replacePlan(c.id, { ...c.input, ...alice });
  await approve(c.orchestrator, c.id);
  await c.orchestrator.start(c.id);
  await c.orchestrator.resumeExperiment(c.id, c.ids[0], alice);
  await c.orchestrator.tick();
  assert.ok((await c.orchestrator.status(c.id)).blocks.includes('engine-mismatch'));
  assert.equal([...c.engine.runs.values()][0].state, 'cancelled');
});

test('review: provenance keeps the launch engine, and older attempts keep their latest results', async () => {
  const c = await setup({ spec: { seeds: [1] } });
  await launch(c);
  await drive(c);
  const [old] = await runs(c);
  c.engine.id = 'other-engine';
  assert.deepEqual((await runs(c))[0], old);
  await c.store.transaction((s) => {
    for (const x of Object.values(s.campaigns[c.id].experiments))
      for (const a of x.attempts) { delete a.results; delete a.context; }
  });
  const [legacy] = await runs(c);
  assert.equal(legacy.environment.artifactSha256, old.environment.artifactSha256);
  assert.equal(legacy.environment.approvedBy, 'unknown');
});

test('review: a stale approval is said, and a full store still stops what runs', async () => {
  const waiting = await setup({ spec: { seeds: [1, 2] } });
  await launch(waiting);
  waiting.engine.binding = bound('other');
  await drive(waiting, 2);
  assert.equal((await waiting.orchestrator.status(waiting.id)).experiments[1].waiting, 'approval-required');

  const c = await setup({ spec: { seeds: [1] } });
  await launch(c);
  const transaction = c.store.transaction;
  c.store.transaction = async () => { throw Object.assign(new Error('store-full'), { code: 'store-full' }); };
  await assert.rejects(c.orchestrator.tick(), { code: 'store-full' });
  assert.equal([...c.engine.runs.values()][0].state, 'cancelled');
  c.store.transaction = transaction;
  c.store.maxBytes = 100;
  await assert.rejects(c.orchestrator.register(campaign({ id: 'campaign-b' })), { code: 'store-full' });
});

test('review: two planned names never map to one setting', () => {
  assert.throws(() => ufdTrainingEngine({ client: {}, target: { engine: 'e' },
    parameterNames: { accumulation: 'accumulation', microSteps: 'accumulation' } }), { code: 'ambiguous-parameter' });
});
