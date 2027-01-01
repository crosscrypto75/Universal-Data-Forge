// Unit and failure tests with the SIMULATED engine: nothing here trains a model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CAMPAIGN, EXPERIMENT, createOrchestrator, fileStore, memoryStore, simulatedEngine }
  from '../src/experiment-orchestrator/index.mjs';
import { move } from '../src/experiment-orchestrator/machines.mjs';
import { alice, approve, campaign, drive, hash, hostAuthority, launch, setup, SPLITS, TEST_DIGEST }
  from '../test-support/orchestrator-fixtures.mjs';

const states = (status) => status.experiments.map((x) => x.state);
const count = (status, state) => states(status).filter((s) => s === state).length;
const rejects = (promise, code) => assert.rejects(promise, { code });

test('registration validates the plan, its settings and the host dataset authority', async () => {
  const base = { store: memoryStore(), engine: simulatedEngine() };
  const o = createOrchestrator({ ...base, authority: hostAuthority() });
  const tampered = campaign();
  tampered.plan.experiments[0].config.learningRate = 0.1;
  await rejects(o.register(tampered), 'invalid-plan');
  const other = campaign();
  other.manifest.budgets.maxCost.amount = 1e9;
  await rejects(o.register(other), 'invalid-plan');
  await rejects(createOrchestrator(base).register(campaign()), 'protected-evaluation');
  for (const change of [{ locked: false }, { role: 'test' }, { digest: hash('x') }, { datasetVersion: 'v2' }]) {
    const authority = hostAuthority();
    Object.assign(authority.splits['split-val'], change);
    await rejects(createOrchestrator({ ...base, authority }).register(campaign()), 'protected-evaluation');
  }
  await o.register(campaign());
  await rejects(o.register(campaign()), 'campaign-exists');
  await rejects(o.register({ ...campaign({ id: 'b' }), policy: { limits: { maxExperiments: 99 } } }),
    'invalid-policy');
});

test('nothing runs without an authorised approval of the campaign as it stands', async () => {
  const c = await setup();
  await rejects(c.orchestrator.start(c.id), 'approval-required');
  await c.orchestrator.tick();
  assert.equal(c.engine.runs.size, 0);
  const need = await c.orchestrator.requirements(c.id);
  await rejects(c.orchestrator.approve(c.id, { actor: 'mallory', approvalDigest: need.approvalDigest }),
    'not-authorised');
  await rejects(c.orchestrator.approve(c.id, { ...alice, approvalDigest: hash('old') }), 'approval-stale');
  await approve(c.orchestrator, c.id);
  await c.orchestrator.start(c.id);
  await c.orchestrator.tick();
  assert.equal(c.engine.runs.size, 1);
});

test('replacing the plan removes the approval', async () => {
  const c = await setup();
  await approve(c.orchestrator, c.id);
  await c.orchestrator.replacePlan(c.id, { ...campaign({ seeds: [1, 2, 3, 4] }), ...alice });
  const status = await c.orchestrator.status(c.id);
  assert.equal(status.status, 'registered');
  assert.equal(status.approved, false);
  await rejects(c.orchestrator.start(c.id), 'approval-required');
});

test('unknown estimates must be acknowledged by name and are never read as zero', async () => {
  const c = await setup({ spec: { estimate: { cost: null, seconds: null } } });
  const need = await c.orchestrator.requirements(c.id);
  assert.deepEqual(need.acknowledge, ['unknown-cost', 'unknown-seconds']);
  await rejects(c.orchestrator.approve(c.id, { ...alice, approvalDigest: need.approvalDigest }),
    'approval-required');
  await launch(c);
  const status = await c.orchestrator.status(c.id);
  assert.equal(status.budget.cost.reservedUnknown, 1);
  const done = await drive(c);
  assert.equal(done.status, 'completed');
  assert.equal(done.budget.cost.unknownEntries, 3);
  assert.equal(done.budget.cost.remaining, null);
});

