// Synthetic inventories and tool outputs only; no hardware is required.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMANDS, commandProvider, discover, engineStatusProvider, estimateResources, fromRemoteInventory,
  linuxProvider, mergeInventory, nodeProvider, planResources, runCommand,
} from '../src/resource-planner/index.mjs';
import { parseNvidiaSmi, parseRocmSmi, parseWindowsCim, parseXpuSmi } from '../src/resource-planner/providers.mjs';

const GiB = 1024 ** 3;
const gpu = (id, total, extra = {}) => ({ stableId: `gpu:${id}`, model: 'Card A', vendor: 'NVIDIA',
  kind: 'gpu', memoryType: 'dedicated', totalBytes: total * GiB, availableBytes: total * GiB,
  runtimes: ['cuda'], precisions: ['fp32', 'fp16', 'bf16'], ...extra });
const host = (accelerators = [], { ram = 64, free = 48, disk = 500, ...extra } = {}) => mergeInventory([{
  source: 'synthetic', level: 'verified', observation: {
    memory: { totalBytes: ram * GiB, availableBytes: free * GiB }, storage: { availableBytes: disk * GiB },
    software: { torch: '2.0', bitsandbytes: '1' }, accelerators, ...extra } }]);
const lora = { mode: 'lora', parameters: 1_000_000_000, weightPrecision: 'fp16', computePrecision: 'fp16',
  hiddenSize: 2048, layers: 16, heads: 16, loraRank: 8, batchSize: 2, contextLength: 512, datasetBytes: GiB };
const plan = (inventory, workload = lora) => planResources({ inventory, workload });
const of = (result, id) => result.assessments.find((a) => a.target === id);

test('plans on a CPU-only host', () => {
  const result = plan(host(), { ...lora, weightPrecision: 'fp32', computePrecision: 'fp32' });
  assert.deepEqual(result.assessments.map((a) => a.target), ['cpu']);
  assert.equal(result.verdict, 'compatible-by-estimate');
  assert.deepEqual(result.multiDevice, []);
  assert.match(result.notice, /not guaranteed/);
});

test('distinguishes a fitting GPU from insufficient memory of each kind', () => {
  const memory = { totalBytes: 64 * GiB, availableBytes: 48 * GiB, poolId: 'host' };
  assert.equal(of(plan(host([gpu(1, 24, { poolId: 'gpu:1' })], { memory })),
    'accelerator-0').verdict, 'compatible-by-estimate');
  const small = of(plan(host([gpu(1, 2)])), 'accelerator-0');
  assert.deepEqual([small.verdict, small.insufficient], ['insufficient', ['memory']]);
  assert.deepEqual(of(plan(host([gpu(1, 24)], { ram: 1, free: 1 })), 'accelerator-0').insufficient,
    ['host-memory']);
  assert.ok(of(plan(host([gpu(1, 24)], { disk: 0 })), 'accelerator-0').insufficient.includes('storage'));
  const busy = of(plan(host([gpu(1, 24, { availableBytes: GiB })])), 'accelerator-0');
  assert.ok(busy.conditions.includes('memory-must-be-freed'));
  assert.equal(busy.risk, 'saturation-likely');
});

test('requires a verified runtime and precision before saying compatible', () => {
  const declared = of(plan(host([gpu(1, 24, { runtimes: [], precisions: [] })])), 'accelerator-0');
  assert.equal(declared.verdict, 'compatible-with-conditions');
  for (const condition of ['compute-runtime-not-verified', 'precision-support-not-verified'])
    assert.ok(declared.conditions.includes(condition));
});

test('never adds shared memory to host memory nor trusts an OS-reported adapter size', () => {
  const shared = plan(host([gpu(1, 1, { memoryType: 'shared' })]));
  assert.equal(of(shared, 'accelerator-0').totalBytes, 64 * GiB);
  assert.ok(of(shared, 'accelerator-0').conditions.includes('shared-with-host-memory'));
  const cim = mergeInventory([{ source: 'os', level: 'detected', observation: {
    memory: { totalBytes: 16 * GiB, availableBytes: 8 * GiB },
    accelerators: [{ model: 'Integrated', reportedBytes: GiB }] } }]);
  assert.equal(of(plan(cim), 'accelerator-0').verdict, 'unknown');
});

test('never pools the memory of several GPUs', () => {
  const inference = { mode: 'inference', parameters: 7_000_000_000, weightPrecision: 'fp16',
    hiddenSize: 4096, layers: 32, contextLength: 1024 };
  const result = plan(host([gpu(1, 12), gpu(2, 12)]), inference);
  // Together 24 GiB, but neither device holds the 13 GiB of weights.
  assert.ok(result.assessments.filter((a) => a.kind === 'gpu').every((a) => a.verdict === 'insufficient'));
  const split = result.multiDevice.find((s) => s.strategy === 'model-parallel');
  assert.equal(split.verdict, 'compatible-with-conditions');
  assert.ok(split.conditions.includes('multi-device-software-not-verified'));
  assert.ok(split.conditions.includes('interconnect-unknown'));
});

