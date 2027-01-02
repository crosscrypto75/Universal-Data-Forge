// Non-regression for DOT-UFD-001 C010-01 to 03 and for the 009 -> 010 junction (B009-X1, X2).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  campaignOutcome, confirm, createCampaign, estimateFromResourcePlan, planCampaign, resumePlan,
  toComparisonProtocol,
  toUfdTrainingRequest, transition, transitionExperiment,
  evaluateStopping,
} from '../src/experiment-planner/index.mjs';

const make = (over = {}) => ({ schemaVersion: 1, id: 'audit', objective: 'accounting', protocolVersion: '1',
  taskType: 'classification', architectures: [{ id: 'linear' }], datasets: [{ id: 'd', version: 'v1' }],
  splits: [{ id: 't', datasetId: 'd', role: 'train' }, { id: 'v', datasetId: 'd', role: 'validation' }],
  space: { epochs: { type: 'int', values: [1] } }, strategy: { type: 'grid' }, seeds: [1],
  metrics: [{ id: 'accuracy', unit: 'ratio', direction: 'higher', stage: 'validation' }],
  hardware: { devices: ['cpu', 'accelerator-0'], maxRamBytes: 2 ** 39, storageBytes: 2 ** 39 },
  budgets: { maxExperiments: 2, maxExperimentSeconds: 100, maxCampaignSeconds: 1000, maxConcurrent: 1,
    maxCost: { currency: 'EUR', amount: 10 }, safetyMargin: 0 }, ...over });
const splitAuthority = (id, role) => ({ role, digest: ({ t: 'a', v: 'b', v2: 'c' })[id].repeat(64), datasetVersion: 'v1' });
const ports = { rights: () => ({ decision: 'allowed' }), quality: () => ({ status: 'passed' }),
  estimate: () => ({ verdict: 'compatible-by-estimate', device: 'cpu', ramBytes: 10, vramBytes: 0, storageBytes: 4,
    seconds: { lower: 1, upper: 5 }, cost: { lower: 0, upper: 0, currency: 'EUR' } }) };
const plan = (manifest, extra = {}) => planCampaign({ manifest, splitAuthority, ports, ...extra });
const event = { at: '2027-01-01T00:00:00Z', actor: 'tester' };
const advance = (record, ...states) => states.reduce((r, s) => transition(r, s, event), record);

test('C010-01: two names of one setting are refused, in every order', () => {
  for (const pair of [['accumulation', 'gradientAccumulation'], ['context', 'contextLength'], ['rank', 'loraRank'],
    ['alpha', 'loraAlpha'], ['inputSize', 'imageSize']])
    for (const [a, b] of [pair, [...pair].reverse()]) {
      const space = { [a]: { type: 'int', values: [2] }, [b]: { type: 'int', values: [4] } };
      assert.throws(() => plan(make({ space })), { code: 'ambiguous-parameter' }, a);
      assert.throws(() => toUfdTrainingRequest({ seed: 1, config: { [a]: 2, [b]: 4 } },
        { engine: 'language', folder: 'd', splitId: 'v' }), { code: 'ambiguous-parameter' });
    }
  assert.ok(plan(make({ space: { gradientAccumulation: { type: 'int', values: [2] } } })).experiments.length);
});

test('C010-02: with several validation sets one is named, whatever their order', () => {
  const two = make({ splits: [...make().splits, { id: 'v2', datasetId: 'd', role: 'validation' }] });
  const reordered = { ...two, splits: [two.splits[0], two.splits[2], two.splits[1]] };
  for (const manifest of [two, reordered]) {
    const built = plan(manifest);
    const pinned = { ...manifest, validationSplitId: 'v', stopping: [{ type: 'target-reached', metric: 'accuracy', value: 0.9 }] };
    const approved = plan(pinned);
    assert.throws(() => toComparisonProtocol(pinned, approved, { validationSplitId: 'v2' }), { code: 'invalid-input' });
    const result = { experimentId: approved.experiments[0].id, stage: 'validation', evaluationSha256: 'b'.repeat(64),
      epochs: [{ epoch: 1, metrics: { accuracy: 1 } }] };
    assert.equal(evaluateStopping({ manifest: pinned, plan: approved, results: [result] }).experiments[0].recommendation, 'stop');
    assert.throws(() => evaluateStopping({ manifest: pinned, plan: approved,
      results: [{ ...result, evaluationSha256: 'c'.repeat(64) }] }), { code: 'protected-evaluation' });
    assert.throws(() => toComparisonProtocol(manifest, built), { code: 'ambiguous-validation' });
    assert.equal(toComparisonProtocol(manifest, built, { validationSplitId: 'v' }).evaluationSha256, 'b'.repeat(64));
    assert.equal(toComparisonProtocol(manifest, built, { validationSplitId: 'v2' }).evaluationSha256, 'c'.repeat(64));
    assert.throws(() => toComparisonProtocol(manifest, built, { validationSplitId: 't' }), { code: 'invalid-input' });
  }
  assert.equal(toComparisonProtocol(make(), plan(make())).evaluationSha256, 'b'.repeat(64));
});

