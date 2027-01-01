// Synthetic campaigns, datasets and results. Nothing is executed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  confirm, createCampaign, estimateFromResourcePlan, evaluateStopping, freezeCandidates, loadSpace,
  mocks, planCampaign, resumePlan, toComparisonProtocol, toProvenanceRun, toUfdTrainingRequest,
  transition, transitionExperiment,
} from '../src/experiment-planner/index.mjs';
import { languageAdapter } from '../src/language-engine.mjs';

const GiB = 1024 ** 3;
const train = 'a'.repeat(64);
const valid = 'b'.repeat(64);
const sealed = 'f'.repeat(64);
const authority = mocks.splitAuthority({
  'split/train': { role: 'train', digest: train, datasetVersion: '1' },
  'split/validation': { role: 'validation', digest: valid, datasetVersion: '1' },
});
const manifest = (extra = {}) => ({
  schemaVersion: 1, id: 'campaign', objective: 'Compare learning rates on synthetic data',
  protocolVersion: '1', taskType: 'classification', architectures: [{ id: 'toy' }],
  datasets: [{ id: 'data', version: '1' }],
  splits: [{ id: 'split', datasetId: 'data', role: 'train' }, { id: 'split', datasetId: 'data', role: 'validation' }],
  space: { learningRate: { type: 'float', values: [0.001, 0.01] }, batchSize: { type: 'int', values: [4, 8] } },
  strategy: { type: 'grid' }, seeds: [1, 2],
  metrics: [{ id: 'accuracy', unit: 'ratio', direction: 'higher', stage: 'validation' }],
  hardware: { devices: ['cpu'], maxRamBytes: 8 * GiB, storageBytes: 100 * GiB },
  budgets: { maxExperiments: 100, maxExperimentSeconds: 1000, maxCampaignSeconds: 100_000,
    maxConcurrent: 1, maxCost: { amount: 100, currency: 'EUR' }, safetyMargin: 0 },
  ...extra,
});
const estimate = (patch = {}) => () => ({ verdict: 'compatible-by-estimate', device: 'cpu', ramBytes: GiB,
  vramBytes: 0, storageBytes: GiB, seconds: { lower: 50, upper: 100 },
  cost: { lower: 0, upper: 1, currency: 'EUR' }, ...patch });
const ports = (patch) => ({ estimate: estimate(patch), rights: mocks.rights(), quality: mocks.quality() });
const plan = (extra, options = {}) =>
  planCampaign({ manifest: manifest(extra), splitAuthority: authority, ports: ports(), ...options });
const event = { at: '2026-01-01T00:00:00Z', actor: 'reviewer' };

test('builds a deterministic grid, first seed of every configuration first', () => {
  const result = plan();
  assert.equal(result.experiments.length, 8);
  assert.deepEqual(result.experiments.map((x) => x.seed), [1, 1, 1, 1, 2, 2, 2, 2]);
  assert.equal(new Set(result.experiments.map((x) => x.fingerprint)).size, 8);
  assert.equal(new Set(result.experiments.map((x) => x.configFingerprint)).size, 4);
  assert.deepEqual(result, plan());
  assert.deepEqual(result.approvalRequired, []);
  assert.deepEqual(plan({ space: { batchSize: { type: 'int', values: [4, 8] },
    learningRate: { type: 'float', values: [0.001, 0.01] } } }).experiments.map((x) => x.fingerprint),
  result.experiments.map((x) => x.fingerprint));
});

test('reproduces random search from its seed inside the ranges', () => {
  const space = { learningRate: { type: 'float', range: { min: 1e-5, max: 1e-1, scale: 'log' } },
    epochs: { type: 'int', range: { min: 1, max: 5 } }, shuffle: { type: 'bool' } };
  const run = (seed) => plan({ space, seeds: [1], strategy: { type: 'random', seed, samples: 20 } })
    .experiments.map((x) => x.config);
  assert.deepEqual(run(7), run(7));
  assert.notDeepEqual(run(7), run(8));
  assert.equal(run(7).length, 20);
  assert.ok(run(7).every((c) => c.learningRate >= 1e-5 && c.learningRate <= 0.1 && c.epochs >= 1 && c.epochs <= 5));
});