test('handles unequal, heterogeneous and incompatible devices', () => {
  const strategies = (devices) => Object.fromEntries(plan(host(devices)).multiDevice.map((s) => [s.strategy, s]));
  const unequal = strategies([gpu(1, 24), gpu(2, 8)]);
  assert.equal(unequal['data-parallel'].smallestAvailableBytes, 8 * GiB);
  assert.ok(unequal['tensor-parallel'].reasons.includes('needs-identical-devices'));
  const mixed = strategies([gpu(1, 24), gpu(2, 24, { vendor: 'AMD', model: 'Card B', runtimes: ['rocm'] })]);
  for (const s of Object.values(mixed)) {
    assert.equal(s.verdict, 'not-applicable', s.strategy);
    assert.ok(s.reasons.includes('different-vendors') && s.reasons.includes('no-common-runtime'));
  }
  assert.equal(new Set(host([gpu(1, 8), gpu(2, 8)]).accelerators.map((a) => a.id)).size, 2);
});

test('keeps contradictions visible and takes the cautious value', () => {
  const source = (name, level, total) => ({ source: name, level,
    observation: { accelerators: [gpu(1, total)] } });
  const same = mergeInventory([source('a', 'detected', 24), source('b', 'detected', 16)]);
  assert.equal(same.accelerators.length, 1);
  assert.equal(same.accelerators[0].totalBytes.value, 16 * GiB);
  assert.deepEqual(same.conflicts.map((c) => c.field.split('.').at(-1)).sort(), ['availableBytes', 'totalBytes']);
  const stronger = mergeInventory([source('a', 'declared', 16), source('b', 'verified', 24)]);
  assert.equal(stronger.accelerators[0].totalBytes.value, 24 * GiB);
  assert.equal(stronger.conflicts.length, 2);
  const claim = mergeInventory([{ source: 'remote', level: 'declared',
    observation: { level: 'verified', accelerators: [gpu(1, 8, { level: 'verified' })] } }]);
  assert.equal(claim.accelerators[0].totalBytes.level, 'declared');
});

test('treats a remote inventory as untrusted', () => {
  const remote = { protocol: 'p', node: '24.0.0', cpu: 'Synthetic CPU', threads: 8,
    memory: { totalBytes: 8 * GiB, freeBytes: 4 * GiB }, storage: { freeBytes: GiB },
    gpu: [{ id: '0', name: 'Card A', vramBytes: 8 * GiB, freeVramBytes: 4 * GiB }], engines: [] };
  const inventory = fromRemoteInventory(remote);
  assert.equal(inventory.accelerators[0].availableBytes.level, 'declared');
  assert.ok(of(plan(inventory), 'accelerator-0').conditions.includes('inventory-only-declared'));
  assert.equal(fromRemoteInventory({ ...remote, gpu: null }).accelerators.length, 0);
  for (const bad of [null, { ...remote, memory: { totalBytes: -1 } }, { ...remote, threads: '8' },
    { ...remote, cpu: 'x\u0000y' }, { ...remote, cpu: '$(reboot)' }, { ...remote, gpu: 'all' },
    { ...remote, gpu: Array(65).fill(remote.gpu[0]) }, { ...remote, memory: { totalBytes: 2 ** 60 } }])
    assert.throws(() => fromRemoteInventory(bad), { code: 'invalid-inventory' });
});

test('a missing, slow or broken tool does not lose the inventory', async () => {
  const fail = (error) => async () => { throw error; };
  const result = await discover([
    nodeProvider(),
    commandProvider('nvidia-smi', { run: fail(Object.assign(new Error('x'), { code: 'tool-unavailable' })) }),
    commandProvider('rocm-smi', { run: async () => 'not json C:\\Users\\someone' }),
    // A driver that is installed but not loaded makes the tool exit with an error.
    commandProvider('xpu-smi', { run: fail(Object.assign(new Error('driver'), { code: 9 })) }),
    { id: 'slow', level: 'detected', collect: () => new Promise(() => {}) },
  ], { timeoutMs: 50 });
  assert.deepEqual(Object.fromEntries(result.providers.map((p) => [p.source, p.status])), {
    'node-os': 'ok', 'nvidia-smi': 'unavailable', 'rocm-smi': 'failed', 'xpu-smi': 'failed', slow: 'timeout' });
  assert.ok(result.memory.totalBytes.value > 0);
  assert.ok(!JSON.stringify(result).includes('someone'));
});

