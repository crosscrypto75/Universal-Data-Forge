// Non-regression for the DOT-UFD-001 findings on UFD-009, with the audit's own scenarios and their expected outcome.
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUfdServer } from '../src/web-app.mjs';
import assert from 'node:assert/strict';
import { deviceEstimate, mergeInventory, planResources } from '../src/resource-planner/index.mjs';

const GiB = 1024 ** 3;
const gpu = (id, gib = 8, more = {}) => ({ stableId: `gpu:${id}`, model: 'test GPU', vendor: 'NVIDIA',
  kind: 'gpu', memoryType: 'dedicated', totalBytes: gib * GiB, availableBytes: gib * GiB,
  runtimes: ['cuda'], precisions: ['fp32'], ...more });
const source = (observation, name = 'fixture') => ({ source: name, level: 'verified', observation });
const inventory = (devices, { ram = 64, free = 64, disk = 500 } = {}) => mergeInventory([source({
  memory: { totalBytes: ram * GiB, availableBytes: free * GiB }, storage: { availableBytes: disk * GiB },
  software: { torch: '2.0' }, accelerators: devices })]);
const train = { mode: 'full-training', parameters: 100_000_000, weightPrecision: 'fp32',
  activationBytesPerSample: 1_000_000, batchSize: 5, datasetBytes: GiB };
const plan = (inv, workload = train) => planResources({ inventory: inv, workload });
const ofKind = (result) => result.assessments.filter((a) => a.kind === 'gpu');

test('B009-X1: each device keeps its own verdict and an unknown id borrows none', () => {
  const result = plan(inventory([gpu(0, 1)]));
  assert.equal(result.verdict, 'compatible-by-estimate');
  assert.equal(result.verdictScope, 'best-device');
  assert.equal(deviceEstimate(result, 'accelerator-0').verdict, 'insufficient');
  assert.equal(deviceEstimate(result, 'cpu').verdict, 'compatible-by-estimate');
  assert.deepEqual(deviceEstimate(result, 'accelerator-9'), { verdict: 'unknown', device: 'accelerator-9',
    memory: null, ramBytes: null, vramBytes: null, storageBytes: null,
    seconds: null, cost: null });
});

test('B009-X2: a CPU reservation covers the CPU need; a shared memory is counted once', () => {
  const heavy = plan(inventory([]), { ...train, parameters: 500_000_000, activationBytesPerSample: 100_000_000 });
  const cpu = deviceEstimate(heavy, 'cpu');
  assert.equal(cpu.ramBytes, heavy.assessments[0].requiredBytes.upper);
  assert.ok(cpu.ramBytes >= heavy.assessments[0].requiredBytes.lower);
  assert.equal(cpu.vramBytes, 0);
  const shared = plan(inventory([gpu(0, 1, { memoryType: 'shared' })]));
  const one = deviceEstimate(shared, 'accelerator-0');
  assert.equal(one.vramBytes, 0);
  assert.equal(one.ramBytes, shared.assessments[1].requiredBytes.upper);
  const dedicated = deviceEstimate(plan(inventory([gpu(0)])), 'accelerator-0');
  assert.ok(dedicated.ramBytes > 0 && dedicated.vramBytes > 0);
  const incomplete = plan(inventory([]), { mode: 'inference', parameters: 1000, weightPrecision: 'fp32' });
  assert.equal(deviceEstimate(incomplete, 'cpu').ramBytes, null);
});

test('B009-01: a common shortage applies to every multi-device strategy', () => {
  for (const [options, missing] of [[{ disk: 0 }, 'storage'], [{ ram: 0, free: 0 }, 'host-memory']]) {
    const result = plan(inventory([gpu(0), gpu(1)], options));
    assert.ok(result.multiDevice.every((s) => ['insufficient', 'not-applicable'].includes(s.verdict)), missing);
    assert.ok(result.multiDevice.every((s) => s.insufficient.includes(missing)));
  }
  const unknownDisk = mergeInventory([source({ accelerators: [gpu(0), gpu(1)] })]);
  assert.ok(plan(unknownDisk).multiDevice.every((s) => s.conditions.includes('free-storage-unknown') &&
    s.conditions.includes('host-memory-unknown')));
});

