// Advice only: nothing is reserved, configured or started.
import { BYTES, checkWorkload, estimateResources } from './estimate.mjs';
import { compare, ensure } from './validate.mjs';

export const VERDICTS = Object.freeze(['compatible-by-estimate', 'compatible-with-conditions',
  'unknown', 'insufficient']);
const [FITS, CONDITIONAL, UNKNOWN, INSUFFICIENT] = VERDICTS;
const value = (fact) => fact?.value;

function targets(inventory) {
  const memory = inventory.memory ?? {};
  const cpu = { id: 'cpu', kind: 'cpu', model: value(inventory.cpu?.model) ?? null,
    total: value(memory.totalBytes), available: value(memory.availableBytes), shared: true };
  return [cpu, ...inventory.accelerators.map((a) => {
    const unified = value(memory.unified) && value(a.memoryType) !== 'dedicated';
    const shared = unified || ['shared', 'unified'].includes(value(a.memoryType));
    return { id: a.id, kind: value(a.kind) ?? 'gpu', model: value(a.model), vendor: value(a.vendor),
      // Shared memory is the host's memory: it is never added to it.
      total: shared ? value(memory.totalBytes) : value(a.totalBytes),
      available: shared ? value(memory.availableBytes) : value(a.availableBytes),
      shared, memoryTypeKnown: Boolean(a.memoryType) || Boolean(unified),
      runtimes: a.runtimes ?? {}, precisions: a.precisions ?? {} };
  })];
}

// `constraints` rule a target out, `conditions` must be checked before relying on it.
function assess(target, need, workload, inventory, margin) {
  const conditions = [];
  const constraints = [];
  const precisions = [...new Set([workload.weightPrecision, workload.computePrecision ?? 'fp32'])];
  const required = { lower: need.device.lower, upper: Math.ceil(need.device.upper * (1 + margin)) };
  const short = [];

  if (target.total !== undefined && required.lower > target.total) short.push('memory');
  if (inventory.memory?.totalBytes?.level === 'declared') conditions.push('inventory-only-declared');
  if (need.storage.datasetBytes === null && need.mode !== 'inference') conditions.push('dataset-size-unknown');
  const freeStorage = value(inventory.storage?.availableBytes);
  if (freeStorage === undefined) conditions.push('free-storage-unknown');
  else if (need.storage.totalBytes > freeStorage) short.push('storage');
  const hostTotal = value(inventory.memory?.totalBytes);
  const hostFree = value(inventory.memory?.availableBytes);
  if (target.kind !== 'cpu') {
    if (hostTotal !== undefined && need.host.lower > hostTotal) short.push('host-memory');
    else if (hostFree === undefined) conditions.push('host-memory-unknown');
    else if (need.host.upper > hostFree) conditions.push('host-memory-may-be-short');
  }

  if (target.kind === 'cpu') {
    if (workload.mode === 'qlora') constraints.push('qlora-needs-a-supported-accelerator');
    if (!value(inventory.software?.torch)) conditions.push('framework-not-detected');
    if (precisions.some((p) => p !== 'fp32')) conditions.push('precision-support-not-verified');
  } else {
    if (!Object.values(target.runtimes).includes('verified')) conditions.push('compute-runtime-not-verified');
    if (precisions.some((p) => target.precisions[p] !== 'verified'))
      conditions.push('precision-support-not-verified');
    if (!target.memoryTypeKnown) conditions.push('memory-type-unknown');
    if (target.shared) conditions.push('shared-with-host-memory');
  }
  if (workload.weightPrecision.startsWith('int') && !value(inventory.software?.bitsandbytes))
    conditions.push('quantization-support-not-verified');
  if (inventory.conflicts.some((c) => c.field.startsWith(target.kind === 'cpu' ? 'memory' : `accelerator:${target.model}`)))
    conditions.push('contradictory-inventory');

  let verdict;
  if (short.length) verdict = INSUFFICIENT;
  else if (constraints.length || !need.complete || target.total === undefined) verdict = UNKNOWN;
  else {
    if (target.available === undefined) conditions.push('available-memory-unknown');
    else if (required.upper > target.available) conditions.push(required.lower > target.available
      ? 'memory-must-be-freed' : 'estimate-range-exceeds-available-memory');
    if (required.upper > target.total) conditions.push('estimate-range-exceeds-total-memory');
    verdict = conditions.length ? CONDITIONAL : FITS;
  }
  const headroom = target.available === undefined ? null : target.available - required.upper;
  return { target: target.id, kind: target.kind, model: target.model, verdict,
    requiredBytes: required, totalBytes: target.total ?? null, availableBytes: target.available ?? null,
    worstCaseHeadroomBytes: headroom, insufficient: short, constraints,
    conditions: [...new Set(conditions)].sort(compare),
    risk: headroom === null ? 'unknown' : headroom < 0 ? 'saturation-likely'
      : headroom < 0.1 * target.available ? 'saturation-possible' : 'low-by-estimate' };
}

