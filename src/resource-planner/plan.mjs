// Advice only: nothing is reserved, configured or started.
import { BYTES, checkWorkload, estimateResources } from './estimate.mjs';
import { compare, ensure } from './validate.mjs';

export const VERDICTS = Object.freeze(['compatible-by-estimate', 'compatible-with-conditions',
  'unknown', 'insufficient']);
const [FITS, CONDITIONAL, UNKNOWN, INSUFFICIENT] = VERDICTS;
const value = (fact) => fact?.value;
// An inventory built elsewhere is not trusted either: impossible free space is unknown.
const possible = (free, total) => (free !== undefined && total !== undefined && free > total ? undefined : free);

function targets(inventory) {
  const memory = inventory.memory ?? {};
  const cpu = { id: 'cpu', kind: 'cpu', model: value(inventory.cpu?.model) ?? null,
    total: value(memory.totalBytes), available: possible(value(memory.availableBytes), value(memory.totalBytes)),
    shared: true, memory: 'host' };
  return [cpu, ...inventory.accelerators.map((a) => {
    const relevant = inventory.conflicts.filter((c) => c.deviceId === a.id);
    const disputed = inventory.conflicts.some((c) => c.field === 'memory.unified') ||
      relevant.some((c) => c.property === 'memoryType');
    const knownPools = memory.poolId?.level === 'verified' && a.poolId?.level === 'verified' &&
      memory.poolId.source === a.poolId.source &&
      !relevant.some((c) => c.property === 'poolId') && !inventory.conflicts.some((c) => c.field === 'memory.poolId');
    const distinct = knownPools && value(memory.poolId) !== value(a.poolId);
    const samePool = knownPools && !distinct;
    const unified = !disputed && value(memory.unified) && value(a.memoryType) !== 'dedicated';
    const shared = samePool || unified || (!disputed && ['shared', 'unified'].includes(value(a.memoryType)));
    return { id: a.id, kind: value(a.kind) ?? 'gpu', model: value(a.model), vendor: value(a.vendor),
      // Shared memory is the host's memory: it is never added to it.
      total: shared ? value(memory.totalBytes) : value(a.totalBytes),
      available: shared ? possible(value(memory.availableBytes), value(memory.totalBytes))
        : possible(value(a.availableBytes), value(a.totalBytes)),
      // Three states: an unknown memory is never taken for a private one.
      shared, distinct, poolId: distinct ? value(a.poolId) : null, memory: shared ? 'shared' : !disputed && value(a.memoryType) === 'dedicated' ? 'dedicated' : 'unknown',
      runtimes: a.runtimes ?? {}, precisions: a.precisions ?? {} };
  })];
}

const margined = (bytes, margin) => Math.ceil(bytes * (1 + margin));
// The CPU and shared memory are one pool holding both needs; otherwise the host holds its own.
function reservation(memory, need, margin) {
  const device = margined(need.device.upper, margin);
  const host = margined(need.host.upper, margin);
  if (memory === 'host' || memory === 'shared') return { ram: Math.max(device, host), vram: 0 };
  // Unknown memory: both are reserved, the cautious reading.
  return { ram: memory === 'dedicated' ? host : Math.max(device, host), vram: device };
}

// What the host and its disk must provide, however the model is split across devices.
function commonLimits(need, inventory, hostBytes) {
  const short = [];
  const conditions = [];
  if (need.storage.datasetBytes === null && need.mode !== 'inference') conditions.push('dataset-size-unknown');
  const freeStorage = possible(value(inventory.storage?.availableBytes), value(inventory.storage?.totalBytes));
  if (freeStorage === undefined) conditions.push('free-storage-unknown');
  else if (need.storage.totalBytes > freeStorage) short.push('storage');
  const hostTotal = value(inventory.memory?.totalBytes);
  const hostFree = possible(value(inventory.memory?.availableBytes), hostTotal);
  if (hostBytes !== null) {
    if (hostTotal !== undefined && need.host.lower > hostTotal) short.push('host-memory');
    else if (hostFree === undefined) conditions.push('host-memory-unknown');
    else if (hostBytes > hostFree) conditions.push('host-memory-may-be-short');
  }
  if (inventory.conflicts.some((c) => /^(memory|storage)\./.test(c.field))) conditions.push('contradictory-inventory');
  return { short, conditions };
}