test('transition tables forbid shortcuts', () => {
  const log = () => {};
  for (const [table, from, to] of [[CAMPAIGN, 'registered', 'running'], [CAMPAIGN, 'cancelled', 'running'],
    [CAMPAIGN, 'closed', 'running'], [EXPERIMENT, 'completed', 'submitting'], [EXPERIMENT, 'cancelled', 'running'],
    [EXPERIMENT, 'pending', 'running'], [EXPERIMENT, 'excluded', 'queued'], [EXPERIMENT, '__proto__', 'queued']])
    assert.throws(() => move(table, { state: from }, to, log), { code: 'invalid-transition' });
});

test('experiments run one at a time, or in parallel within the declared limit', async () => {
  const one = await setup();
  await launch(one);
  assert.equal(one.engine.runs.size, 1);
  const two = await setup({ spec: { budgets: { maxConcurrent: 2 } } });
  await launch(two);
  assert.equal(two.engine.runs.size, 2);
  const limited = await setup({ spec: { budgets: { maxConcurrent: 3 } },
    engineOptions: { capabilities: { maxConcurrent: 1 } } });
  await launch(limited);
  assert.equal(limited.engine.runs.size, 1);
});

test('priorities and dependencies decide the order', async () => {
  const input = campaign();
  const [a, b, c] = input.plan.experiments.map((x) => x.id);
  const context = await setup({ policy: { priorities: { [a]: 5, [c]: 1 }, dependencies: { [a]: [b] } } });
  await launch(context);
  const done = await drive(context);
  const order = done.events.filter((e) => e.to === 'submitting').map((e) => e.subject);
  assert.deepEqual(order, [c, b, a]);
  await rejects(setup({ policy: { dependencies: { [a]: [b], [b]: [a] } } }), 'invalid-policy');
});

test('concurrent campaigns cannot reserve the same memory', async () => {
  const c = await setup({ spec: { estimate: { ramBytes: 600 } } });
  const second = await c.orchestrator.register(campaign({ id: 'campaign-b', estimate: { ramBytes: 600 } }));
  for (const id of [c.id, second]) {
    await approve(c.orchestrator, id);
    await c.orchestrator.start(id);
  }
  const other = c.restart();
  await Promise.all([c.orchestrator.tick(), other.tick()]);
  assert.equal(c.engine.runs.size, 1);
  assert.equal((await c.orchestrator.status(second)).experiments[0].waiting, 'ram-unavailable');
});

test('concurrent experiments cannot reserve the same money', async () => {
  const c = await setup({ spec: { budgets: { maxConcurrent: 3, maxCost: { amount: 9, currency: 'EUR' } } } });
  await approve(c.orchestrator, c.id);
  await c.orchestrator.start(c.id);
  await Promise.all([c.orchestrator.tick(), c.restart().tick(), c.restart().tick()]);
  const status = await c.orchestrator.status(c.id);
  assert.equal(c.engine.runs.size, 1);
  assert.equal(status.budget.cost.reserved, 5);
  assert.equal(status.experiments[1].waiting, 'cost-budget');
});

test('an accelerator takes one experiment and memories are never added together', async () => {
  const gpu = { device: 'accelerator-0', vramBytes: 6 };
  const spec = { hardware: { devices: ['gpu0', 'gpu1'] }, budgets: { maxConcurrent: 3 }, estimate: gpu };
  const capacity = async () => ({ ramBytes: 1000, accelerators: [{ id: 'gpu0', vramBytes: 8 }, { id: 'gpu1', vramBytes: 8 }] });
  const c = await setup({ spec, options: { capacity } });
  await launch(c);
  assert.deepEqual((await c.orchestrator.status(c.id)).experiments.map((x) => x.reservation?.device ?? null),
    ['gpu0', 'gpu1', null]);
  const tooBig = await setup({ spec: { ...spec, estimate: { ...gpu, vramBytes: 12 } }, options: { capacity } });
  await launch(tooBig);
  assert.equal(tooBig.engine.runs.size, 0);
  assert.equal((await tooBig.orchestrator.status(tooBig.id)).experiments[0].waiting, 'device-unavailable');
});