test('B009-02: the proposed accumulation keeps the effective batch exactly', () => {
  for (let batchSize = 2; batchSize <= 64; batchSize += 1)
    for (const gradientAccumulation of [1, 3]) {
      const found = plan(inventory([]), { ...train, batchSize, gradientAccumulation })
        .recommendations.find((r) => r.action === 'gradient-accumulation');
      assert.equal(found.changes.batchSize * found.changes.gradientAccumulation, batchSize * gradientAccumulation);
      assert.ok(found.changes.batchSize < batchSize);
    }
});

test('B009-03: an unknown memory type is neither private nor shared', () => {
  const unknown = { memoryType: undefined };
  const two = plan(inventory([gpu(0, 8, unknown), gpu(1, 8, unknown)]));
  assert.ok(ofKind(two).every((a) => a.memory === 'unknown'));
  for (const s of two.multiDevice.filter((x) => x.verdict !== 'not-applicable')) {
    assert.equal(s.verdict, 'unknown');
    assert.ok(s.conditions.includes('memory-type-unknown'));
    assert.equal(s.smallestAvailableBytes, null);
  }
  const shared = plan(inventory([gpu(0, 8, { memoryType: 'shared' }), gpu(1, 8, { memoryType: 'shared' })]));
  assert.ok(shared.multiDevice.every((s) => s.verdict === 'not-applicable'));
  const mixed = plan(inventory([gpu(0), gpu(1), gpu(2, 8, unknown)]));
  const split = mixed.multiDevice.find((s) => s.strategy === 'model-parallel');
  assert.equal(split.devices.length, 2);
  assert.ok(split.conditions.includes('memory-type-unknown'));
});

test('B009-04: free space above the total is unknown and reported, never a low risk', () => {
  const bad = inventory([gpu(0, 1, { availableBytes: 24 * GiB })], { ram: 8, free: 16 });
  assert.deepEqual(bad.conflicts.map((c) => [c.field, c.reason]), [
    ['memory.availableBytes', 'available-exceeds-total'],
    ['accelerator:test GPU.availableBytes', 'available-exceeds-total']]);
  const result = plan(bad);
  for (const a of result.assessments) {
    assert.equal(a.availableBytes, null);
    assert.equal(a.risk, 'unknown');
    assert.ok(a.conditions.includes('contradictory-inventory') || a.verdict === 'insufficient');
  }
  // Each source alone is consistent; together they are not.
  const merged = mergeInventory([source({ storage: { totalBytes: GiB } }, 'a'),
    source({ storage: { availableBytes: 500 * GiB } }, 'b')]);
  assert.equal(merged.storage.availableBytes, undefined);
  assert.equal(merged.conflicts[0].reason, 'available-exceeds-total');
  // A hand-built inventory is not trusted either.
  const forged = inventory([gpu(0, 1)]);
  forged.accelerators[0].availableBytes.value = 24 * GiB;
  assert.equal(plan(forged).assessments[1].availableBytes, null);
});

const light = { mode: 'inference', parameters: 100_000_000, weightPrecision: 'fp32', activationBytesPerSample: 1000 };

test('review: a reservation that exceeds the host is never an unqualified success', () => {
  const size = 2_952_606_943;
  const tight = mergeInventory([source({ memory: { totalBytes: size, availableBytes: size },
    storage: { availableBytes: 500 * GiB }, software: { torch: '2.0' } })]);
  const result = plan(tight, light);
  const cpu = result.assessments[0];
  assert.ok(deviceEstimate(result, 'cpu').ramBytes > size);
  assert.equal(cpu.requiredBytes.upper, deviceEstimate(result, 'cpu').ramBytes);
  assert.notEqual(cpu.verdict, 'compatible-by-estimate');
  assert.equal(cpu.risk, 'saturation-likely');
  const host = mergeInventory([source({ memory: { totalBytes: 64 * GiB, availableBytes: result.estimate.host.upper + 1 },
    storage: { availableBytes: 500 * GiB }, accelerators: [gpu(0)] })]);
  const dedicated = plan(host, light).assessments[1];
  assert.ok(dedicated.conditions.includes('host-memory-may-be-short'));
  assert.notEqual(dedicated.risk, 'low-by-estimate');
});