test('handles conditional parameters and forbidden combinations', () => {
  const space = loadSpace({
    method: { type: 'category', values: ['full', 'lora', 'qlora'] },
    loraRank: { type: 'int', values: [4, 8], when: { parameter: 'method', in: ['lora', 'qlora'] } },
    quantizationBits: { type: 'int', values: [4], when: { parameter: 'method', equals: 'qlora' } },
  }, [[{ parameter: 'method', equals: 'qlora' }, { parameter: 'loraRank', above: 4 }]]);
  const grid = space.grid();
  assert.equal(grid.length, 4);
  assert.ok(grid.filter((c) => c.method === 'full').every((c) => c.loraRank === undefined));
  assert.throws(() => space.check({ method: 'full', loraRank: 4 }), { code: 'invalid-configuration' });
  assert.throws(() => space.check({ method: 'qlora', loraRank: 8, quantizationBits: 4 }), { code: 'invalid-configuration' });
  assert.throws(() => space.check({ method: 'lora' }), { code: 'invalid-configuration' });
  assert.throws(() => loadSpace({ a: { type: 'bool', when: { parameter: 'b', equals: true } },
    b: { type: 'bool', when: { parameter: 'a', equals: true } } }), { code: 'invalid-input' });
});

test('varies one parameter at a time and removes duplicate configurations', () => {
  const one = plan({ seeds: [1], strategy: { type: 'one-at-a-time', baseline: { learningRate: 0.001, batchSize: 4 },
    vary: ['learningRate', 'batchSize'] } });
  assert.equal(one.experiments.length, 3);
  const listed = plan({ seeds: [1], strategy: { type: 'list', configurations: [
    { learningRate: 0.001, batchSize: 4 }, { batchSize: 4, learningRate: 0.001 }, { learningRate: 5, batchSize: 4 }] } });
  assert.deepEqual([listed.experiments.length, listed.duplicatesRemoved, listed.rejectedConfigurations.length],
    [1, 1, 1]);
  const again = plan({ seeds: [1] }, { previous: [listed.experiments[0].fingerprint] });
  assert.equal(again.experiments.filter((x) => x.reasons.includes('already-run')).length, 1);
});

test('validates external suggestions and never runs an unimplemented strategy by itself', () => {
  assert.throws(() => plan({ strategy: { type: 'bayesian' } }), { code: 'strategy-not-operational' });
  const result = plan({ strategy: { type: 'agent' } }, { suggestions: [
    { learningRate: 0.01, batchSize: 8 }, { learningRate: 0.01, batchSize: 999 },
    { learningRate: '$(rm -rf /)', batchSize: 8 }, { learningRate: 0.01, batchSize: 8, extra: 1 }] });
  assert.equal(result.strategy.operational, false);
  assert.equal(result.experiments.length, 2);
  assert.equal(result.rejectedConfigurations.length, 3);
});

test('rejects invalid values, code and combinatorial explosion', () => {
  for (const space of [
    { learningRate: { type: 'float', values: [-1] } }, { learningRate: { type: 'float', values: [Infinity] } },
    { batchSize: { type: 'int', values: [1.5] } }, { optimizer: { type: 'category', values: ['adam; rm -rf /'] } },
    { x: { type: 'float', range: { min: 0, max: 1, scale: 'log', steps: 3 } } }, { constructor: { type: 'bool' } },
    { x: { type: 'float', range: { min: 0, max: 1 } } },
  ])
    assert.throws(() => plan({ space }), (e) => /^invalid-/.test(e.code), JSON.stringify(space));
  const wide = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, { type: 'bool' }]));
  assert.throws(() => plan({ space: wide }), { code: 'search-space-too-large' });
  assert.throws(() => plan({ space: { x: { type: 'int', range: { min: 1, max: 1e12, steps: 1000 } } } }),
    { code: 'invalid-input' });
  assert.throws(() => plan({ command: 'x' }), { code: 'unknown-field' });
});