const best = (list) => list.map((a) => a.verdict)
  .sort((a, b) => VERDICTS.indexOf(a) - VERDICTS.indexOf(b))[0] ?? UNKNOWN;

function recommendations(workload, devices, inventory, margin, current) {
  const found = [];
  const training = workload.mode !== 'inference';
  const evaluate = (changes) => {
    const next = { ...workload, ...changes };
    const need = estimateResources(next);
    return { verdictAfter: best(devices.map((d) => assess(d, need, next, inventory, margin))),
      requiredUpperBytesAfter: Math.ceil(need.device.upper * (1 + margin)) };
  };
  const propose = (action, changes, note) => found.push({ action, changes,
    ...evaluate(changes), note, applied: false });
  const batch = workload.batchSize ?? 1;
  if (batch > 1) {
    const half = Math.max(1, Math.floor(batch / 2));
    propose('reduce-batch-size', { batchSize: half }, 'may change convergence or throughput');
    if (training) propose('gradient-accumulation',
      { batchSize: half, gradientAccumulation: (workload.gradientAccumulation ?? 1) * Math.ceil(batch / half) },
      'keeps the effective batch; slower');
  }
  if (training && !workload.gradientCheckpointing)
    propose('gradient-checkpointing', { gradientCheckpointing: true }, 'trades computation for memory');
  if ((workload.computePrecision ?? 'fp32') === 'fp32')
    propose('reduced-compute-precision', { computePrecision: 'bf16' }, 'numerical behaviour must be validated');
  if (workload.mode === 'inference' && BYTES[workload.weightPrecision] > 1)
    propose('quantize-weights', { weightPrecision: 'int8' }, 'quality must be re-evaluated');
  if (workload.mode === 'lora') propose('qlora', { mode: 'qlora', weightPrecision: 'int4' },
    'needs a supported accelerator and library; quality must be re-evaluated');
  if (workload.mode === 'full-training' && workload.loraRank)
    propose('lora-instead-of-full-training', { mode: 'lora' }, 'a different training method');
  const usable = current.filter((a) => a.verdict === FITS || a.verdict === CONDITIONAL);
  if (usable.length) found.push({ action: 'select-device', targets: usable.map((a) => a.target),
    note: 'choice belongs to the compute manager', applied: false });
  return found;
}

const vendorsDiffer = (list) => new Set(list.map((d) => d.vendor ?? d.model)).size > 1;

