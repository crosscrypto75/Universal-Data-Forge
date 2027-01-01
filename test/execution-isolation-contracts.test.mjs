// Contracts with the real neighbouring modules, imported from their worktrees, never copied or merged.
// Set UFD_SIBLINGS to the directory of the worktrees. Sandboxes are REAL Windows Job Objects.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { provenanceLedger } from '../src/provenance/ledger.mjs';
import { createSandboxManager, ledgerSink, modelReference, sandboxedInferenceEngine, sandboxedTrainingEngine,
  windowsAdapter } from '../src/execution-isolation/index.mjs';
import { architecture, engine, sha, workspace } from '../test-support/execution-isolation-fixtures.mjs';
import { windowsPolicy } from '../test-support/sandbox-programs.mjs';

const root = process.env.UFD_SIBLINGS;
const skip = !root ? 'UFD_SIBLINGS is not set' : process.platform !== 'win32' && 'Windows only';
const url = (mission, path) => pathToFileURL(join(root, mission, path)).href;
const load = (mission, path) => import(url(mission, path));
const adapter = windowsAdapter();
const MiB = 1024 ** 2;
const source = (name) => fileURLToPath(new URL(`../src/execution-isolation/workers/${name}`, import.meta.url));

/** A real UFD-014 authority over a synthetic inventory. */
async function world(t, { engines, limits, envAllow, ram = 1024 * MiB } = {}) {
  const space = await workspace();
  const { createAllocationAuthority } = await load('ufd-014', 'src/resource-allocation/index.mjs');
  const reservations = createAllocationAuthority({ path: join(space.root, 'allocation.db'),
    isOperator: (n) => n === 'alice',
    policy: { version: '1', envelope: { ram, cpu: 4000 }, margins: { ram: 0 }, maxInventoryAgeMs: 600_000 },
    inventory: async () => ({ observedAt: Date.now(), source: 'simulated',
      resources: { ram: { total: ram, available: ram }, cpu: { total: 4000 } }, devices: {} }) });
  const scratch = join(space.root, 'data', 'scratch');
  await mkdir(scratch, { recursive: true });
  const config = { dataDir: space.dataDir, adapter, reservations, policy: windowsPolicy(space.root,
    { ...(engines ? { engines } : {}), ...(limits ? { limits } : {}), ...(envAllow ? { envAllow } : {}) }) };
  // The host states that these engines read this format as data. The UFD-014 test model uses it.
  config.policy.engines = config.policy.engines.map((e) => ({ ...e, dataFormats: ['ufd-json', 'json'] }));
  const manager = createSandboxManager(config);
  t.after(async () => { await manager.close(); reservations.close(); });
  return { ...space, scratch, reservations, manager, config };
}
const ramHeld = async (w) => (await w.reservations.getAvailableCapacity()).resources.ram.reserved;

test('UFD-014: binding, token generation, confirmed release', { skip, timeout: 200_000 }, async (t) => {
  const w = await world(t);
  const model = w.model;
  const held = await w.reservations.requestReservation({ owner: 'training', key: 'k', consumer: 'training', task: 't',
    workload: 'training', engine, architecture, reference: modelReference(model),
    demands: { ram: { min: 128 * MiB }, cpu: { min: 500 } } });
  assert.equal(held.state, 'reserved');
  const base = { owner: 'training', engine, architecture, model,
    reservation: { id: held.id, owner: 'training', fence: held.fence } };
  const wrong = await w.manager.prepare({ ...base, key: 'wrong', architecture: { id: 'linear', revision: 'r2' } });
  await assert.rejects(w.manager.start(wrong.id, { token: held.token }), { code: 'reservation-mismatch' });
  const stale = await w.manager.prepare({ ...base, key: 'stale' });
  await assert.rejects(w.manager.start(stale.id, { token: 'f'.repeat(64) }), { code: 'not-owner' });
  assert.equal((await w.reservations.inspectReservation(held.id, { owner: 'training' })).state, 'reserved');
  const run = await w.manager.prepare({ ...base, key: 'run' });
  await w.manager.start(run.id, { token: held.token });
  assert.equal((await w.reservations.inspectReservation(held.id, { owner: 'training' })).state, 'active');
  assert.equal(w.manager.status(run.id).restrictions.limits.memoryBytes, 128 * MiB, 'never more than reserved');
  // A consumer that only asks for a release keeps the capacity; the observed stop gives it back.
  await w.reservations.releaseReservation({ id: held.id, owner: 'training', token: held.token });
  assert.equal(await ramHeld(w), 128 * MiB);
  const end = await w.manager.requestStop(run.id, { timeoutMs: 30_000 });
  assert.deepEqual([end.state, end.release], ['stopped', 'done']);
  assert.equal(await ramHeld(w), 0);
});

test('UFD-014 reconcile uses the probe: capacity returns only for an observed stop', { skip, timeout: 200_000 }, async (t) => {
  const w = await world(t);
  const held = await w.reservations.requestReservation({ owner: 'training', key: 'k', consumer: 'training', task: 't',
    workload: 'training', engine, architecture, demands: { ram: { min: 128 * MiB } } });
  let handle;
  await w.manager.close();
  const manager = createSandboxManager({ ...w.config,
    adapter: { ...adapter, launch: async (spec) => (handle = await adapter.launch(spec)) } });
  t.after(() => manager.close());
  const { id } = await manager.prepare({ owner: 'training', key: 'k', engine, architecture,
    reservation: { id: held.id, owner: 'training', fence: held.fence } });
  await manager.start(id, { token: held.token });
  handle.abandon();
  await manager.wait(id);
  const first = await w.reservations.reconcile({ probe: manager.probe });
  assert.deepEqual(first.released, []);
  assert.equal(await ramHeld(w), 128 * MiB);
  await assert.doesNotReject(manager.reconcile());
  assert.equal(manager.status(id).state, 'unknown');
});