test('review: a contradicted memory type is unknown whatever the source names', () => {
  const devices = (memoryType) => [gpu(0, 8, { memoryType }), gpu(1, 8, { memoryType })];
  for (const [a, b] of [['a', 'b'], ['b', 'a']]) {
    const merged = mergeInventory([source({ accelerators: devices('dedicated') }, a),
      source({ accelerators: devices('shared') }, b)]);
    const result = plan(merged);
    assert.ok(ofKind(result).every((x) => x.memory === 'unknown'));
    assert.ok(result.multiDevice.every((s) => s.verdict === 'unknown' || s.verdict === 'not-applicable'));
    assert.ok(result.multiDevice.every((s) => s.conditions.includes('contradictory-inventory')));
    assert.ok(!result.multiDevice.find((s) => s.strategy === 'tensor-parallel').reasons.includes('needs-identical-devices'));
  }
});

test('review: incomplete estimates give no storage figure; large batches answer promptly', () => {
  const head = plan(inventory([]), { mode: 'head-training', parameters: 1000, weightPrecision: 'fp32', datasetBytes: 1000 });
  assert.equal(deviceEstimate(head, 'cpu').storageBytes, null);
  const prime = plan(inventory([]), { ...train, batchSize: 999_999_999_989 })
    .recommendations.find((r) => r.action === 'gradient-accumulation');
  assert.deepEqual(prime.changes, { batchSize: 1, gradientAccumulation: 999_999_999_989 });
  const huge = plan(inventory([]), { ...train, batchSize: 2, gradientAccumulation: 2 ** 50 });
  assert.ok(!huge.recommendations.some((r) => r.action === 'gradient-accumulation'));
});

test('cycle 3: an announced saving is the saving actually reserved, device by device', () => {
  for (const devices of [[], [gpu(0)], [gpu(0, 8, { memoryType: 'shared' })], [gpu(0, 8, { memoryType: undefined })]])
    for (const workload of [{ ...light, batchSize: 4 }, { ...train, batchSize: 4 }]) {
      const inv = inventory(devices);
      const now = plan(inv, workload);
      for (const advice of now.recommendations.filter((r) => r.targets && r.verdictAfter)) {
        if (advice.action === 'select-device') continue;
        const then = plan(inv, { ...workload, ...advice.changes });
        for (const t of advice.targets) {
          const [was, will] = [now, then].map((p) => deviceEstimate(p, t.target));
          assert.equal(t.ramBytesAfter, will.ramBytes, advice.action);
          assert.equal(t.vramBytesAfter, will.vramBytes);
          assert.equal(t.savedRamBytes, will.ramBytes === null ? null : was.ramBytes - will.ramBytes);
          assert.equal(t.savedVramBytes, will.vramBytes === null ? null : was.vramBytes - will.vramBytes);
        }
        assert.equal(advice.requiredUpperBytesAfter,
          then.assessments.find((a) => a.target === advice.requiredUpperTarget).requiredBytes.upper);
      }
    }
});

test('cycle 3: shared and unified agree; either one against dedicated does not', () => {
  const two = (a, b) => plan(mergeInventory([source({ accelerators: [gpu(0, 8, { memoryType: a })] }, 'a'),
    source({ accelerators: [gpu(0, 8, { memoryType: b })] }, 'b')]), light);
  for (const [a, b] of [['shared', 'unified'], ['unified', 'shared']]) {
    assert.equal(two(a, b).assessments[1].memory, 'shared');
    assert.deepEqual(two(a, b).contradictions, []);
  }
  for (const other of ['shared', 'unified'])
    for (const [a, b] of [['dedicated', other], [other, 'dedicated']]) {
      assert.equal(two(a, b).assessments[1].memory, 'unknown');
      assert.equal(two(a, b).contradictions.length, 1);
    }
});

test('cycle 3: a contradiction survives the renaming of its device by the merge', () => {
  const named = (model, memoryType, more = {}) => [0, 1].map((i) => gpu(i, 8, { model, memoryType, ...more }));
  const merged = mergeInventory([
    source({ accelerators: named('NVIDIA RTX', 'shared', { level: 'declared' }) }, 'a'),
    { source: 'b', level: 'detected', observation: { accelerators: named('RTX', 'dedicated') } }]);
  const result = plan(merged, light);
  assert.ok(ofKind(result).every((a) => a.memory === 'unknown'));
  assert.ok(result.multiDevice.every((s) => ['unknown', 'not-applicable'].includes(s.verdict)));
  assert.ok(result.contradictions.every((c) => c.field === `accelerator:${merged.accelerators[0].model.value}.memoryType`));
});