test('runs only fixed commands', async () => {
  for (const id of ['cmd', 'nvidia-smi; whoami', '../nvidia-smi', 'constructor', '__proto__'])
    await assert.rejects(runCommand(id), { code: 'command-not-allowed' }, id);
  assert.throws(() => commandProvider('toString'), { code: 'command-not-allowed' });
  // No tool is looked up in PATH or the working directory.
  await assert.rejects(runCommand('nvidia-smi', { platform: 'win32', env: {} }), { code: 'tool-unavailable' });
  assert.ok(Object.isFrozen(COMMANDS) && Object.values(COMMANDS).every(Object.isFrozen));
});

test('parses tool outputs and refuses unreadable ones', async () => {
  const [card] = parseNvidiaSmi('0, GPU-abc, Card A, 8192, [N/A], 1.2\n').accelerators;
  assert.deepEqual([card.totalBytes, card.availableBytes, card.stableId.startsWith('gpu-uuid:')],
    [8 * GiB, undefined, true]);
  assert.throws(() => parseNvidiaSmi('NVIDIA-SMI has failed because the driver is not loaded'),
    { code: 'unreadable-output' });
  const windows = parseWindowsCim(JSON.stringify({ processors: [{ Name: 'CPU', NumberOfCores: 2, NumberOfLogicalProcessors: 4 }],
    os: { TotalVirtualMemorySize: 1000, FreeVirtualMemory: 500 }, video: [
      { Name: 'Intel Graphics', AdapterRAM: 1073741824, PNPDeviceID: 'PCI\\VEN_8086' },
      { Name: 'Big', AdapterRAM: 4293918720 }] }));
  assert.equal(windows.cpu.physicalCores, 2);
  assert.equal(windows.accelerators[0].totalBytes, undefined);
  assert.equal(windows.accelerators[0].reportedBytes, GiB);
  assert.equal(windows.accelerators[1].reportedBytes, undefined);
  assert.ok(!JSON.stringify(windows).includes('VEN_8086'));
  const [amd] = parseRocmSmi(JSON.stringify({ card0: { 'Card Series': 'Card R', 'VRAM Total Memory (B)': '100',
    'VRAM Total Used Memory (B)': '40' }, system: { 'Driver version': '6' } })).accelerators;
  assert.deepEqual([amd.availableBytes, amd.driver, amd.vendor], [60, '6', 'AMD']);
  assert.equal(parseXpuSmi('{"device_list":[{"device_id":0,"device_name":"Card X"}]}').accelerators[0].vendor, 'Intel');
  const linux = await linuxProvider({ read: async (path) => (path.endsWith('cpuinfo')
    ? 'processor : 0\nphysical id : 0\ncore id : 0\nflags : fpu avx2 hypervisor\n\nprocessor : 1\nphysical id : 0\ncore id : 0\n'
    : 'MemTotal: 100 kB\nMemAvailable: 50 kB\nSwapTotal: 10 kB\nSwapFree: 10 kB\n') }).collect();
  assert.deepEqual([linux.cpu.physicalCores, linux.cpu.features, linux.memory.availableBytes],
    [1, ['avx2'], 51200]);
});

test('marks as verified only devices the existing PyTorch probe exercised', async () => {
  const result = await discover([engineStatusProvider(async () => ({
    engines: [{ id: 'pytorch', installed: true, version: '2.0' },
      { id: 'x', needsWeights: true, runtime: { python: '3.11', cudaRuntime: '12', devices: [
        { id: 'cpu', name: 'CPU' }, { id: 'cuda:0', name: 'Card A', bytes: 8 * GiB }] } }],
    hardware: { cpu: 'CPU' } }))]);
  assert.equal(result.accelerators[0].runtimes.cuda, 'verified');
  assert.deepEqual(result.accelerators[0].precisions, { fp32: 'verified' });
  assert.equal(result.cpu.model.level, 'detected');
});

