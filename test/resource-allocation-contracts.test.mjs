// Contracts with the real neighbouring modules, imported from their worktrees, never copied or merged.
// Set UFD_SIBLINGS to the directory of the worktrees.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { provenanceLedger } from '../src/provenance/ledger.mjs';
import { createAllocationAuthority, fromUfd009, inferenceResources, ledgerSink,
  trainingEngine } from '../src/resource-allocation/index.mjs';
import { request, setup } from '../test-support/resource-allocation-fixtures.mjs';

const root = process.env.UFD_SIBLINGS;
const skip = root ? false : 'UFD_SIBLINGS is not set';
const load = (mission, path) => import(pathToFileURL(join(root, mission, path)).href);
const architecture = { id: 'linear', revision: 'r1' };

test('UFD-009: a real discovery of this host feeds admission, and grants nothing by itself', { skip,
  timeout: 120_000 }, async (t) => {
  const planner = await load('ufd-009', 'src/resource-planner/index.mjs');
  const provider = async () => {
    const found = await planner.discover(planner.defaultProviders());
    return fromUfd009(found.inventory ?? found, { observedAt: Date.now() });
  };
  const path = join(await mkdtemp(join(tmpdir(), 'ufd-alloc-009-')), 'allocation.db');
  const authority = createAllocationAuthority({ path, inventory: provider,
    policy: { version: '1', envelope: { ram: 64 * 1024 ** 2, cpu: 1000 }, margins: { ram: 0.1 },
      maxInventoryAgeMs: 120_000 } });
  t.after(() => authority.close());
  const seen = (await authority.getAvailableCapacity()).resources;
  assert.equal(seen.ram.status, 'ok', JSON.stringify(seen));
  assert.ok(seen.ram.total > 0 && seen.ram.available <= seen.ram.total);
  const r = await authority.requestReservation(request('a', { demands: { ram: { min: 1024 ** 2 }, cpu: { min: 500 } } }));
  assert.equal(r.state, 'reserved', r.reasons.join());
});

test('UFD-011 and UFD-013 compete for one authority', { skip }, async (t) => {
  const training = await load('ufd-011', 'test-support/orchestrator-fixtures.mjs');
  const inference = await load('ufd-013', 'test-support/deployment-fixtures.mjs');
  const c = await setup({ policy: { envelope: { ram: 100 } } });
  t.after(c.close);
  const serving = await inference.setup({ resources: inferenceResources(c.authority,
    { engine: { id: 'simulated', version: '1' }, architecture }) });
  await serving.deployment('one');
  const instance = await serving.manager.start('one', { ...inference.admin, key: 'k1' });
  assert.equal(instance.state, 'ready', instance.reason);
  assert.equal((await c.authority.getAvailableCapacity()).resources.ram.reserved, 10);

  const { simulatedEngine } = await load('ufd-011', 'src/experiment-orchestrator/index.mjs');
  const engine = simulatedEngine();
  const wrapped = trainingEngine(c.authority, engine, { demands: { ram: { min: 95 } }, architecture });
  const campaign = await training.setup({ spec: { seeds: [1] }, options: { engine: wrapped } });
  await training.launch(campaign);
  await campaign.orchestrator.tick();
  assert.equal(engine.runs.size, 0, 'nothing runs without a reservation');

  await serving.manager.stop(instance.id, inference.admin);
  await campaign.orchestrator.tick();
  assert.equal(engine.runs.size, 1);
  assert.equal((await c.authority.getAvailableCapacity()).resources.ram.reserved, 95);
  const refused = await serving.manager.start('one', { ...inference.admin, key: 'k2' });
  assert.equal(refused.state, 'waiting');
  assert.match(refused.reason, /insufficient/);

  const status = await training.drive(campaign);
  assert.equal(status.experiments[0].state, 'completed', JSON.stringify(status.experiments));
  await serving.manager.sweep();
  assert.equal((await serving.manager.inspect(inference.admin)).instances[refused.id].state, 'ready');
  assert.deepEqual(c.authority.listReservations().filter((r) => r.state === 'active').map((r) => r.owner), ['ufd-013']);
});

test('UFD-007: decisions are appended to the provenance ledger without being changed', async (t) => {
  const c = await setup();
  t.after(c.close);
  const r = await c.authority.requestReservation(request('a'));
  const before = c.authority.getAllocationHistory();
  const dataDir = join(await mkdtemp(join(tmpdir(), 'ufd-alloc-007-')), 'data');
  const ledger = provenanceLedger(dataDir);
  const sent = await c.authority.publishEvents(ledgerSink(ledger));
  assert.deepEqual(sent, { published: before.length, pending: 0 });
  const { entries } = await ledger.snapshot();
  assert.equal(entries.at(-1).body.kind, 'resource-allocation');
  assert.equal(entries.at(-1).body.value.hash, before.at(-1).hash);
  const after = c.authority.getAllocationHistory();
  assert.deepEqual(after.map(({ anchor, ...e }) => e), before.map(({ anchor, ...e }) => e));
  assert.ok(after.every((e) => e.anchor?.startsWith('ufd-ledger:')));
  assert.equal(c.authority.inspectReservation(r.id, { owner: 'training' }).state, 'reserved');
});
