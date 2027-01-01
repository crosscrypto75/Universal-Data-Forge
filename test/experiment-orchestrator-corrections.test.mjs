// Non-regression for DOT-UFD-001 C011-01 to 03 and T011-04. Simulated engine; temporary stores.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPlan, createOrchestrator, fileStore, simulatedEngine, ufdTrainingEngine } from '../src/experiment-orchestrator/index.mjs';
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

test('cycle 3: another engine neither forgets, queries, stops nor relaunches an existing run', async () => {
  for (const lost of [true, false]) {
    const first = simulatedEngine({ capabilities: { reliableLookup: true } });
    first.binding = bound('x');
    const c = await setup({ spec: { seeds: [1] }, options: { engine: first } });
    if (lost) first.fail('submit', { after: true });
    await launch(c);
    const other = simulatedEngine({ capabilities: { reliableLookup: true } });
    other.binding = bound('y');
    const next = createOrchestrator({ ...c.deps, engine: other });
    await next.recover();
    await next.tick();
    const x = async () => (await next.status(c.id)).experiments[0];
    assert.equal((await x()).state, 'unknown');
    assert.ok((await x()).reservation);
    await assert.rejects(next.rerun(c.id, c.ids[0], { ...alice, reason: 'r' }), { code: 'invalid-transition' });
    await assert.rejects(next.replacePlan(c.id, { ...c.input, ...alice }));
    if (!lost) await assert.rejects(next.resolveUnknown(c.id, c.ids[0], { ...alice, runId: 'sim-1' }),
      { code: 'engine-mismatch' });
    assert.equal(other.runs.size, 0);
    assert.equal([...first.runs.values()][0].state, 'running');
    // The original engine reconciles it.
    const back = c.restart();
    await back.recover();
    await back.tick();
    assert.equal((await back.status(c.id)).experiments[0].state, 'running');
  }
});

test('cycle 3: a full store stops uncertain runs and runs it cannot record, and confirms nothing', async () => {
  const full = async () => { throw Object.assign(new Error('store-full'), { code: 'store-full' }); };
  const c = await setup({ spec: { seeds: [1] } });
  await launch(c);
  const status = c.engine.status;
  c.engine.status = async () => ({ state: 'unknown' });
  await c.orchestrator.tick();
  c.engine.status = status;
  c.store.transaction = full;
  await assert.rejects(c.orchestrator.tick(), { code: 'store-full' });
  assert.equal([...c.engine.runs.values()][0].state, 'cancelled');
  const x = (await c.orchestrator.status(c.id)).experiments[0];
  assert.equal(x.state, 'unknown');
  assert.ok(x.reservation);

  const d = await setup({ spec: { seeds: [1] } });
  await approve(d.orchestrator, d.id);
  await d.orchestrator.start(d.id);
  const transaction = d.store.transaction;
  const submit = d.engine.submit;
  d.engine.submit = async (...args) => { const answer = await submit(...args); d.store.transaction = full; return answer; };
  await assert.rejects(d.orchestrator.tick(), { code: 'store-full' });
  d.store.transaction = transaction;
  assert.equal([...d.engine.runs.values()][0].state, 'cancelled');
  assert.ok((await d.orchestrator.status(d.id)).experiments[0].reservation);
});

test('cycle 3: the receipt carries the architecture version, and none is invented', async () => {
  const c = await setup({ spec: { seeds: [1] } });
  await launch(c);
  assert.ok(!('architectureVersion' in (await runs(c))[0].environment));
  await c.store.transaction((s) => {
    for (const x of Object.values(s.campaigns[c.id].experiments)) x.architecture = { id: 'linear', version: '7' };
  });
  assert.equal((await runs(c))[0].environment.architectureVersion, '7');
});

test('a checkpoint resume under another engine records no attempt and never touches its runs', async () => {
  const first = simulatedEngine();
  first.binding = bound('x');
  const c = await setup({ spec: { seeds: [1] }, options: { engine: first } });
  await launch(c);
  first.advance(1);
  await c.orchestrator.tick();
  await c.orchestrator.suspend(c.id, c.ids[0], alice);
  await c.orchestrator.tick();
  const other = simulatedEngine();
  other.binding = bound('y');
  await other.submit({ experimentId: 'other', config: {}, seed: 9, splits: SPLITS }, { idempotencyKey: 'unrelated' });
  const calls = [];
  for (const m of ['status', 'stop', 'resume', 'submit']) {
    const original = other[m];
    other[m] = (...args) => { calls.push(m); return original(...args); };
  }
  const next = createOrchestrator({ ...c.deps, engine: other });
  await next.pause(c.id, alice);
  await next.replacePlan(c.id, { ...c.input, ...alice });
  await approve(next, c.id);
  await next.start(c.id);
  await next.resumeExperiment(c.id, c.ids[0], alice);
  const history = structuredClone((await next.status(c.id)).experiments[0].attempts);
  await next.tick();
  await next.recover();
  const held = (await next.status(c.id)).experiments[0];
  assert.deepEqual(held.attempts, history);
  assert.equal(held.waiting, 'engine-mismatch');
  assert.equal(held.state, 'suspended');
  await next.cancel(c.id, alice);
  assert.deepEqual(calls, []);
  assert.equal([...other.runs.values()][0].state, 'running');

  // A record already written by the defective version: the latest attempt claims the other engine.
  await c.store.transaction((s) => {
    const x = s.campaigns[c.id].experiments[c.ids[0]];
    x.attempts.push({ ...x.attempts[0], number: 2, closed: false, resumeOf: x.runId,
      context: { ...x.attempts[0].context, engine: { ...x.attempts[0].context.engine, binding: bound('y') } } });
    x.state = 'unknown';
    s.campaigns[c.id].status = 'running';
  });
  await next.recover();
  await next.tick();
  assert.deepEqual(calls, []);
  assert.equal((await next.status(c.id)).experiments[0].state, 'unknown');
});
