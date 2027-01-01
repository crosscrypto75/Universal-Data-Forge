// REAL integration: the existing Training Manager trains tiny CPU models on synthetic images.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { createUfdServer } from '../src/web-app.mjs';
import { workspace } from '../src/workspace.mjs';
import { datasetLibrary } from '../src/dataset-library.mjs';
import { splitService } from '../src/dataset-splits.mjs';
import { loadProvenance } from '../src/provenance/index.mjs';
import { createOrchestrator, fileStore, loopbackClient, ufdSplitAuthority, ufdTrainingEngine }
  from '../src/experiment-orchestrator/index.mjs';
import { alice, approve, campaign } from '../test-support/orchestrator-fixtures.mjs';
import { zipOf } from '../test-support/import-fixtures.mjs';

function png(category, example) {
  const size = 24;
  const chunk = (type, bytes) => {
    const payload = Buffer.concat([Buffer.from(type), bytes]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(bytes.length);
    frame.writeUInt32BE(crc32(payload), 4);
    return Buffer.concat([frame.subarray(0, 4), payload, frame.subarray(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const scan = Buffer.alloc(size * (1 + size * 3));
  let noise = example + category * 100;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) for (let c = 0; c < 3; c++) {
    noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
    scan[y * (1 + size * 3) + 1 + x * 3 + c] = (category ? [167, 72, 46] : [58, 162, 52])[c] + (noise >>> 24) % 81 - 40;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]);
}

async function prepare(t, { grant = true } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ufd-orchestrator-real-'));
  const server = createUfdServer({ dataDir });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const client = loopbackClient(`http://127.0.0.1:${server.address().port}`);
  const folder = 'Classification';
  const classes = ['foliage', 'soil'];
  const sample = classes.flatMap((category, index) => [0, 1, 2, 3].map((i) => ({
    name: `${category}-${i}.png`, category, data: png(index, i + 1),
    partition: i < 2 ? 'train' : i === 2 ? 'validation' : 'test' })));
  const imported = await fetch(`http://127.0.0.1:${server.address().port}/api/local/import-zip?folder=${folder}`, {
    method: 'POST', body: zipOf(sample.map(({ name, data }) => ({ name, data }))),
    headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' } });
  assert.equal(imported.status, 200);
  const { records } = await client.get(`datasets/files?folder=${folder}`);
  const assignments = {};
  for (const { name, category, partition } of sample) {
    const row = records.find((item) => item.title === name);
    await client.post('datasets/annotation', { folder, id: row.id, version: 0, author: 'Fixture', status: 'verified',
      fields: { class: category, ...(partition === 'test' ? { identification: `withheld-${category}` } : {}) }, labels: [] });
    assignments[row.id] = partition;
  }
  const draft = await client.post('datasets/split',
    { folder, mode: 'manual', privateUse: true, ratios: { train: 50, validation: 25, test: 25 }, assignments });
  await client.post('datasets/split/lock', { folder, id: draft.id, reviewed: true });
  if (grant) await client.post('datasets/rights', { folder, all: true, confirmed: true, effect: 'grant',
    reference: 'Synthetic fixtures owned by the test', uses: ['train', 'validate'] });

  const splits = splitService(datasetLibrary(dataDir, workspace(dataDir, [], true)));
  const selection = () => splits.trainingSelection(folder);
  const authority = ufdSplitAuthority({ selection, classes, splitId: draft.id,
    authorize: async (_action, actor) => actor === 'alice' });
  const planSplits = [];
  for (const role of ['train', 'validation']) {
    const found = await authority.split(draft.id, role);
    planSplits.push({ id: draft.id, datasetId: 'plants', role, digest: found.digest });
  }
  const target = { folder, splitId: draft.id, engine: 'ufd-cpu-png', classes, device: 'cpu' };
  // The fixtures' architecture is declared as the one this target serves.
  const engine = ufdTrainingEngine({ client, target, architecture: { id: 'linear' },
    parameterNames: { epochs: 'epochs', batchSize: 'batchSize', learningRate: 'learningRate' } });
  const input = campaign({ seeds: [7, 8], planSplits, datasetVersion: (await selection()).datasetVersion,
    configuration: { epochs: 30, batchSize: 2, learningRate: 0.025 },
    budgets: { maxExperimentSeconds: 120 }, hardware: { maxRamBytes: 2 ** 30, storageBytes: 2 ** 30 },
    estimate: { ramBytes: 2 ** 20, storageBytes: 2 ** 20 } });
  const store = fileStore(join(dataDir, '.ufd-orchestrator'));
  const deps = { store, engine, authority, capacity: async () => ({ ramBytes: 2 ** 30 }) };
  const orchestrator = createOrchestrator(deps);
  const id = await orchestrator.register(input);
  const ids = input.plan.experiments.map((x) => x.id);
  return { orchestrator, client, engine, deps, id, ids, draft, classes };
}

async function until(c, predicate, message) {
  for (let i = 0; i < 6000; i++) {
    await c.orchestrator.tick();
    const status = await c.orchestrator.status(c.id);
    if (predicate(status)) return status;
    await wait(5);
  }
  assert.fail(message);
}

test('a campaign is trained, suspended, resumed and recorded through the existing Training Manager',
  { timeout: 120_000 }, async (t) => {
    const c = await prepare(t);
    const need = await c.orchestrator.requirements(c.id);
    assert.ok(need.acknowledge.includes('unmetered-cost'));
    await approve(c.orchestrator, c.id);
    await c.orchestrator.start(c.id);
    await c.orchestrator.tick();
    let status = await c.orchestrator.status(c.id);
    const runId = status.experiments[0].runId;
    assert.ok(runId, JSON.stringify(status.experiments[0]));
    for (let i = 0; (await c.client.get(`training/runs/${runId}`)).completedEpoch < 1; i++) {
      assert.ok(i < 2000, 'no checkpoint');
      await wait(2);
    }
    await c.orchestrator.pause(c.id, { ...alice, suspendActive: true });
    status = await until(c, (s) => !['running', 'stopping'].includes(s.experiments[0].state), 'no suspension');
    assert.equal(status.experiments[0].state, 'suspended', 'the run finished before it could be suspended');
    await c.orchestrator.resume(c.id, alice);
    await c.orchestrator.resumeExperiment(c.id, c.ids[0], alice);
    status = await until(c, (s) => s.status === 'completed', 'campaign did not complete');
    assert.deepEqual(status.experiments.map((x) => x.state), ['completed', 'completed']);
    assert.equal(status.experiments[0].runId, runId);
    assert.equal(status.experiments[0].attempts.length, 2);
    assert.equal((await c.client.get('training/runs')).length, 2);
    assert.equal(status.experiments[0].evidence, 'validation');
    assert.equal(status.experiments[0].epochs.length, 30);
    assert.equal(status.budget.cost.consumed, 0);
    assert.equal(status.budget.cost.unknownEntries, 3);
    assert.equal(status.budget.cost.remaining, null);

    const { models } = await c.orchestrator.assess(c.id);
    assert.deepEqual(models.map((m) => m.status), ['eligible', 'eligible'], JSON.stringify(models));
    const graph = loadProvenance(await c.orchestrator.provenance(c.id));
    assert.ok(graph);
  });

test('a run refused for missing dataset rights is a recorded failure, not a launch', { timeout: 60_000 }, async (t) => {
  const c = await prepare(t, { grant: false });
  await approve(c.orchestrator, c.id);
  await c.orchestrator.start(c.id);
  const status = await until(c, (s) => s.status === 'completed', 'not settled');
  assert.deepEqual(status.experiments.map((x) => x.failure), ['submission-refused', 'submission-refused']);
  assert.equal((await c.client.get('training/runs')).length, 0);
});

test('an answer lost by the real manager is reconciled without a second run', { timeout: 120_000 }, async (t) => {
  const c = await prepare(t);
  let lose = true;
  const engine = { ...c.engine, submit: async (...args) => {
    const answer = await c.engine.submit(...args);
    if (lose) { lose = false; throw new Error('connection reset'); }
    return answer;
  } };
  const orchestrator = createOrchestrator({ ...c.deps, engine });
  await approve(orchestrator, c.id);
  await orchestrator.start(c.id);
  await orchestrator.tick();
  assert.equal((await orchestrator.status(c.id)).experiments[0].state, 'unknown');
  const restarted = { ...c, orchestrator: createOrchestrator({ ...c.deps, engine }) };
  await restarted.orchestrator.recover();
  assert.ok((await restarted.orchestrator.status(c.id)).experiments[0].runId);
  await until(restarted, (s) => s.status === 'completed', 'campaign did not complete');
  assert.equal((await c.client.get('training/runs')).length, 2);
});

test('the loopback client refuses a remote address', () => {
  assert.throws(() => loopbackClient('http://example.com'), { code: 'invalid-engine' });
});