test('defers what exceeds a budget and rejects what cannot fit', () => {
  const budget = (patch) => ({ budgets: { ...manifest().budgets, ...patch } });
  for (const [patch, reason] of [[{ maxExperiments: 3 }, 'experiment-budget'],
    [{ maxCampaignSeconds: 300 }, 'campaign-duration'], [{ maxCost: { amount: 3, currency: 'EUR' } }, 'cost-budget']]) {
    const result = plan(budget(patch));
    assert.equal(result.budget.planned, 3, reason);
    assert.ok(result.experiments.slice(3).every((x) => x.state === 'deferred' && x.reasons.includes(reason)));
  }
  assert.equal(plan({ hardware: { ...manifest().hardware, storageBytes: 2 * GiB } }).budget.planned, 2);
  for (const [patch, reason] of [[{ verdict: 'insufficient' }, 'insufficient-resources'],
    [{ ramBytes: 9 * GiB }, 'ram'], [{ device: 'cuda:0' }, 'device-not-allowed'],
    [{ seconds: { lower: 1, upper: 2000 } }, 'experiment-duration'],
    [{ cost: { lower: 0, upper: 1, currency: 'USD' } }, 'cost-currency']]) {
    const result = plan({}, { ports: ports(patch) });
    assert.ok(result.experiments.every((x) => x.state === 'rejected' && x.reasons.includes(reason)), reason);
  }
  const margin = plan(budget({ safetyMargin: 0.5, maxExperimentSeconds: 120 }));
  assert.equal(margin.budget.rejected, 8);
});

test('never treats an unknown estimate as free or fitting', () => {
  for (const options of [{ ports: {} }, { ports: { estimate: () => { throw new Error('down'); } } },
    { ports: ports({ cost: null, seconds: { lower: 5, upper: NaN } }) }]) {
    const result = plan({}, options);
    assert.ok(result.approvalRequired.includes('unknown-cost'));
    assert.ok(result.approvalRequired.includes('unknown-seconds'));
    assert.equal(result.budget.experimentsWithUnknownCost, 8);
    const record = transition(createCampaign(result), 'planned', event);
    assert.throws(() => transition(record, 'ready', event), { code: 'approval-required' });
    assert.throws(() => transition(record, 'ready', { ...event, approves: ['unknown-cost'] }), { code: 'approval-required' });
    assert.equal(transition(record, 'ready', { ...event, approves: result.approvalRequired }).state, 'ready');
  }
});

test('requires confirmed rights and quality, and blocks refusals', () => {
  assert.throws(() => plan({}, { ports: { ...ports(), rights: mocks.rights({ data: 'denied' }) } }),
    { code: 'dataset-not-usable' });
  assert.throws(() => plan({}, { ports: { ...ports(), quality: mocks.quality({ data: 'failed' }) } }),
    { code: 'dataset-not-usable' });
  assert.deepEqual(plan({}, { ports: { estimate: estimate() } }).approvalRequired,
    ['quality-unconfirmed:data', 'rights-unconfirmed:data']);
});

test('protects the locked final test', () => {
  const table = (role, digest) => mocks.splitAuthority({
    'split/train': { role: 'train', digest: train, datasetVersion: '1' },
    'split/validation': { role, digest, datasetVersion: '1' } });
  // The manifest says validation; only the authority decides.
  assert.throws(() => plan({}, { splitAuthority: table('test', sealed) }), { code: 'protected-evaluation' });
  assert.throws(() => plan({}, { splitAuthority: table('validation', sealed), sealed: [sealed] }),
    { code: 'protected-evaluation' });
  assert.throws(() => plan({}, { splitAuthority: table('validation', train) }), { code: 'protected-evaluation' });
  assert.throws(() => plan({}, { splitAuthority: undefined }), { code: 'protected-evaluation' });
  assert.throws(() => plan({ metrics: [{ id: 'accuracy', unit: 'ratio', direction: 'higher', stage: 'final-test' }] }),
    { code: 'invalid-input' });
  assert.throws(() => plan({ splits: [...manifest().splits, { id: 'x', datasetId: 'data', role: 'test' }] }),
    { code: 'invalid-input' });
  const campaign = manifest({ stopping: [{ type: 'target-reached', metric: 'accuracy', value: 0.9 }] });
  const built = planCampaign({ manifest: campaign, splitAuthority: authority, ports: ports() });
  const leak = (patch) => () => evaluateStopping({ manifest: campaign, plan: built, sealed: [sealed], results: [{
    experimentId: built.experiments[0].id, stage: 'validation', evaluationSha256: valid,
    epochs: [{ epoch: 1, metrics: { accuracy: 0.99 } }], ...patch }] });
  for (const patch of [{ stage: 'final-test' }, { evaluationSha256: sealed }, { evaluationSha256: 'c'.repeat(64) },
    { stage: 'final-test', epochs: [] }])
    assert.throws(leak(patch), { code: 'protected-evaluation' }, JSON.stringify(patch));
});