test('unavailable hardware keeps experiments queued', async () => {
  const c = await setup({ options: { capacity: async () => ({ ramBytes: 10 }) } });
  await launch(c);
  assert.equal(c.engine.runs.size, 0);
  const status = await c.orchestrator.status(c.id);
  assert.equal(status.status, 'running');
  assert.equal(status.experiments[0].waiting, 'ram-unavailable');
});

test('a budget overrun stops work, keeps results, and only an amendment lifts it', async () => {
  const c = await setup({ spec: { budgets: { maxCost: { amount: 20, currency: 'EUR' } } },
    engineOptions: { cost: 12 } });
  await launch(c);
  c.engine.advance(2);
  await c.orchestrator.tick();
  await c.orchestrator.tick();
  let status = await c.orchestrator.status(c.id);
  assert.equal(status.status, 'paused');
  assert.deepEqual(status.blocks, ['cost']);
  assert.equal(states(status)[0], 'suspended');
  assert.equal(status.experiments[0].epochs.length, 2);
  assert.ok(status.experiments[0].checkpointSha256);
  await rejects(c.orchestrator.resume(c.id, alice), 'budget-blocked');
  await rejects(c.orchestrator.start(c.id), 'approval-required');
  await rejects(c.orchestrator.amend(c.id, { actor: 'mallory', budgets: { maxCost: { amount: 99, currency: 'EUR' } },
    reason: 'x' }), 'not-authorised');
  await c.orchestrator.tick();
  assert.equal(c.engine.runs.size, 1);
  await c.orchestrator.amend(c.id, { ...alice, budgets: { maxCost: { amount: 500, currency: 'EUR' } }, reason: 'ok' });
  await c.orchestrator.resume(c.id, alice);
  await c.orchestrator.resumeExperiment(c.id, c.ids[0], alice);
  status = await drive(c);
  assert.equal(status.status, 'completed');
  // Three epochs of 12 for each of three experiments: the resumed run is not counted twice.
  assert.equal(status.budget.cost.consumed, 108);
});

test('experiment duration is enforced and a stop stays a request until confirmed', async () => {
  const c = await setup({ engineOptions: { secondsPerEpoch: 90 } });
  await launch(c);
  c.engine.fail('stop');
  c.engine.advance(2);
  await c.orchestrator.tick();
  let status = await c.orchestrator.status(c.id);
  assert.equal(states(status)[0], 'stopping');
  assert.ok(status.experiments[0].reservation, 'capacity stays held while the stop is unconfirmed');
  await c.orchestrator.tick();
  await c.orchestrator.tick();
  status = await c.orchestrator.status(c.id);
  assert.equal(states(status)[0], 'stopped');
  assert.equal(status.experiments[0].stopCause, 'experiment-duration');
});

test('the maximum number of experiments is not exceeded', async () => {
  const c = await setup({ spec: { budgets: { maxExperiments: 2 } } });
  await launch(c);
  const status = await drive(c);
  assert.equal(c.engine.runs.size, 2);
  assert.equal(status.experiments[2].waiting, 'experiment-budget');
});

test('an engine without stop is reported as such', async () => {
  const c = await setup({ engineOptions: { capabilities: { stop: false } } });
  await launch(c);
  await c.orchestrator.cancel(c.id, alice);
  const status = await c.orchestrator.status(c.id);
  assert.equal(status.status, 'cancelling');
  assert.ok(status.events.some((e) => e.type === 'stop-unsupported'));
  await rejects(c.orchestrator.suspend(c.id, c.ids[0], alice), 'not-supported');
});