// `constraints` rule a target out, `conditions` must be checked before relying on it.
function assess(target, need, workload, inventory, margin) {
  const conditions = [];
  const constraints = [];
  const precisions = [...new Set([workload.weightPrecision, workload.computePrecision ?? 'fp32'])];
  const pool = target.memory === 'host' || target.memory === 'shared';
  const reserved = reservation(target.memory, need, margin);
  const required = pool
    ? { lower: Math.max(need.device.lower, need.host.lower), upper: reserved.ram }
    : { lower: need.device.lower, upper: reserved.vram };
  const short = [];

  if (target.total !== undefined && required.lower > target.total) short.push('memory');
  if (inventory.memory?.totalBytes?.level === 'declared') conditions.push('inventory-only-declared');
  // A pool is checked below as a whole.
  const common = commonLimits(need, inventory, pool ? null : reserved.ram);
  short.push(...common.short);
  conditions.push(...common.conditions);

  if (target.kind === 'cpu') {
    if (workload.mode === 'qlora') constraints.push('qlora-needs-a-supported-accelerator');
    if (!value(inventory.software?.torch)) conditions.push('framework-not-detected');
    if (precisions.some((p) => p !== 'fp32')) conditions.push('precision-support-not-verified');
  } else {
    if (!Object.values(target.runtimes).includes('verified')) conditions.push('compute-runtime-not-verified');
    if (precisions.some((p) => target.precisions[p] !== 'verified'))
      conditions.push('precision-support-not-verified');
    if (target.memory === 'unknown') conditions.push('memory-type-unknown');
    if (target.shared) conditions.push('shared-with-host-memory');
    if (target.memory === 'dedicated' && !target.distinct) conditions.push('memory-pool-separation-unverified');
  }
  if (workload.weightPrecision.startsWith('int') && !value(inventory.software?.bitsandbytes))
    conditions.push('quantization-support-not-verified');
  if (inventory.conflicts.some((c) => target.kind !== 'cpu' && c.deviceId === target.id))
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
  const hostDoubt = conditions.includes('host-memory-may-be-short') ? 'saturation-possible'
    : conditions.includes('host-memory-unknown') ? 'unknown' : null;
  return { target: target.id, kind: target.kind, memory: target.memory, model: target.model, verdict,
    requiredBytes: required, totalBytes: target.total ?? null, availableBytes: target.available ?? null,
    worstCaseHeadroomBytes: headroom, insufficient: short, constraints,
    conditions: [...new Set(conditions)].sort(compare),
    poolSeparation: target.shared ? 'shared-with-host' : target.distinct ? 'verified-distinct' : 'unverified',
    runtimes: target.runtimes ?? {},
    risk: headroom === null ? 'unknown' : headroom < 0 ? 'saturation-likely'
      : headroom < 0.1 * target.available ? 'saturation-possible' : hostDoubt ?? 'low-by-estimate' };
}

const best = (list) => list.map((a) => a.verdict)
  .sort((a, b) => VERDICTS.indexOf(a) - VERDICTS.indexOf(b))[0] ?? UNKNOWN;

