// Contract checks against UFD-008, 009 and 010 where they are not merged. Set UFD_SIBLINGS to the
// directory holding their worktrees (ufd-008, ufd-009, ufd-010). They are imported, never copied.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { capacityFromInventory, checkPlan } from '../src/experiment-orchestrator/index.mjs';
import { campaign, drive, hash, hostAuthority, launch, setup } from '../test-support/orchestrator-fixtures.mjs';

const root = process.env.UFD_SIBLINGS;
const skip = root ? false : 'UFD_SIBLINGS is not set';
const load = (mission, path) => import(pathToFileURL(join(root, mission, 'src', path)).href);
const manifestFor = (base) => ({ ...base.manifest, space: { learningRate: { type: 'float', values: [0.01, 0.02] } }, seeds: [1, 2],
  stopping: [{ type: 'target-reached', metric: 'accuracy', value: 0.4 }] });
const authority = (id, role) => ({ role, digest: hash(role), datasetVersion: 'v1' });

async function planned(extra = {}) {
  const planner = await load('ufd-010', 'experiment-planner/index.mjs');
  const manifest = manifestFor(campaign());
  const plan = planner.planCampaign({ manifest, splitAuthority: authority,
    ports: { estimate: () => ({ verdict: 'compatible-by-estimate', device: 'cpu', ramBytes: 100, vramBytes: 0,
      storageBytes: 10, seconds: { lower: 10, upper: 40 }, cost: { lower: 0, upper: 1, currency: 'EUR' } }) }, ...extra });
  return { planner, manifest, plan };
}

test('UFD-010: a real plan is accepted and its stopping rules are applied', { skip }, async () => {
  const { planner, manifest, plan } = await planned();
  checkPlan(manifest, plan);
  const ids = plan.experiments.map((x) => x.id);
  const context = await setup({ options: { ports: { stopping: (input) =>
    planner.evaluateStopping({ manifest: input.manifest, plan: input.plan, results: input.results }) } } });
  const { orchestrator: o, engine } = context;
  const id = await o.register({ manifest: { ...manifest, id: manifest.id }, plan }).catch(async (error) => {
    assert.equal(error.code, 'campaign-exists');
    await o.replacePlan(context.id, { manifest, plan, actor: 'alice' });
    return context.id;
  });
  const need = await o.requirements(id);
  await o.approve(id, { actor: 'alice', approvalDigest: need.approvalDigest, acknowledges: need.acknowledge });
  await o.start(id);
  await o.tick();
  engine.advance(1);
  await o.tick();
  await o.tick();
  const status = await o.status(id);
  assert.equal(status.experiments.length, ids.length);
  assert.ok(!status.events.some((e) => e.type === 'stopping-advisor-failed'));
  // The target rule of UFD-010 applies to each experiment: the first stops, the search goes on.
  const first = status.events.find((e) => e.to === 'submitting').subject;
  const stopped = status.experiments.find((x) => x.id === first);
  assert.equal(stopped.state, 'stopped', JSON.stringify(status.events.slice(-6)));
  assert.equal(stopped.stopCause, 'stopping-rule');
  assert.equal(status.status, 'running');
});

test('UFD-008: the comparison engine accepts what the orchestrator hands over', { skip }, async () => {
  const bench = await load('ufd-008', 'model-comparison/index.mjs');
  const compare = async ({ protocol, experiments }) => {
    const report = bench.compareModels({ selection: { criteria: [{ metric: 'accuracy', weight: 1 }] }, protocol,
      results: experiments.map((x) => ({ id: x.id, model: { id: 'linear', version: '1' }, stage: 'validation',
        protocol: { id: protocol.id, version: protocol.version }, dataset: protocol.dataset,
        evaluationSha256: protocol.evaluationSha256, seed: x.seed, config: x.config, hardware: { device: 'cpu' },
        metrics: { accuracy: { value: x.epochs.at(-1).metrics.accuracy, unit: 'ratio' } }, sampleCount: 2 })) });
    return { report, recommended: [] };
  };
  const context = await setup({ options: { ports: { compare } } });
  await launch(context);
  await drive(context);
  const { comparison, models } = await context.orchestrator.assess(context.id);
  assert.equal(comparison.selection.decision, 'requires-human-choice');
  assert.ok(models.every((m) => m.status === 'eligible' && !m.recommended && !m.approved));
});

test('UFD-009: a real inventory gives capacity without inventing figures', { skip }, async () => {
  const planner = await load('ufd-009', 'resource-planner/index.mjs');
  const inventory = planner.mergeInventory([]);
  assert.deepEqual(capacityFromInventory(inventory), { ramBytes: null, storageBytes: null, accelerators: [] });
  const discovered = await planner.discover(planner.defaultProviders?.() ?? []);
  const capacity = capacityFromInventory(discovered.inventory ?? discovered);
  assert.ok(capacity.ramBytes === null || capacity.ramBytes > 0);
});

test('a plan naming a test split is refused', async () => {
  const input = campaign({ planSplits: [
    { id: 'split-train', datasetId: 'plants', role: 'train', digest: hash('train') },
    { id: 'split-val', datasetId: 'plants', role: 'validation', digest: hash('validation') },
    { id: 'split-test', datasetId: 'plants', role: 'test', digest: hash('test') }] });
  assert.throws(() => checkPlan(input.manifest, input.plan), { code: 'protected-evaluation' });
  assert.ok(hostAuthority());
});