test('suspension and resumption continue the same run', async () => {
  const c = await setup();
  await launch(c);
  c.engine.advance();
  await c.orchestrator.tick();
  await c.orchestrator.pause(c.id, { ...alice, suspendActive: true });
  await c.orchestrator.tick();
  assert.equal(states(await c.orchestrator.status(c.id))[0], 'suspended');
  await c.orchestrator.resume(c.id, alice);
  await c.orchestrator.resumeExperiment(c.id, c.ids[0], alice);
  await c.orchestrator.tick();
  const status = await c.orchestrator.status(c.id);
  assert.equal(states(status)[0], 'running');
  assert.equal(c.engine.runs.size, 1);
  assert.equal(status.experiments[0].attempts.length, 2);
});

test('cancellation closes the campaign only when nothing is active', async () => {
  const c = await setup();
  await launch(c);
  c.engine.fail('stop');
  await c.orchestrator.cancel(c.id, alice);
  assert.equal((await c.orchestrator.status(c.id)).status, 'cancelling');
  await c.orchestrator.tick();
  await c.orchestrator.tick();
  const status = await c.orchestrator.status(c.id);
  assert.equal(status.status, 'cancelled');
  assert.deepEqual(states(status), ['cancelled', 'cancelled', 'cancelled']);
  await rejects(c.orchestrator.resume(c.id, alice), 'invalid-transition');
  await rejects(c.orchestrator.rerun(c.id, c.ids[0], { ...alice, reason: 'again' }), 'invalid-transition');
});

test('a finished or cancelled experiment only runs again through an explicit rerun', async () => {
  const c = await setup();
  await launch(c);
  await c.orchestrator.cancelExperiment(c.id, c.ids[2], alice);
  let status = await drive(c);
  assert.equal(status.status, 'completed');
  assert.equal(c.engine.runs.size, 2);
  await rejects(c.orchestrator.resumeExperiment(c.id, c.ids[2], alice), 'no-checkpoint');
  await rejects(c.orchestrator.rerun(c.id, c.ids[0], alice), 'reason-required');
  await c.orchestrator.rerun(c.id, c.ids[0], { ...alice, reason: 'check reproducibility' });
  assert.equal((await c.orchestrator.status(c.id)).status, 'paused');
  await c.orchestrator.resume(c.id, alice);
  status = await drive(c);
  assert.equal(c.engine.runs.size, 3);
  assert.equal(status.experiments[0].attempts.length, 2);
});

test('an engine failure or refusal is recorded and does not stop the others', async () => {
  const c = await setup();
  c.engine.fail('validate');
  await launch(c);
  const status = await drive(c);
  assert.deepEqual(states(status), ['failed', 'completed', 'completed']);
  assert.equal(status.experiments[0].failure, 'unsupported-configuration');
  const busy = await setup();
  busy.engine.fail('submit', { retryable: true });
  await launch(busy);
  assert.equal(states(await busy.orchestrator.status(busy.id))[0], 'queued');
  await busy.orchestrator.tick();
  assert.equal(busy.engine.runs.size, 1);
});

for (const [name, capabilities, after, expected] of [
  ['idempotent engine, answer lost', {}, true, 'running'],
  ['idempotent engine, request lost', {}, false, 'running'],
  ['reliable lookup, answer lost', { idempotency: false }, true, 'running'],
  ['reliable lookup, request lost', { idempotency: false }, false, 'queued'],
  ['unreliable lookup, answer lost', { idempotency: false, reliableLookup: false }, true, 'running'],
  ['unreliable lookup, request lost', { idempotency: false, reliableLookup: false }, false, 'unknown'],
]) {
  test(`interrupted submission never launches twice: ${name}`, async () => {
    const c = await setup({ engineOptions: { capabilities } });
    c.engine.fail('submit', { after });
    await launch(c);
    assert.equal(states(await c.orchestrator.status(c.id))[0], 'unknown');
    await c.orchestrator.tick();
    const restarted = c.restart();
    await restarted.recover();
    assert.equal(states(await restarted.status(c.id))[0], expected);
    await restarted.tick();
    const keys = [...c.engine.runs.values()].map((r) => r.request.experimentId);
    assert.equal(new Set(keys).size, keys.length);
    if (expected === 'unknown') {
      assert.equal(c.engine.runs.size, 0, 'no automatic relaunch without proof');
      await restarted.resolveUnknown(c.id, c.ids[0], { ...alice, notSubmitted: true });
      await restarted.tick();
      assert.equal(c.engine.runs.size, 1);
    }
  });
}