function recommendations(workload, devices, inventory, margin, current) {
  const found = [];
  const training = workload.mode !== 'inference';
  const before = estimateResources(workload);
  // The same figures as the assessments and `deviceEstimate`, so a saving announced is a saving reserved.
  const evaluate = (changes) => {
    const next = { ...workload, ...changes };
    const need = estimateResources(next);
    const after = devices.map((d) => assess(d, need, next, inventory, margin));
    const targets = devices.map((d, i) => {
      const [was, will] = [before, need].map((n) => (n.complete ? reservation(d.memory, n, margin) : null));
      return { target: d.id, verdictAfter: after[i].verdict,
        requiredUpperBytesAfter: will ? after[i].requiredBytes.upper : null,
        ramBytesAfter: will?.ram ?? null, vramBytesAfter: will?.vram ?? null,
        savedRamBytes: was && will ? was.ram - will.ram : null,
        savedVramBytes: was && will ? was.vram - will.vram : null };
    });
    const verdictAfter = best(after);
    // The top-level figure is that of the least demanding device with the best verdict.
    const [leading] = targets.filter((t) => t.verdictAfter === verdictAfter)
      .sort((a, b) => a.requiredUpperBytesAfter - b.requiredUpperBytesAfter);
    return { verdictAfter, requiredUpperBytesAfter: leading?.requiredUpperBytesAfter ?? null,
      requiredUpperTarget: leading?.target ?? null, targets };
  };
  const propose = (action, changes, note) => found.push({ action, changes,
    ...evaluate(changes), note, applied: false });
  const batch = workload.batchSize ?? 1;
  if (batch > 1) {
    const half = Math.max(1, Math.floor(batch / 2));
    propose('reduce-batch-size', { batchSize: half }, 'may change convergence or throughput');
    // Only an exact divisor keeps the effective batch.
    // The largest proper divisor is the batch over its smallest factor.
    let factor = 2;
    while (factor * factor <= batch && batch % factor) factor += 1;
    const micro = batch % factor ? 1 : batch / factor;
    const accumulation = (workload.gradientAccumulation ?? 1) * (batch / micro);
    if (training && accumulation <= 2 ** 50) propose('gradient-accumulation',
      { batchSize: micro, gradientAccumulation: accumulation },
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
  const dedicated = devices.filter((d) => d.memory === 'dedicated');
  const unclassified = devices.filter((d) => d.memory === 'unknown');
  // Whether two private memories exist at all may itself be unknown.
  const undecided = dedicated.length < 2 && dedicated.length + unclassified.length >= 2;
  const candidates = undecided ? [...dedicated, ...unclassified] : dedicated;
  const common = commonLimits(need, inventory, margined(need.host.upper, margin));
  const contradicted = candidates.some((d) => inventory.conflicts.some((c) =>
    c.deviceId === d.id));
  const identical = new Set(candidates.map((d) => `${d.model}/${d.total}`)).size === 1;
  const smallest = Math.min(...dedicated.map((d) => d.available ?? 0));
  const known = dedicated.every((d) => d.available !== undefined);
  const strategies = ['data-parallel', 'model-parallel', 'tensor-parallel', 'pipeline-parallel', 'sharding'];
  return strategies.map((strategy) => {
    const reasons = [];
    const conditions = ['multi-device-software-not-verified', ...common.conditions];
    if (unclassified.length) conditions.push('memory-type-unknown');
    if (dedicated.some((d) => !d.distinct) || new Set(dedicated.map((d) => d.poolId)).size !== dedicated.length)
      conditions.push('memory-pool-separation-unverified');
    if (contradicted) conditions.push('contradictory-inventory');
    if (candidates.length < 2) reasons.push('fewer-than-two-dedicated-devices');
    if (vendorsDiffer(candidates)) reasons.push('different-vendors');
    if (candidates.some((d) => !Object.keys(d.runtimes).length)) conditions.push('runtime-unknown');
    else if (!Object.keys(candidates[0]?.runtimes ?? {}).some((r) => candidates.every((d) => d.runtimes[r])))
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
      : common.short.length ? INSUFFICIENT
        : undecided || !known || !need.complete ? UNKNOWN
          : required > smallest ? INSUFFICIENT : CONDITIONAL;
    return { strategy, devices: candidates.map((d) => d.id), perDeviceBytes: required,
      smallestAvailableBytes: known && !undecided ? smallest : null, verdict, reasons,
      insufficient: common.short, conditions: [...new Set(conditions)].sort(compare) };
  });
}

function offload(need, devices, inventory, margin) {
  const hostFree = possible(value(inventory.memory?.availableBytes), value(inventory.memory?.totalBytes));
  if (need.mode !== 'inference' || !need.complete || hostFree === undefined ||
    commonLimits(need, inventory, margined(need.host.upper, margin)).short.length) return [];
  return devices.filter((d) => d.memory === 'dedicated' && d.available !== undefined &&
    need.device.upper * (1 + margin) > d.available &&
    // The activations must stay on the device; only weights can move out.
    ((need.components.activations?.upper ?? 0) + need.components.runtime.upper) * (1 + margin) <= d.available &&
    need.device.upper * (1 + margin) <= d.available + hostFree - need.host.upper)
    .map((d) => ({ action: 'offload-weights-to-host-memory', targets: [d.id], verdictAfter: CONDITIONAL,
      note: 'much slower; needs framework support that is not verified', applied: false }));
}

/**
 * What one device must reserve, for an admission controller (B009-X1, X2). It never borrows another
 * device's verdict, and reserves nothing itself. A figure that cannot be established is null.
 */
export function deviceEstimate(plan, device) {
  ensure(plan?.kind === 'ufd.resource-plan' && typeof device === 'string', 'invalid-workload', 'plan');
  const { estimate, safetyMargin } = plan;
  const found = plan.assessments.find((a) => a.target === device);
  // An incomplete estimate counts unknown terms as zero: none of its figures is a need.
  const storageBytes = !found || !estimate.complete ||
    (estimate.mode !== 'inference' && estimate.storage.datasetBytes === null) ? null : estimate.storage.totalBytes;
  const base = { verdict: found?.verdict ?? UNKNOWN, device, memory: found?.memory ?? null,
    ramBytes: null, vramBytes: null, storageBytes, seconds: null, cost: null };
  if (!found || !estimate.complete) return base;
  const { ram, vram } = reservation(found.memory, estimate, safetyMargin);
  return { ...base, ramBytes: ram, vramBytes: vram };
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
    // The best device's. Never apply it to a particular device: use `assessments` or `deviceEstimate`.
    verdictScope: 'best-device',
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