test('recommends stopping from declared rules without stopping anything', () => {
  const campaign = manifest({ stopping: [
    { type: 'no-improvement', metric: 'accuracy', patience: 2, minDelta: 0.001 },
    { type: 'validation-degradation', metric: 'accuracy', tolerance: 0.05 },
    { type: 'target-reached', metric: 'accuracy', value: 0.95 }, { type: 'max-epochs', value: 10 },
    { type: 'max-duration', seconds: 500 }, { type: 'insufficient-resources' },
    { type: 'budget-exceeded' }, { type: 'repeated-failure', count: 2 }] });
  const built = planCampaign({ manifest: campaign, splitAuthority: authority, ports: ports() });
  const ids = built.experiments.map((x) => x.id);
  const result = (i, values, patch = {}) => ({ experimentId: ids[i], stage: 'validation', evaluationSha256: valid,
    epochs: values.map((accuracy, e) => ({ epoch: e + 1, metrics: { accuracy } })), elapsedSeconds: 10, cost: 0,
    status: 'running', ...patch });
  const results = [result(0, [0.5, 0.6, 0.7]), result(1, [0.7, 0.7, 0.7]), result(2, [0.8, 0.7]),
    result(3, [0.96]), result(4, [0.5], { elapsedSeconds: undefined, cost: undefined }),
    { experimentId: ids[5], status: 'failed', failure: 'out-of-memory', elapsedSeconds: 1, cost: 0 },
    { experimentId: ids[6], status: 'failed', elapsedSeconds: 1, cost: 0 }];
  const decide = () => evaluateStopping({ manifest: campaign, plan: built, results });
  const decision = decide();
  const by = Object.fromEntries(decision.experiments.map((x) => [x.experimentId, x.recommendation]));
  assert.deepEqual(ids.slice(0, 7).map((id) => by[id]),
    ['continue', 'stop', 'stop', 'stop', 'human-review', 'stop', 'continue']);
  assert.equal(decision.campaign, 'human-review');
  assert.equal(decision.applied, false);
  assert.deepEqual(decide(), decision);
  assert.throws(() => evaluateStopping({ manifest: manifest({ objective: 'changed' }), plan: built, results }),
    { code: 'manifest-changed' });
});

const running = (built) => {
  let record = transition(createCampaign(built), 'planned', event);
  record = transition(transition(record, 'ready', event), 'running', event);
  return record;
};
const identity = (id, attempt) => ({ providerId: 'local', engineId: 'fixture', runId: id, operationId: 'op-' + attempt, attempt });
const attemptOf = (record, id) => record.history.filter((row) => row.experimentId === id && row.from === 'ready' && row.to === 'running').length;
const step = (record, id, state) => transitionExperiment(record, id, state, { ...event, binding: identity(id, attemptOf(record, id) + 1) });
const move = (record, id, ...states) => states.reduce((r, s) => step(r, id, s), record);

test('refuses invalid transitions', () => {
  const built = plan({ budgets: { ...manifest().budgets, maxExperiments: 2 } });
  const record = createCampaign(built);
  assert.throws(() => transition(record, 'running', event), { code: 'invalid-transition' });
  const live = running(built);
  const [first, , deferred] = live.experiments.map((x) => x.id);
  assert.throws(() => move(live, first, 'running'), { code: 'invalid-transition' });
  assert.throws(() => move(live, deferred, 'planned'), { code: 'invalid-transition' });
  assert.throws(() => transition(live, 'completed', event), { code: 'invalid-transition' });
  assert.throws(() => move(createCampaign(built), first, 'ready', 'running'), { code: 'invalid-transition' });
  assert.throws(() => transition({ ...live, state: '__proto__' }, 'running', event), { code: 'invalid-transition' });
  assert.equal(record.state, 'draft');
});