test('a crash between the recorded intent and the run identifier is recovered', async () => {
  let saved = memoryStore();
  let crash = false;
  const store = { read: () => saved.read(), transaction: (change) => saved.transaction((state) => {
    const result = change(state);
    const x = Object.values(state.campaigns)[0];
    if (crash && Object.values(x?.experiments ?? {}).some((e) => e.runId)) throw new Error('crash');
    return result;
  }) };
  for (const capabilities of [{}, { idempotency: false, reliableLookup: false }]) {
    saved = memoryStore();
    const c = await setup({ engineOptions: { capabilities }, options: { store } });
    crash = true;
    await assert.rejects(launch(c), /crash/);
    crash = false;
    assert.equal(states(await c.orchestrator.status(c.id))[0], 'submitting');
    const restarted = c.restart();
    await restarted.recover();
    await restarted.tick();
    assert.equal(states(await restarted.status(c.id))[0], 'running');
    assert.equal(c.engine.runs.size, 1);
  }
});

test('states are reconciled after a restart, including results not yet recorded', async () => {
  const c = await setup({ spec: { budgets: { maxConcurrent: 3 } } });
  await launch(c);
  const [first, second] = c.engine.runs.values();
  Object.assign(first, { state: 'completed', epoch: 3 });
  second.state = 'interrupted';
  c.engine.runs.delete('sim-3');
  const restarted = c.restart();
  await restarted.recover();
  await restarted.tick();
  const status = await restarted.status(c.id);
  assert.deepEqual(states(status), ['completed', 'interrupted', 'unknown']);
  assert.ok(status.experiments[2].reservation);
  assert.equal(status.status, 'running');
});

test('an unreachable engine changes nothing', async () => {
  const c = await setup();
  await launch(c);
  c.engine.fail('status');
  await c.orchestrator.tick();
  assert.equal(states(await c.orchestrator.status(c.id))[0], 'running');
});

test('metrics from another set are discarded and block further launches', async () => {
  const c = await setup({ engineOptions: { evaluationSha256: TEST_DIGEST } });
  await launch(c);
  c.engine.advance();
  await c.orchestrator.tick();
  await c.orchestrator.tick();
  const status = await c.orchestrator.status(c.id);
  assert.deepEqual(status.blocks, ['unexpected-evaluation-set']);
  assert.deepEqual(status.experiments[0].epochs, []);
  assert.equal(states(status)[0], 'stopped');
  assert.equal(c.engine.runs.size, 1);
});

test('a split that changes after approval prevents the launch', async () => {
  const c = await setup();
  await approve(c.orchestrator, c.id);
  await c.orchestrator.start(c.id);
  c.authority.splits['split-train'].digest = hash('changed');
  await c.orchestrator.tick();
  assert.equal(c.engine.runs.size, 0);
  assert.deepEqual((await c.orchestrator.status(c.id)).blocks, ['split-authority']);
});

test('stopping advice from the host port is applied and cannot restart anything', async () => {
  const stopping = async ({ results }) => ({ campaign: 'human-review', reasons: [{ type: 'target-reached' }],
    experiments: results.map((r) => ({ experimentId: r.experimentId, recommendation: 'stop' })) });
  const c = await setup({ options: { ports: { stopping } } });
  await launch(c);
  c.engine.advance();
  await c.orchestrator.tick();
  await c.orchestrator.tick();
  const status = await c.orchestrator.status(c.id);
  assert.equal(status.status, 'paused');
  assert.equal(states(status)[0], 'stopped');
  assert.equal(c.engine.runs.size, 1);
});

