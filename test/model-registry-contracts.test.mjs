// Contract checks against UFD-008 to 011, which are not merged. Set UFD_SIBLINGS to the directory of
// their worktrees. They are imported from there, never copied.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { constraintsFromInventory, criteriaFromManifest, fromCampaign } from '../src/model-registry/index.mjs';
import { EVAL, PROTOCOL, alice, policy, setup } from '../test-support/registry-fixtures.mjs';

const root = process.env.UFD_SIBLINGS;
const skip = root ? false : 'UFD_SIBLINGS is not set';
const load = (mission, path) => import(pathToFileURL(join(root, mission, path)).href);

test('UFD-008: a result accepted by the comparison engine is usable, with the same verdict', { skip }, async () => {
  const bench = await load('ufd-008', 'src/model-comparison/index.mjs');
  const result = (id, value) => ({ id, model: { id, version: '1' }, stage: 'validation',
    protocol: { id: PROTOCOL.id, version: PROTOCOL.version }, dataset: PROTOCOL.dataset, evaluationSha256: EVAL,
    metrics: { accuracy: { value, unit: 'ratio' } }, seed: 1, sampleCount: 10 });
  const report = bench.compareModels({ results: [result('good', 0.9), result('bad', 0.5)], protocol: {
    schemaVersion: 1, id: PROTOCOL.id, version: PROTOCOL.version, taskType: 'image-classification',
    stage: 'validation', dataset: PROTOCOL.dataset, evaluationSha256: EVAL,
    metrics: [{ id: 'accuracy', unit: 'ratio' }], acceptance: [{ metric: 'accuracy', min: 0.8 }] } });
  const c = await setup();
  await c.prepared();
  for (const [name, value] of [['good', 0.9], ['bad', 0.5]]) {
    const rev = await c.revision('plants', name);
    await c.registry.verify(rev.id, alice);
    // The host binds a result to the weights it measured: UFD-008 results carry no file digest.
    c.world.results.set(name, { ...result(name, value), artifactSha256: rev.weights });
    await c.registry.addEvidence(rev.id, name, alice);
    const verdict = await c.registry.qualify(rev.id, { policy: 'release@1', ...alice });
    assert.equal(verdict.passed, report.acceptance.find((a) => a.id.startsWith(name)).status === 'met',
      JSON.stringify(report.acceptance));
  }
});

test('UFD-009: an inventory gives channel limits without inventing figures', { skip }, async () => {
  const planner = await load('ufd-009', 'src/resource-planner/index.mjs');
  assert.deepEqual(constraintsFromInventory(planner.mergeInventory([])), {});
  const found = await planner.discover(planner.defaultProviders());
  const limits = constraintsFromInventory(found.inventory ?? found);
  assert.ok(limits.maxRamBytes === undefined || limits.maxRamBytes > 0);
});

test('UFD-010 and UFD-011: criteria and a campaign candidate are taken over', { skip }, async () => {
  const fixtures = await load('ufd-011', 'test-support/orchestrator-fixtures.mjs');
  const context = await fixtures.setup();
  await fixtures.launch(context);
  const status = await fixtures.drive(context);
  const criteria = criteriaFromManifest(context.input.manifest);
  assert.deepEqual(criteria, [{ metric: 'accuracy', mandatory: true, unit: 'ratio', min: 0.5 }]);
  assert.equal(policy({ criteria }).criteria.length, 1);
  const experiment = status.experiments[0];
  const input = { modelId: 'plants', version: '1', declared: { origin: { type: 'ufd-training' } },
    artifacts: [{ role: 'weights', root: 'training', path: 'r/model.json', sha256: experiment.artifactSha256 }] };
  const registration = fromCampaign(input, status, experiment.id);
  assert.equal(registration.declared.origin.campaignId, status.id);
  const c = await setup();
  await c.model();
  await c.registry.register(registration, alice);
  assert.equal((await c.registry.search({ campaign: status.id })).items.length, 1);
  assert.throws(() => fromCampaign({ ...input, artifacts: [] }, status, experiment.id), { code: 'invalid-input' });
});