test('E006-009-A requires a verified separate pool even for declared dedicated memory', () => {
  const GiB = 1024 ** 3;
  const workload = { mode: 'inference', parameters: 500_000_000, weightPrecision: 'fp32', activationBytesPerSample: 1024 };
  const assess = (hostPool, devicePool, level = 'verified') => planResources({ workload, inventory: mergeInventory([{
    source: 'device-probe', level, observation: { memory: { totalBytes: 6 * GiB, availableBytes: 6 * GiB, unified: true, poolId: hostPool },
      storage: { availableBytes: 500 * GiB }, software: { torch: '2' },
      accelerators: [gpu(0, 24, { poolId: devicePool, runtimes: ['cuda'], precisions: ['fp32'] })] },
  }]) }).assessments[1];
  assert.ok(assess(undefined, undefined).conditions.includes('memory-pool-separation-unverified'));
  assert.ok(assess('unified', 'gpu0', 'detected').conditions.includes('memory-pool-separation-unverified'));
  assert.ok(!assess('unified', 'gpu0').conditions.includes('memory-pool-separation-unverified'));
  assert.equal(assess('unified', 'unified').memory, 'shared');
  const separate = planResources({ workload, inventory: mergeInventory([
    { source: 'host-probe', level: 'verified', observation: { memory: { totalBytes: 6 * GiB,
      availableBytes: 6 * GiB, poolId: 'unified' }, storage: { availableBytes: 500 * GiB } } },
    { source: 'gpu-probe', level: 'verified', observation: { accelerators: [gpu(0, 24, { poolId: 'gpu0' })] } },
  ]) });
  assert.ok(separate.assessments[1].conditions.includes('memory-pool-separation-unverified'));
});

test('E006-009-B attributes conflicts to GPU identity, including prefixes and homonyms', () => {
  for (const other of ['X.5', 'X']) {
    const first = gpu(0, 24, { model: 'X' });
    const second = gpu(1, 24, { model: other });
    const inventory = mergeInventory([
      { source: 'primary', level: 'verified', observation: { accelerators: [first, second] } },
      { source: 'secondary', level: 'detected', observation: { accelerators: [{ ...second, memoryType: 'shared' }] } },
    ]);
    const result = planResources({ inventory, workload: { mode: 'inference', parameters: 100, weightPrecision: 'fp32', activationBytesPerSample: 1024 } });
    const byId = (stableId) => result.assessments.find(({ target }) =>
      target === inventory.accelerators.find((device) => device.stableId.value === stableId).id);
    assert.equal(inventory.accelerators.length, 2);
    assert.equal(byId(first.stableId).memory, 'dedicated');
    assert.ok(!byId(first.stableId).conditions.includes('contradictory-inventory'));
    assert.equal(byId(second.stableId).memory, 'unknown');
    assert.ok(byId(second.stableId).conditions.includes('contradictory-inventory'));
  }
});

test('Compute Manager gives advisory device estimates and rediscovers after restart', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'ufd-resource-api-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  for (let start = 0; start < 2; start++) {
    const server = createUfdServer({ dataDir });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    try {
      const base = 'http://127.0.0.1:' + server.address().port + '/api/compute/';
      const inventory = await fetch(base + 'inventory');
      assert.equal(inventory.status, 200);
      const observed = await inventory.json();
      assert.ok(observed.inventory.memory.totalBytes.value > 0);
      assert.ok(observed.approvedResources.some((r) => r.device === 'cpu'));
      assert.ok(observed.inventory.accelerators.every((d) => d.stableId === undefined));
      const response = await fetch(base + 'plan', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workload: { mode: 'inference', parameters: 1000, weightPrecision: 'fp32', activationBytesPerSample: 100 } }) });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).plan.devices.find((d) => d.device === 'cpu').cost, null);
    } finally { await new Promise((done) => server.close(done)); }
  }
});