test('acceptance, model approval, freeze and the final-evaluation grant', async () => {
  const score = (request) => 0.4 + request.seed / 10;
  const compare = async ({ experiments }) => ({ report: { n: experiments.length },
    recommended: [experiments.at(-1).id] });
  const c = await setup({ spec: { acceptance: [{ metric: 'accuracy', min: 0.55 }] },
    engineOptions: { score }, options: { ports: { compare } }, policy: { finalEvaluation: { allowed: true } } });
  await launch(c);
  const final = () => c.orchestrator.authorizeFinalEvaluation(c.id, { ...alice, datasetId: 'plants' });
  await rejects(final(), 'protected-evaluation');
  await rejects(c.orchestrator.freeze(c.id, [c.ids[1]], alice), 'not-eligible');
  await drive(c);
  const report = await c.orchestrator.assess(c.id);
  assert.deepEqual(report.models.map((m) => m.status), ['rejected', 'eligible', 'eligible']);
  assert.deepEqual(report.models.map((m) => m.recommended), [false, false, true]);
  assert.ok(report.models.every((m) => !m.approved));
  await rejects(c.orchestrator.approveModel(c.id, c.ids[0], alice), 'not-eligible');
  await c.orchestrator.approveModel(c.id, c.ids[2], alice);
  await rejects(final(), 'protected-evaluation');
  await c.orchestrator.freeze(c.id, [c.ids[2]], alice);
  await rejects(c.orchestrator.rerun(c.id, c.ids[0], { ...alice, reason: 'x' }), 'invalid-transition');
  const [, , run] = c.engine.runs.values();
  run.corrupted = true;
  await rejects(final(), 'protected-evaluation');
  run.corrupted = false;
  assert.equal((await final()).testSha256, TEST_DIGEST);
  await rejects(final(), 'protected-evaluation');
  await c.orchestrator.close(c.id, alice);
  assert.equal((await c.orchestrator.status(c.id)).status, 'closed');
});

test('the final evaluation is refused without a consistent authority or policy', async () => {
  for (const [finalTest, allowed] of [
    [undefined, true],
    [async () => ({ role: 'test', locked: false, conditionsValidated: true, digest: TEST_DIGEST, datasetVersion: 'v1' }), true],
    [async () => ({ role: 'test', locked: true, conditionsValidated: true, digest: SPLITS[1].digest, datasetVersion: 'v1' }), true],
    [hostAuthority().finalTest, false],
  ]) {
    const c = await setup({ options: { authority: hostAuthority({ finalTest }) },
      policy: { finalEvaluation: { allowed } } });
    await launch(c);
    await drive(c);
    await c.orchestrator.freeze(c.id, [c.ids[0]], alice);
    await rejects(c.orchestrator.authorizeFinalEvaluation(c.id, { ...alice, datasetId: 'plants' }),
      'protected-evaluation');
  }
});

test('missing metrics make a model not evaluable, never accepted', async () => {
  const c = await setup({ spec: { acceptance: [{ metric: 'f1', min: 0.1 }] } });
  await launch(c);
  await drive(c);
  const { models } = await c.orchestrator.assess(c.id);
  assert.ok(models.every((m) => m.status === 'not-evaluable' && m.reasons.includes('missing-metric:f1')));
});

test('the file store persists, survives a restart and refuses a damaged file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ufd-orchestrator-'));
  const c = await setup({ options: { store: fileStore(directory) } });
  await launch(c);
  const restarted = createOrchestrator({ ...c.deps, store: fileStore(directory) });
  assert.equal((await restarted.status(c.id)).status, 'running');
  await Promise.all(Array.from({ length: 8 }, () => fileStore(directory).transaction((s) => { s.n = (s.n ?? 0) + 1; })));
  assert.equal((await fileStore(directory).read()).n, 8);
  await writeFile(join(directory, 'orchestrator.lock'), '999999999');
  await fileStore(directory).transaction(() => {});
  const file = join(directory, 'orchestrator.json');
  await writeFile(file, (await readFile(file, 'utf8')).replace('"running"', '"closed"'));
  await rejects(restarted.status(c.id), 'corrupt-store');
});