const identity = (id, attempt) => ({ providerId: 'local', engineId: 'fixture', runId: id, operationId: 'op-' + attempt, attempt });
const attemptOf = (record, id) => record.history.filter((row) => row.experimentId === id && row.from === 'ready' && row.to === 'running').length;
const step = (record, id, state) => transitionExperiment(record, id, state, { ...event, binding: identity(id, attemptOf(record, id) + 1) });
test('C010-03: completed does not mean that anything ran or succeeded', () => {
  const first = plan(make());
  const prior = plan(make(), { previous: first.experiments.map((e) => e.fingerprint) });
  const empty = advance(createCampaign(prior), 'planned', 'ready', 'running', 'completed');
  assert.deepEqual(campaignOutcome(empty).counts, { total: 1, completed: 0, confirmed: 0, reused: 1,
    deferred: 0, rejected: 0, failed: 0, cancelled: 0 });
  assert.equal(campaignOutcome(empty).outcome, 'nothing-run');

  let record = advance(createCampaign(first), 'planned', 'ready', 'running');
  assert.equal(campaignOutcome(record).outcome, 'not-completed');
  const { id } = first.experiments[0];
  for (const to of ['ready', 'running', 'completed']) record = step(record, id, to);
  record = transition(record, 'completed', event);
  assert.equal(campaignOutcome(record).outcome, 'unconfirmed');
  const confirmed = confirm(record, { experimentId: id, ...identity(id, 1), state: 'completed', at: event.at });
  assert.equal(campaignOutcome(confirmed).outcome, 'all-confirmed');
});

const GiB = 1024 ** 3;

test('B009-X1/X2: a real UFD-009 plan gives the figures of the chosen device only',
  async () => {
    const { mergeInventory, planResources, deviceEstimate } = await import('../src/resource-planner/index.mjs');
    const inventory = mergeInventory([{ source: 'f', level: 'verified', observation: {
      memory: { totalBytes: 64 * GiB, availableBytes: 64 * GiB }, storage: { availableBytes: 500 * GiB },
      software: { torch: '2.0' }, accelerators: [{ model: 'test GPU', kind: 'gpu', memoryType: 'dedicated',
        totalBytes: GiB, availableBytes: GiB, runtimes: ['cuda'], precisions: ['fp32'] }] } }]);
    const resource = planResources({ inventory, workload: { mode: 'full-training', parameters: 100_000_000,
      weightPrecision: 'fp32', activationBytesPerSample: 1_000_000, batchSize: 5, datasetBytes: GiB } });
    const map = (device) => estimateFromResourcePlan(resource, { device, deviceEstimate });
    assert.equal(resource.verdict, 'compatible-by-estimate');
    assert.equal(map('accelerator-0').verdict, 'insufficient');
    assert.deepEqual([map('accelerator-9').verdict, map('accelerator-9').ramBytes], ['unknown', null]);
    assert.ok(map('cpu').ramBytes >= resource.assessments[0].requiredBytes.lower);
    // Through the planner: the insufficient device is rejected, an unknown one needs approval.
    const on = (device) => plan(make(), { ports: { ...ports, estimate: () => map(device) } });
    assert.ok(on('accelerator-0').experiments[0].reasons.includes('insufficient-resources'));
    assert.equal(on('cpu').experiments[0].state, 'planned');
    assert.throws(() => estimateFromResourcePlan(resource, { device: 'cpu' }), { code: 'invalid-input' });
  });

test('review: reused or failed work is never labelled as success, and a new attempt needs a new confirmation', () => {
  const manifest = make({ seeds: [1, 2, 3], budgets: { ...make().budgets, maxExperiments: 3 } });
  const first = plan(manifest);
  const ids = first.experiments.map((x) => x.id);
  const walk = (record, id, ...states) => states.reduce((r, s) => step(r, id, s), record);
  const sure = (record, experimentId) =>
    confirm(record, { experimentId, ...identity(experimentId, attemptOf(record, experimentId)), state: 'completed', at: event.at });
  const start = (built) => advance(createCampaign(built), 'planned', 'ready', 'running');

  let failed = start(first);
  for (const id of ids) failed = walk(failed, id, 'ready', 'running', 'failed');
  assert.equal(campaignOutcome(transition(failed, 'completed', event)).outcome, 'no-success');

  const prior = plan(manifest, { previous: first.experiments.slice(0, 2).map((x) => x.fingerprint) });
  let reused = sure(walk(start(prior), ids[2], 'ready', 'running', 'completed'), ids[2]);
  assert.equal(campaignOutcome(transition(reused, 'completed', event)).outcome, 'confirmed-with-unverified-reuse');

  let again = sure(walk(start(first), ids[0], 'ready', 'running', 'failed'), ids[0]);
  again = walk(again, ids[0], 'ready', 'running', 'completed');
  // The earlier observation is kept, and is not a success of the new attempt.
  assert.equal(again.experiments[0].confirmed.attempt, 1);
  assert.equal(campaignOutcome(again).counts.confirmed, 0);
});