test('UFD-013: the real CPU engine loads and answers inside the sandbox', { skip, timeout: 300_000 }, async (t) => {
  const inner = (await load('ufd-013', 'src/deployment-inference/index.mjs'));
  const fixtures = await load('ufd-013', 'test-support/deployment-fixtures.mjs');
  const trained = await (await load('ufd-013', 'test-support/trained-model.mjs')).trainModel();
  t.after(trained.close);
  const { png, CLASSES } = await load('ufd-013', 'test-support/trained-model.mjs');
  const cpu = inner.cpuPngEngine();
  const id = { id: cpu.id, version: String(cpu.version) };
  const w = await world(t, { engines: [{ ...id, command: [process.execPath, source('inference-worker.mjs'),
    url('ufd-013', 'src/deployment-inference/engines.mjs'), 'cpuPngEngine'] }],
  limits: { memoryBytes: 512 * MiB, processes: 6, wallMs: 200_000, outputBytes: MiB } });
  const sandboxed = sandboxedInferenceEngine({ manager: w.manager, reservations: w.reservations, inner: cpu,
    engine: id, architecture, demands: { ram: { min: 384 * MiB } }, scratch: w.scratch });
  const path = `${trained.run.id}/${trained.run.artifact.name ?? 'model.json'}`;
  const c = await fixtures.setup({ engine: sandboxed, artifacts: inner.localArtifacts({ training: trained.root }),
    resources: inner.budgetResourceAuthority({ budget: { ramBytes: 512 * MiB } }) });
  c.world.models.real = { revisionId: 'real', modelId: 'plants', approval: 'approved', restrictions: [],
    declared: { framework: trained.run.engine, softwareVersion: String(trained.run.engineVersion), format: 'ufd-json' },
    artifacts: [{ role: 'weights', root: 'training', path, sha256: trained.run.artifact.sha256 }] };
  await c.manager.createDeployment({ id: 'vision', modelId: 'plants', revisionId: 'real' }, fixtures.admin);
  const instance = await c.manager.start('vision', { ...fixtures.admin, key: 'k' });
  assert.equal(instance.state, 'ready', instance.reason);
  assert.equal(await ramHeld(w), 384 * MiB);
  const answer = await c.ask({ deploymentId: 'vision' }, { items: [0, 1].map((n) =>
    ({ type: 'image/png', data: png(n, 9).toString('base64') })) });
  assert.equal(answer.status, 'succeeded', JSON.stringify(answer));
  assert.deepEqual(answer.results.map((r) => r.label), [CLASSES[0], CLASSES[1]]);
  await c.manager.stop(instance.id, fixtures.admin);
  assert.equal(await ramHeld(w), 0);
  assert.equal(w.manager.list()[0].exit.evidence, 'job-empty');
});

test('UFD-011: a campaign runs each attempt in a sandbox and releases it', { skip, timeout: 300_000 }, async (t) => {
  const training = await load('ufd-011', 'test-support/orchestrator-fixtures.mjs');
  const id = { id: 'simulated', version: '1' };
  const w = await world(t, { engines: [{ ...id, command: [process.execPath, source('training-worker.mjs')] }] });
  const wrapped = sandboxedTrainingEngine({ manager: w.manager, reservations: w.reservations, engine: id, architecture,
    demands: { ram: { min: 128 * MiB } }, scratch: w.scratch });
  const campaign = await training.setup({ spec: { seeds: [1] }, options: { engine: wrapped } });
  await training.launch(campaign);
  let status;
  for (let i = 0; i < 100; i += 1) {
    await campaign.orchestrator.tick();
    status = await campaign.orchestrator.status(campaign.id);
    if (['completed', 'failed'].includes(status.experiments[0].state)) break;
    await new Promise((res) => setTimeout(res, 200));
  }
  assert.equal(status.experiments[0].state, 'completed', JSON.stringify(status.experiments));
  assert.equal(w.manager.list()[0].state, 'stopped');
  assert.equal(await ramHeld(w), 0);
});

test('UFD-007: events are appended to the provenance ledger', async (t) => {
  const { setup, request } = await import('../test-support/execution-isolation-fixtures.mjs');
  const s = await setup();
  t.after(() => s.manager.close());
  const held = s.reservations.add('res-a');
  const { id } = await s.manager.prepare(request('a'));
  await s.manager.start(id, { token: held.token });
  await s.manager.requestStop(id);
  const ledger = provenanceLedger(join(await mkdtemp(join(tmpdir(), 'ufd-sandbox-007-')), 'data'));
  const count = await s.manager.publishEvents(ledgerSink(ledger));
  const { entries } = await ledger.snapshot();
  assert.equal(entries.length >= count, true);
  assert.equal(entries.at(-1).body.kind, 'execution-isolation');
  assert.equal(entries.at(-1).body.value.executionId, id);
  assert.ok(!JSON.stringify(entries).includes(held.token));
  assert.equal(await s.manager.publishEvents(ledgerSink(ledger)), 0);
});