test('prepares a resumption of an interrupted campaign without restarting anything', () => {
  const built = plan({ seeds: [1, 2] });
  const ids = built.experiments.map((x) => x.id);
  let record = running(built);
  for (const id of ids.slice(0, 5)) record = move(record, id, 'ready', 'running');
  record = move(record, ids[0], 'completed');
  record = move(record, ids[1], 'completed');
  for (const id of ids.slice(2, 5)) record = move(record, id, 'interrupted');
  record = transition(record, 'interrupted', event);
  const report = (i, state) => { record = confirm(record, { experimentId: ids[i], ...identity(ids[i], 1), state, at: event.at }); };
  report(0, 'completed');
  report(2, 'failed');
  report(3, 'failed');
  report(4, 'running');
  const results = [
    { experimentId: ids[0], ...identity(ids[0], 1), fingerprint: built.experiments[0].fingerprint, stage: 'validation',
      evaluationSha256: valid, artifactSha256: 'd'.repeat(64), artifactVerified: true },
    { experimentId: ids[2], ...identity(ids[2], 1), checkpointSha256: 'e'.repeat(64) }];
  const resume = resumePlan({ record, plan: built, results });
  assert.equal(resume.autoStart, false);
  assert.deepEqual(resume.items.map((i) => i.action),
    ['reuse', 'verify', 'resume-from-checkpoint', 'restart-candidate', 'reattach', 'pending', 'pending', 'pending']);
  const incompatible = resumePlan({ record, plan: built, results: [{ ...results[0], fingerprint: 'x' }] });
  assert.equal(incompatible.items[0].action, 'verify');
  assert.equal(resumePlan({ record, plan: built, results, maxAttempts: 1 }).items[3].action, 'human-review');
});

test('freezes candidates once, only from confirmed completions', () => {
  const built = plan({ seeds: [1], strategy: { type: 'list', configurations: [{ learningRate: 0.01, batchSize: 4 }] } });
  const { id, configFingerprint } = built.experiments[0];
  let record = move(running(built), id, 'ready', 'running', 'completed');
  record = transition(record, 'completed', event);
  assert.throws(() => freezeCandidates(record, [configFingerprint], event), { code: 'invalid-input' });
  record = confirm(record, { experimentId: id, ...identity(id, 1), state: 'completed', at: event.at });
  const frozen = freezeCandidates(record, [configFingerprint], event);
  assert.match(frozen.frozenCandidates.sha256, /^[a-f0-9]{64}$/);
  assert.throws(() => freezeCandidates(frozen, [configFingerprint], event), { code: 'invalid-transition' });
  assert.throws(() => resumePlan({ record: frozen, plan: built }), { code: 'campaign-frozen' });
});

test('speaks the contracts of the other modules through plain data', () => {
  const resource = { verdict: 'compatible-with-conditions',
    estimate: { host: { upper: GiB }, device: { upper: 2 * GiB }, storage: { totalBytes: GiB } } };
  // Stands for UFD-009's function; the real one is exercised in the corrections tests.
  const deviceEstimate = (_plan, device) => ({ verdict: 'compatible-with-conditions', device,
    ramBytes: GiB, vramBytes: 0, storageBytes: GiB });
  const built = plan({}, { ports: { ...ports(),
    estimate: () => estimateFromResourcePlan(resource, { device: 'cpu', deviceEstimate }) } });
  assert.deepEqual(built.approvalRequired, ['resources-compatible-with-conditions', 'unknown-cost', 'unknown-seconds']);
  const protocol = toComparisonProtocol(manifest(), built);
  assert.deepEqual([protocol.stage, protocol.evaluationSha256], ['validation', valid]);
  const node = toProvenanceRun(built.experiments[0], built);
  assert.deepEqual(node.datasets.map((d) => d.partition), ['train', 'validation']);
});

test('produces settings the existing language engine accepts', () => {
  const experiment = { seed: 3, config: { learningRate: 0.03, batchSize: 2, epochs: 2, loraRank: 4,
    loraAlpha: 8, contextLength: 64, gradientAccumulation: 2 } };
  const request = toUfdTrainingRequest(experiment, { engine: 'x', family: 'language', folder: 'F', splitId: 's', classes: [] });
  const accepted = languageAdapter.settings(request.config, { maxContext: 128 });
  assert.deepEqual([accepted.rank, accepted.context, accepted.accumulation, accepted.seed], [4, 64, 2, 3]);
  assert.throws(() => toUfdTrainingRequest({ seed: 1, config: { weightDecay: 0.1 } },
    { engine: 'ufd-cpu-png', folder: 'F', splitId: 's', classes: [] }), { code: 'unsupported-parameter' });
});