test('estimates inference, full training, head training, LoRA and QLoRA', () => {
  const base = { parameters: 100_000_000, weightPrecision: 'fp32', hiddenSize: 768, layers: 12,
    contextLength: 256, batchSize: 4 };
  const full = estimateResources({ ...base, mode: 'full-training' });
  const infer = estimateResources({ ...base, mode: 'inference' });
  const adapter = estimateResources({ ...base, mode: 'lora', loraRank: 8 });
  const quantized = estimateResources({ ...base, mode: 'qlora', loraRank: 8, weightPrecision: 'int4' });
  const head = estimateResources({ ...base, mode: 'head-training', trainableParameters: 10_000 });
  assert.equal(full.components.optimizer.upper, 800_000_000);
  assert.equal(full.components.gradients.upper, 400_000_000);
  assert.equal(adapter.trainableParameters, 2 * 8 * 768 * 12 * 4);
  assert.ok(!infer.components.gradients && infer.storage.checkpointBytes === 0);
  assert.ok(adapter.device.upper < full.device.upper && infer.device.upper < adapter.device.upper);
  assert.ok(quantized.components.weights.upper < adapter.components.weights.lower);
  assert.equal(head.storage.artifactBytes, 40_000);
  assert.ok(!head.components.addedWeights);
  for (const [mode, weightPrecision] of [['qlora', 'fp16'], ['full-training', 'int8']])
    assert.throws(() => estimateResources({ ...base, mode, weightPrecision }), { code: 'invalid-workload' });
});

test('states uncertainty, and unknown inputs give an unknown verdict', () => {
  const open = { mode: 'lora', parameters: 1_000_000, weightPrecision: 'fp32' };
  const estimate = estimateResources(open);
  assert.equal(estimate.complete, false);
  for (const key of ['trainableParameters', 'contextLength', 'hiddenSize', 'datasetBytes'])
    assert.ok(estimate.missing.includes(key), key);
  assert.ok(estimate.device.upper > estimate.device.lower && estimate.assumptions.length);
  assert.equal(plan(host([gpu(1, 24)]), open).verdict, 'unknown');
  // Weights alone already exceed the device: insufficient even though the rest is unknown.
  const huge = plan(host([gpu(1, 8)], { ram: 4, free: 4 }), { ...open, parameters: 20_000_000_000 });
  assert.equal(huge.verdict, 'insufficient');
});

test('covers vision and multimodal inputs and memory savers', () => {
  const vision = { mode: 'full-training', modality: 'vision', parameters: 20_000_000, weightPrecision: 'fp32',
    hiddenSize: 384, layers: 12, imageSize: 224, patchSize: 16, datasetBytes: 1 };
  const small = estimateResources(vision).components.activations.upper;
  assert.ok(estimateResources({ ...vision, imageSize: 448 }).components.activations.upper > small);
  assert.ok(estimateResources({ ...vision, gradientCheckpointing: true }).components.activations.upper < small);
  assert.ok(estimateResources({ ...vision, modality: 'multimodal', contextLength: 128 }).components.activations.upper > small);
  const measured = estimateResources({ mode: 'inference', modality: 'vision', parameters: 1, weightPrecision: 'fp32',
    activationBytesPerSample: 1000, batchSize: 2 });
  assert.equal(measured.complete, true);
});

test('recommends without applying', () => {
  const inventory = host([gpu(1, 4)]);
  const before = JSON.stringify(inventory);
  const result = plan(inventory, { ...lora, batchSize: 16 });
  const actions = result.recommendations.map((r) => r.action);
  for (const action of ['reduce-batch-size', 'gradient-accumulation', 'gradient-checkpointing', 'qlora'])
    assert.ok(actions.includes(action), action);
  assert.ok(result.recommendations.every((r) => r.applied === false));
  assert.equal(JSON.stringify(inventory), before);
  const offload = plan(host([gpu(1, 6)]), { mode: 'inference', parameters: 3_000_000_000, weightPrecision: 'fp16',
    hiddenSize: 2048, layers: 16, contextLength: 512 });
  assert.ok(offload.recommendations.some((r) => r.action === 'offload-weights-to-host-memory'));
});

// Shapes seen on a real Windows host: the same card under two names, identifiers and driver notations.
test('merges two tools describing one card without false contradictions', () => {
  const nvidia = { accelerators: [gpu('x', 1, { stableId: 'gpu-uuid:1', model: 'GeForce GT 540M', driver: '388.57' })] };
  const windows = { accelerators: [{ stableId: 'gpu-uuid:1', model: 'NVIDIA GeForce GT 540M', driver: '23.21.13.8857' }] };
  const merged = mergeInventory([{ source: 'nvidia-smi', level: 'detected', observation: nvidia },
    { source: 'windows-cim', level: 'detected', observation: windows }]);
  assert.equal(merged.accelerators.length, 1);
  assert.deepEqual(merged.conflicts, []);
  const clash = mergeInventory([{ source: 'nvidia-smi', level: 'detected', observation: nvidia },
    { source: 'windows-cim', level: 'detected', observation: { accelerators: [
      { stableId: 'gpu-uuid:1', model: 'NVIDIA GeForce GT 540M', totalBytes: 2 * GiB }] } }]);
  assert.ok(of(plan(clash), 'accelerator-0').conditions.includes('contradictory-inventory'));
});