test('cycle 3: planner states never erase a provider observation, and uncertain runs are not launchable', () => {
  const built = plan(make());
  const { id } = built.experiments[0];
  const start = advance(createCampaign(built), 'planned', 'ready', 'running');
  const walk = (record, ...states) => states.reduce((r, s) => step(r, id, s), record);
  const see = (record, state, attempt) => confirm(record,
    { experimentId: id, ...identity(id, attempt ?? attemptOf(record, id)), state, at: event.at });
  const item = (record) => resumePlan({ record, plan: built }).items[0];

  for (const [seen, action] of [['running', 'reattach'], ['completed', 'verify'], ['unknown', 'verify']])
    for (const end of ['failed', 'interrupted']) {
      const record = walk(see(walk(start, 'ready', 'running', end), seen), 'ready');
      assert.equal(record.experiments[0].confirmed.state, seen);
      assert.deepEqual([item(record).action, item(record).mayLaunch, item(record).reconciliation],
        [action, false, 'required']);
    }
  assert.deepEqual([item(start).action, item(start).mayLaunch], ['pending', true]);
  // Ran and never seen to end: uncertain.
  assert.equal(item(walk(start, 'ready', 'running', 'failed')).mayLaunch, false);
  const failed = see(walk(start, 'ready', 'running', 'failed'), 'failed');
  assert.equal(item(failed).mayLaunch, true);
  // The failure of the first attempt says nothing of the second.
  assert.equal(item(walk(failed, 'ready', 'running', 'interrupted')).mayLaunch, false);
  assert.equal(item(walk(failed, 'ready', 'running')).action, 'verify');
  // A late report about attempt 1 does not replace what is known of attempt 2.
  const second = see(walk(failed, 'ready', 'running'), 'running');
  assert.equal(see(second, 'failed', 1).experiments[0].confirmed.state, 'running');
  for (const mismatched of [{ attempt: undefined }, { providerId: 'foreign' }, { engineId: 'foreign' },
    { runId: 'other-run' }, { operationId: 'old-operation' }]) {
    const late = confirm(second, { ...identity(id, 2), experimentId: id, state: 'failed', at: event.at, ...mismatched });
    assert.equal(late.experiments[0].unattributed.reason, 'observation-identity-unverified');
    assert.equal(item(late).action, 'reattach');
    assert.equal(item(late).mayLaunch, false);
  }
  const cancelled = item(walk(second, 'cancelled'));
  assert.equal(cancelled.reconciliation, 'required');
  assert.equal(cancelled.mayLaunch, false);
  assert.throws(() => see(second, 'failed', 3), { code: 'invalid-input' });
});

test('DOT-009 causal conflicts and invalid observations remain safe independent of delivery order', () => {
  const built = plan(make());
  const { id } = built.experiments[0];
  const initial = step(step(advance(createCampaign(built), 'planned', 'ready', 'running'), id, 'ready'), id, 'running');
  const report = { experimentId: id, ...identity(id, 1), state: 'running', at: event.at, sequence: 10 };
  const item = (record) => resumePlan({ record, plan: built }).items[0];
  const confirmPair = (a, b) => confirm(JSON.parse(JSON.stringify(confirm(initial, a))), b);
  const live = confirm(initial, report);
  assert.equal(confirm(live, { ...report }), live);
  assert.equal(item(confirm(live, { ...report, at: '2027-02-30T00:00:00Z', state: 'failed' })).action, 'reattach');
  const older = { ...report, sequence: 9, at: '2026-12-31T23:59:59Z', state: 'failed' };
  assert.deepEqual(confirmPair(older, report), confirmPair(report, older));
  assert.equal(item(confirmPair(older, report)).action, 'reattach');
  for (const conflicting of [{ ...report, sequence: 11, state: 'failed' },
    { ...report, at: '2027-01-01T00:00:01Z' }, { ...report, sequence: 9, at: '2027-01-01T00:00:01Z' }]) {
    const result = confirmPair(report, conflicting);
    assert.deepEqual(result, confirmPair(conflicting, report));
    assert.equal(result.experiments[0].observations.length, 2);
    assert.deepEqual([item(result).action, item(result).mayLaunch, item(result).reconciliation], ['verify', false, 'required']);
    assert.equal(item(confirm(result, { ...report, sequence: 12, at: '2027-01-01T00:00:02Z', state: 'failed' })).mayLaunch, false);
  }
  const legacy = structuredClone(live);
  delete legacy.experiments[0].confirmed.causal;
  delete legacy.experiments[0].observations;
  assert.equal(item(legacy).action, 'verify');
});
