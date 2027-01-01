// Planning ranges in bytes, not measurements. Every figure states what it assumes.
import { ensure, PRECISIONS } from './validate.mjs';

export const MODES = Object.freeze(['inference', 'full-training', 'lora', 'qlora', 'head-training']);
export const MODALITIES = Object.freeze(['text', 'vision', 'multimodal', 'other']);
const MiB = 1024 ** 2;
export const BYTES = Object.freeze({ fp32: 4, fp16: 2, bf16: 2, int8: 1, int4: 0.5 });
const optimizerBytes = { sgd: 0, 'sgd-momentum': 4, adam: 8, adamw: 8 };

const integers = ['parameters', 'trainableParameters', 'hiddenSize', 'layers', 'heads', 'batchSize',
  'gradientAccumulation', 'contextLength', 'imageSize', 'patchSize', 'loraRank', 'loraTargetsPerLayer',
  'activationBytesPerSample', 'checkpointsKept', 'datasetBytes', 'scratchBytes'];
const choices = { mode: MODES, modality: MODALITIES, weightPrecision: PRECISIONS,
  computePrecision: ['fp32', 'fp16', 'bf16'], optimizer: Object.keys(optimizerBytes),
  gradientCheckpointing: [true, false], saveOptimizer: [true, false] };

export function checkWorkload(workload) {
  ensure(workload && typeof workload === 'object', 'invalid-workload', 'workload');
  for (const [key, value] of Object.entries(workload)) {
    if (Object.hasOwn(choices, key)) ensure(choices[key].includes(value), 'invalid-workload', key);
    else ensure(integers.includes(key) && Number.isSafeInteger(value) &&
      value >= (key === 'datasetBytes' || key === 'scratchBytes' ? 0 : 1) && value <= 2 ** 50,
    'invalid-workload', key);
  }
  ensure(workload.mode && workload.parameters && workload.weightPrecision, 'invalid-workload',
    'mode, parameters and weightPrecision are required');
  ensure(!workload.trainableParameters || workload.trainableParameters <= workload.parameters * 2,
    'invalid-workload', 'trainableParameters');
  ensure(workload.mode !== 'full-training' || !workload.weightPrecision.startsWith('int'),
    'invalid-workload', 'full training on integer weights is not supported');
  ensure(workload.mode !== 'qlora' || workload.weightPrecision === 'int4' ||
    workload.weightPrecision === 'int8', 'invalid-workload', 'qlora needs int4 or int8 weights');
  return workload;
}

const range = (lower, upper) => ({ lower: Math.ceil(lower), upper: Math.ceil(upper) });
const add = (parts) => parts.reduce((a, p) => range(a.lower + p.lower, a.upper + p.upper), range(0, 0));

function tokens(w, missing) {
  const text = () => w.contextLength ?? (missing.add('contextLength'), null);
  const vision = () => {
    for (const key of ['imageSize', 'patchSize']) if (!w[key]) missing.add(key);
    return w.imageSize && w.patchSize ? Math.ceil(w.imageSize / w.patchSize) ** 2 + 1 : null;
  };
  if (w.modality === 'vision') return vision();
  if (w.modality === 'multimodal') {
    const [a, b] = [text(), vision()];
    return a && b ? a + b : null;
  }
  return text();
}

// Transformer-shaped activations unless the caller measured the per-sample figure.
function activations(w, training, assumptions, missing) {
  const batch = w.batchSize ?? 1;
  if (!w.batchSize) assumptions.push('batchSize 1 assumed');
  const checkpointing = training && w.gradientCheckpointing;
  if (w.activationBytesPerSample) {
    assumptions.push('activation size per sample supplied by the caller, ±30%');
    const value = batch * w.activationBytesPerSample;
    return range(value * 0.7 * (checkpointing ? 0.3 : 1), value * 1.3 * (checkpointing ? 0.6 : 1));
  }
  const length = tokens(w, missing);
  for (const key of ['hiddenSize', 'layers']) if (!w[key]) missing.add(key);
  if (!length || !w.hiddenSize || !w.layers) return null;
  const element = BYTES[w.computePrecision ?? 'fp32'];
  const base = batch * length * w.hiddenSize * w.layers * element;
  if (!training) {
    assumptions.push('inference keeps a key/value cache and a few forward buffers per layer');
    return range(base * 1, base * 4);
  }
  assumptions.push('transformer activations: 6 to 16 tensors of tokens x hidden per layer');
  const attention = w.heads ? batch * w.heads * length ** 2 * w.layers * element : base * 8;
  assumptions.push(w.heads ? 'upper bound keeps full attention matrices'
    : 'heads unknown: attention matrices approximated');
  const value = range(base * 6, base * 16 + attention);
  if (!checkpointing) return value;
  assumptions.push('gradient checkpointing keeps 25% to 60% of activations');
  return range(value.lower * 0.25, value.upper * 0.6);
}

