// Translations to the contracts of other modules, and mocks. No other module is imported or called.
import { ensure } from './core.mjs';

/** UFD-009 `planResources` output to the estimate port. It gives no duration or cost. */
export function estimateFromResourcePlan(plan, { device }) {
  const { estimate } = plan;
  return { verdict: plan.verdict, device,
    ramBytes: estimate.host.upper, vramBytes: device === 'cpu' ? 0 : estimate.device.upper,
    storageBytes: estimate.storage.totalBytes, seconds: null, cost: null };
}

const ufdNames = {
  'ufd-cpu-png': ['epochs', 'batchSize', 'learningRate'],
  'pytorch-resnet18': ['epochs', 'batchSize', 'learningRate', 'augmentation', 'classBalance', 'inputSize',
    'abstentionTarget'],
  language: ['epochs', 'batchSize', 'learningRate', 'accumulation', 'context', 'rank', 'alpha', 'dropout'],
};
const renamed = { gradientAccumulation: 'accumulation', contextLength: 'context', loraRank: 'rank',
  loraAlpha: 'alpha', imageSize: 'inputSize' };

/** A request body for the existing Training Manager. It is returned, never sent. */
export function toUfdTrainingRequest(experiment, { engine, family = engine, folder, splitId, classes, device = 'cpu' }) {
  ensure(Object.hasOwn(ufdNames, family), 'invalid-input', 'unknown engine family');
  const config = { seed: experiment.seed };
  for (const [key, value] of Object.entries(experiment.config)) {
    const name = renamed[key] ?? key;
    // A setting the engine would silently ignore must not be dropped silently.
    ensure(ufdNames[family].includes(name), 'unsupported-parameter', key);
    config[name] = value;
  }
  return { folder, splitId, engine, classes, device, config };
}

/** UFD-008 protocol and run skeletons for the validation results of a plan. */
export function toComparisonProtocol(manifest, plan) {
  const split = plan.splits.find((s) => s.role === 'validation');
  const dataset = manifest.datasets.find((d) => d.id === split.datasetId);
  return { schemaVersion: 1, id: manifest.id, version: manifest.protocolVersion, taskType: manifest.taskType,
    stage: 'validation', dataset, evaluationSha256: split.digest,
    metrics: manifest.metrics.map(({ id, unit }) => ({ id, unit })) };
}

/** UFD-007 run node for one experiment. */
export function toProvenanceRun(experiment, plan) {
  return { id: experiment.id, type: 'run', hyperparameters: experiment.config, seeds: [experiment.seed],
    datasets: plan.splits.map((s) => ({ id: s.datasetId, splitId: s.id, partition: s.role })) };
}

/** Mocks for tests and examples. */
export const mocks = Object.freeze({
  splitAuthority: (table) => (id, role) => table[`${id}/${role}`] ?? null,
  rights: (decisions = {}) => ({ id }) => ({ decision: decisions[id] ?? 'allowed' }),
  quality: (statuses = {}) => ({ id }) => ({ status: statuses[id] ?? 'passed' }),
});