/** No multi-device configuration is ever more than conditional: none has been tested. */
export function multiDevice(inventory, workload, need, margin) {
  const devices = targets(inventory).filter((d) => d.kind !== 'cpu');
  if (devices.length < 2) return [];
  const training = workload.mode !== 'inference';
  const dedicated = devices.filter((d) => !d.shared);
  const identical = new Set(dedicated.map((d) => `${d.model}/${d.total}`)).size === 1;
  const smallest = Math.min(...dedicated.map((d) => d.available ?? 0));
  const known = dedicated.every((d) => d.available !== undefined);
  const strategies = ['data-parallel', 'model-parallel', 'tensor-parallel', 'pipeline-parallel', 'sharding'];
  return strategies.map((strategy) => {
    const reasons = [];
    const conditions = ['multi-device-software-not-verified'];
    if (dedicated.length < 2) reasons.push('fewer-than-two-dedicated-devices');
    if (vendorsDiffer(dedicated)) reasons.push('different-vendors');
    if (dedicated.some((d) => !Object.keys(d.runtimes).length)) conditions.push('runtime-unknown');
    else if (!Object.keys(dedicated[0]?.runtimes ?? {}).some((r) => dedicated.every((d) => d.runtimes[r])))
      reasons.push('no-common-runtime');
    if (strategy === 'data-parallel' && !training) reasons.push('training-only');
    if (strategy === 'tensor-parallel' && !identical) reasons.push('needs-identical-devices');
    if (strategy === 'sharding' && !training) reasons.push('training-only');
    if (!inventory.links.length) conditions.push('interconnect-unknown');
    if (!identical) conditions.push('slowest-device-sets-the-pace');

    const n = dedicated.length || 1;
    const c = need.components;
    const size = (part) => part?.upper ?? 0;
    const state = size(c.gradients) + size(c.optimizer);
    // What each device must hold. VRAM is never pooled: this is checked device by device.
    const perDevice = {
      'data-parallel': size(c.weights) + size(c.addedWeights) + state +
        size(c.activations) / Math.min(n, workload.batchSize ?? 1) + size(c.runtime),
      'model-parallel': (size(c.weights) + size(c.addedWeights) + state + size(c.activations)) / n + size(c.runtime),
      'pipeline-parallel': (size(c.weights) + size(c.addedWeights) + state + size(c.activations)) / n + size(c.runtime),
      'tensor-parallel': (size(c.weights) + size(c.addedWeights) + state) / n + size(c.activations) + size(c.runtime),
      sharding: size(c.weights) + size(c.addedWeights) + state / n + size(c.activations) + size(c.runtime),
    }[strategy];
    const required = Math.ceil(perDevice * (1 + margin));
    const verdict = reasons.length ? 'not-applicable'
      : !known || !need.complete ? UNKNOWN
        : required > smallest ? INSUFFICIENT : CONDITIONAL;
    return { strategy, devices: dedicated.map((d) => d.id), perDeviceBytes: required,
      smallestAvailableBytes: known ? smallest : null, verdict, reasons, conditions };
  });
}

function offload(need, devices, inventory, margin) {
  const hostFree = value(inventory.memory?.availableBytes);
  if (need.mode !== 'inference' || !need.complete || hostFree === undefined) return [];
  return devices.filter((d) => d.kind !== 'cpu' && !d.shared && d.available !== undefined &&
    need.device.upper * (1 + margin) > d.available &&
    // The activations must stay on the device; only weights can move out.
    ((need.components.activations?.upper ?? 0) + need.components.runtime.upper) * (1 + margin) <= d.available &&
    need.device.upper * (1 + margin) <= d.available + hostFree - need.host.upper)
    .map((d) => ({ action: 'offload-weights-to-host-memory', targets: [d.id], verdictAfter: CONDITIONAL,
      note: 'much slower; needs framework support that is not verified', applied: false }));
}

export function planResources({ inventory, workload, safetyMargin = 0.15 }) {
  ensure(inventory?.schemaVersion === 1 && Array.isArray(inventory.accelerators), 'invalid-inventory', 'inventory');
  ensure(Number.isFinite(safetyMargin) && safetyMargin >= 0 && safetyMargin <= 2, 'invalid-workload', 'safetyMargin');
  checkWorkload(workload);
  const need = estimateResources(workload);
  const devices = targets(inventory);
  const assessments = devices.map((d) => assess(d, need, workload, inventory, safetyMargin));
  const unknown = [...need.missing.map((key) => `workload.${key}`),
    ...(value(inventory.storage?.availableBytes) === undefined ? ['inventory.storage'] : []),
    ...devices.filter((d) => d.total === undefined).map((d) => `inventory.${d.id}.memory`)];
  return {
    schemaVersion: 1, kind: 'ufd.resource-plan',
    notice: 'Estimates only. Fitting in memory is not guaranteed.',
    verdict: best(assessments),
    safetyMargin,
    estimate: need,
    assessments,
    multiDevice: multiDevice(inventory, workload, need, safetyMargin),
    recommendations: [...recommendations(workload, devices, inventory, safetyMargin, assessments),
      ...offload(need, devices, inventory, safetyMargin)],
    missingInformation: unknown.sort(compare),
    contradictions: inventory.conflicts,
  };
}