function trainable(w, assumptions, missing) {
  if (w.mode === 'inference') return 0;
  if (w.trainableParameters) return w.trainableParameters;
  if (w.mode === 'full-training') {
    assumptions.push('all parameters are trained');
    return w.parameters;
  }
  if (w.mode !== 'head-training' && w.loraRank && w.hiddenSize && w.layers) {
    const targets = w.loraTargetsPerLayer ?? 4;
    assumptions.push(`LoRA: ${targets} square target matrices of hiddenSize per layer`);
    return 2 * w.loraRank * w.hiddenSize * w.layers * targets;
  }
  missing.add('trainableParameters');
  return null;
}

/**
 * Returns device and host memory ranges and storage needs. `complete` is false when a term could
 * not be estimated: the known terms are then only a floor.
 */
export function estimateResources(workload) {
  const w = checkWorkload(workload);
  const training = w.mode !== 'inference';
  const assumptions = [];
  const missing = new Set();
  const components = {};
  const stored = w.parameters * BYTES[w.weightPrecision];
  const quantized = w.weightPrecision.startsWith('int');
  components.weights = range(stored * 0.98, stored * (quantized ? 1.3 : 1.05));
  if (quantized) assumptions.push('quantized weights: up to 30% kept in higher precision plus metadata');

  const count = trainable(w, assumptions, missing);
  const gradientBytes = w.mode === 'full-training' ? BYTES[w.computePrecision ?? 'fp32'] : 4;
  if (training && count !== null) {
    if (w.mode === 'lora' || w.mode === 'qlora') components.addedWeights = range(count * 4, count * 4);
    components.gradients = range(count * gradientBytes, count * gradientBytes);
    const optimizer = w.optimizer ?? 'adamw';
    if (!w.optimizer) assumptions.push('adamw optimizer assumed');
    components.optimizer = range(count * optimizerBytes[optimizer], count * optimizerBytes[optimizer]);
  }
  const active = activations(w, training, assumptions, missing);
  if (active) components.activations = active;
  components.runtime = range(256 * MiB, 1536 * MiB);
  assumptions.push('framework and driver overhead between 256 MiB and 1.5 GiB');

  const checkpoints = w.checkpointsKept ?? (training ? 3 : 0);
  if (training && !w.checkpointsKept) assumptions.push('3 checkpoints kept');
  const saved = w.mode === 'full-training' ? stored : (count ?? 0) * 4;
  const optimizerState = w.saveOptimizer === false || count === null ? 0
    : count * optimizerBytes[w.optimizer ?? 'adamw'];
  const checkpoint = training ? saved + optimizerState : 0;
  if (training && w.datasetBytes === undefined) missing.add('datasetBytes');
  const storage = {
    datasetBytes: w.datasetBytes ?? null,
    checkpointBytes: Math.ceil(checkpoint * checkpoints),
    artifactBytes: Math.ceil(training ? saved : 0),
    // One extra checkpoint exists while it is atomically replaced.
    temporaryBytes: Math.ceil(checkpoint + (w.scratchBytes ?? 0)),
  };
  storage.totalBytes = Object.values(storage).reduce((a, b) => a + (b ?? 0), 0);

  return {
    kind: 'estimate', mode: w.mode, modality: w.modality ?? 'text',
    components,
    device: add(Object.values(components)),
    host: add([components.weights, components.runtime, range(256 * MiB, 1024 * MiB)]),
    storage,
    trainableParameters: count,
    // A dataset of unknown size only leaves the storage figure open.
    complete: ![...missing].some((key) => key !== 'datasetBytes'),
    missing: [...missing].sort(),
    assumptions,
  };
}