test('an experiment of unknown state cannot be closed away while it may still run', async () => {
  const c = await setup({ engineOptions: { capabilities: { idempotency: false, reliableLookup: false } } });
  c.engine.fail('submit', { after: true });
  await launch(c);
  await rejects(c.orchestrator.cancelExperiment(c.id, c.ids[0], alice), 'invalid-transition');
  await c.orchestrator.cancel(c.id, alice);
  await c.orchestrator.tick();
  assert.equal((await c.orchestrator.status(c.id)).status, 'cancelling');
  await c.orchestrator.recover();
  await c.orchestrator.tick();
  await c.orchestrator.tick();
  const status = await c.orchestrator.status(c.id);
  assert.equal(status.status, 'cancelled');
  assert.equal([...c.engine.runs.values()][0].state, 'cancelled');
});

test('campaign time keeps counting while a paused campaign still computes', async () => {
  const c = await setup();
  await launch(c);
  await c.orchestrator.pause(c.id, alice);
  c.time.advance(50);
  assert.equal((await c.orchestrator.status(c.id)).elapsedSeconds, 50);
  c.engine.advance(3);
  await c.orchestrator.tick();
  c.time.advance(500);
  assert.equal((await c.orchestrator.status(c.id)).elapsedSeconds, 50);
});

test('the campaign duration budget stops work and holds after a state change', async () => {
  const c = await setup({ spec: { budgets: { maxCampaignSeconds: 100 } } });
  await launch(c);
  c.time.advance(200);
  await c.orchestrator.tick();
  await c.orchestrator.tick();
  const status = await c.orchestrator.status(c.id);
  assert.deepEqual(status.blocks, ['campaign-duration']);
  assert.equal(status.status, 'paused');
  await rejects(c.orchestrator.resume(c.id, alice), 'budget-blocked');
  await c.orchestrator.replacePlan(c.id, { ...campaign({ budgets: { maxCampaignSeconds: 100 } }), ...alice });
  await approve(c.orchestrator, c.id);
  await rejects(c.orchestrator.start(c.id), 'budget-blocked');
  assert.equal(c.engine.runs.size, 1);
});

test('provenance keeps each real attempt with its own outcome and is accepted by UFD-007', async () => {
  const { loadProvenance } = await import('../src/provenance/index.mjs');
  const c = await setup();
  c.engine.fail('validate');
  await launch(c);
  await drive(c);
  await c.orchestrator.rerun(c.id, c.ids[1], { ...alice, reason: 'again' });
  const manifest = await c.orchestrator.provenance(c.id);
  loadProvenance(manifest);
  const runs = manifest.nodes.filter((n) => n.type === 'run');
  assert.deepEqual(runs.map((n) => n.status), ['completed', 'completed']);
  assert.equal(runs[0].environment.planFingerprint, c.input.plan.planFingerprint);
  assert.deepEqual(runs[0].seeds, [2]);
});

test('a dead owner lock is recovered by concurrent writers without losing an update', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ufd-orchestrator-lock-'));
  await fileStore(directory).transaction((s) => { s.n = 0; });
  for (let round = 0; round < 5; round++) {
    await writeFile(join(directory, 'orchestrator.lock'), '999999999');
    await Promise.all(Array.from({ length: 6 }, () => fileStore(directory).transaction((s) => { s.n += 1; })));
  }
  assert.equal((await fileStore(directory).read()).n, 30);
});

test('a suspension before the first checkpoint can only be restarted explicitly', async () => {
  const c = await setup();
  await launch(c);
  await c.orchestrator.suspend(c.id, c.ids[0], alice);
  await c.orchestrator.tick();
  await rejects(c.orchestrator.resumeExperiment(c.id, c.ids[0], alice), 'no-checkpoint');
  await c.orchestrator.rerun(c.id, c.ids[0], { ...alice, reason: 'no checkpoint' });
  const status = await drive(c);
  assert.equal(status.status, 'completed');
});
