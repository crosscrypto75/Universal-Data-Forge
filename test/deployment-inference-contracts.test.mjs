// Contract checks against missions that are not merged. Set UFD_SIBLINGS to the directory of their
// worktrees. They are imported from there, never copied.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { budgetResourceAuthority, createDeploymentManager, localArtifacts, memoryStore, simulatedEngine,
  ufdRegistryPort } from '../src/deployment-inference/index.mjs';
import { admin, app, setup, text } from '../test-support/deployment-fixtures.mjs';

const root = process.env.UFD_SIBLINGS;
const skip = root ? false : 'UFD_SIBLINGS is not set';
const load = (mission, path) => import(pathToFileURL(join(root, mission, path)).href);

test('UFD-012: a real registry decides what may be served, and its revocations stop service', { skip }, async () => {
  const fixtures = await load('ufd-012', 'test-support/registry-fixtures.mjs');
  const r = await fixtures.setup();
  const { alice } = fixtures;
  await r.prepared();
  const base = await r.approved('plants', '1', 0.9, { declared: { format: 'custom' } });
  await r.registry.promote('plants', 'production', base.id, { ...alice, expected: null });
  const child = await r.approved('plants', '2', 0.9, { declared: { format: 'custom' },
    parents: [{ revisionId: base.id, relation: 'fine-tuned-from' }] });
  await r.registry.defineChannel({ modelId: 'plants', name: 'canary', policy: 'release@1' }, alice);
  await r.registry.promote('plants', 'canary', child.id, { ...alice, expected: null });

  const own = await setup();
  const manager = createDeploymentManager({ ...own.deps, store: memoryStore(),
    registry: ufdRegistryPort(r.registry), artifacts: localArtifacts({ models: r.root }),
    rights: { decide: async () => ({ outcome: 'allowed', reference: 'simulated' }) },
    resources: budgetResourceAuthority({ budget: { ramBytes: 100 } }), engines: [simulatedEngine()] });
  const deploy = async (id, channel) => {
    await manager.createDeployment({ id, modelId: 'plants', channel, isolation: 'in-process' }, admin);
    return manager.start(id, { ...admin, key: 'k' });
  };
  assert.equal((await deploy('stable', 'production')).state, 'ready');
  assert.equal((await deploy('canary', 'canary')).state, 'ready');
  const ask = async (deploymentId) => (await manager.submit({ requestId: `${deploymentId}-${Math.random()}`.replace('.', ''),
    target: { deploymentId }, items: [text()] }, app)).done;
  assert.equal((await ask('canary')).revisionId, child.id);
  // Without a channel the registry cannot re-run its gates, so the deployment is refused.
  await assert.rejects(manager.createDeployment({ id: 'bare', modelId: 'plants', revisionId: base.id,
    isolation: 'in-process' }, admin), /approval-no-channel/);

  await r.registry.revoke(base.id, { ...alice, reason: 'licence withdrawn' });
  await manager.notifyRevocation();
  const state = await manager.inspect(admin);
  assert.equal(state.deployments.stable.suspended.verdict, 'revoked');
  assert.equal(state.deployments.canary.suspended.verdict, 'ancestor-blocked');
  assert.ok(Object.values(state.instances).every((i) => i.state === 'stopped'));
  await assert.rejects(ask('canary'), /ancestor-blocked/);
});

test('UFD-009: an inventory gives a budget without inventing capacity', { skip }, async () => {
  const planner = await load('ufd-009', 'src/resource-planner/index.mjs');
  const empty = planner.mergeInventory([]);
  const authority = budgetResourceAuthority({ budget: { ramBytes: empty.memory.availableBytes?.value } });
  assert.equal((await authority.reserve({ leaseId: 'a', owner: 'o', ramBytes: 1 })).reason, 'unknown-capacity');
});

test('UFD-007: the signed export of a trained model authorises it, and a forged one does not', { skip,
  timeout: 120_000 }, async (t) => {
  const { trainModel } = await import('../test-support/trained-model.mjs');
  const { provenanceLedger } = await import('../src/provenance/ledger.mjs');
  const { ufdProvenance } = await load('ufd-012', 'src/model-registry/ports.mjs');
  const trained = await trainModel();
  t.after(trained.close);
  const { run, dataDir } = trained;
  const ledger = provenanceLedger(dataDir);
  const { publicKey } = await ledger.snapshot();
  const server = (await import('../src/web-app.mjs')).createUfdServer({ dataDir });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  let signed = await (await fetch(`http://127.0.0.1:${server.address().port}/api/training/runs/${run.id}/provenance`)).json();
  const c = await setup({ provenance: ufdProvenance({ fetch: async () => signed, trustedPublicKey: publicKey, ledger }),
    artifacts: localArtifacts({ training: trained.root }) });
  c.world.models.real = { revisionId: 'real', modelId: 'plants', approval: 'approved', restrictions: [],
    declared: { format: 'custom', provenanceRef: run.id }, artifacts: [{ role: 'weights', root: 'training',
      path: `${run.id}/${run.artifact.name ?? 'model.json'}`, sha256: run.artifact.sha256 }] };
  const config = (id) => ({ id, modelId: 'plants', revisionId: 'real', isolation: 'in-process' });
  await c.manager.createDeployment(config('signed'), admin);
  signed = structuredClone(signed);
  signed.manifest.body.value.graph.nodes.pop();
  await assert.rejects(c.manager.createDeployment(config('forged'), admin), /provenance-invalid-signature/);
});

test('UFD-006: its engine cannot decide on a model, so the deployment is refused', { skip }, async () => {
  const { createRightsEngine } = await load('ufd-006', 'src/rights/index.mjs');
  const c = await setup({ rights: { decide: async () => {
    const { ufdDataRights } = await load('ufd-012', 'src/model-registry/ports.mjs');
    return ufdDataRights(() => createRightsEngine({ policy: { id: 'p', version: '1' },
      now: () => '2027-01-02T00:00:00.000Z', catalog: { subjects: [{ id: 'rev', kind: 'model', statements: [],
        evidence: [] }], events: [] } }))({ source: { id: 'rev' }, use: 'train' });
  } } });
  await assert.rejects(c.deployment('d'), /unavailable: rights/);
});
