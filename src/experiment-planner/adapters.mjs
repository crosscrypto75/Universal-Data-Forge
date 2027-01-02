// Translations to the contracts of other modules, and mocks. No other module is imported or called.
import { ensure } from './core.mjs';

/**
 * UFD-009 resource plan to the estimate port, for one device. `deviceEstimate` is UFD-009's function,
 * supplied by the host: the plan's own verdict and ranges are not those of any particular device.
 * It gives no duration or cost. The figures already include UFD-009's safety margin.
 */
export function estimateFromResourcePlan(plan, { device, deviceEstimate, inventoryId } = {}) {
  ensure(typeof deviceEstimate === 'function' && typeof device === 'string', 'invalid-input',
    'deviceEstimate and a device are required');
  const found = deviceEstimate(plan, device);
  ensure(found?.device === device, 'invalid-input', 'estimate for another device');
  const { verdict, ramBytes, vramBytes, storageBytes } = found;
  const assessment = plan.assessments?.find(({ target }) => target === device);
  return { verdict, device, ramBytes, vramBytes, storageBytes, seconds: null, cost: null,
    ...(inventoryId ? { inventoryId, memory: found.memory, conditions: assessment?.conditions ?? [],
      missingInformation: plan.missingInformation ?? [], limits: { poolSeparation: assessment?.poolSeparation ?? 'unverified',
        runtimes: assessment?.runtimes ?? {}, requiredBytes: assessment?.requiredBytes ?? null,
        availableBytes: assessment?.availableBytes ?? null, totalBytes: assessment?.totalBytes ?? null,
        constraints: assessment?.constraints ?? [], insufficient: assessment?.insufficient ?? [],
        risk: assessment?.risk ?? 'unknown', safetyMargin: plan.safetyMargin ?? null } } : {}) };
}

const ufdNames = {
  'ufd-cpu-png': ['epochs', 'batchSize', 'learningRate'],
  'pytorch-resnet18': ['epochs', 'batchSize', 'learningRate', 'augmentation', 'classBalance', 'inputSize',
    'abstentionTarget'],
  language: ['epochs', 'batchSize', 'learningRate', 'accumulation', 'context', 'rank', 'alpha', 'dropout'],
};
const renamed = { gradientAccumulation: 'accumulation', contextLength: 'context', loraRank: 'rank',
  loraAlpha: 'alpha', imageSize: 'inputSize' };

/** Two names of one engine setting: one of the two values would be silently lost. */
export function ensureUnambiguous(names) {
  const seen = new Map();
  for (const name of names) {
    const setting = Object.hasOwn(renamed, name) ? renamed[name] : name;
    ensure(!seen.has(setting), 'ambiguous-parameter', `${seen.get(setting)} and ${name}`);
    seen.set(setting, name);
  }
}

/** A request body for the existing Training Manager. It is returned, never sent. */
export function toUfdTrainingRequest(experiment, { engine, family = engine, folder, splitId, classes, device = 'cpu' }) {
  ensure(Object.hasOwn(ufdNames, family), 'invalid-input', 'unknown engine family');
  ensureUnambiguous(Object.keys(experiment.config));
  const config = { seed: experiment.seed };
  for (const [key, value] of Object.entries(experiment.config)) {
    const name = Object.hasOwn(renamed, key) ? renamed[key] : key;
    // A setting the engine would silently ignore must not be dropped silently.
    ensure(ufdNames[family].includes(name), 'unsupported-parameter', key);
    config[name] = value;
  }
  return { folder, splitId, engine, classes, device, config };
}

/** UFD-008 protocol and run skeletons for the validation results of a plan. */
export function toComparisonProtocol(manifest, plan, { validationSplitId } = {}) {
  ensure(!plan.validationSplitId || !validationSplitId || validationSplitId === plan.validationSplitId,
    'invalid-input', 'validation differs from the approved split');
  validationSplitId ??= plan.validationSplitId;
  const validations = plan.splits.filter((s) => s.role === 'validation');
  // With several validation sets, the order of the manifest must not choose one.
  ensure(validationSplitId !== undefined || validations.length === 1, 'ambiguous-validation',
    'name the validationSplitId');
  const split = validations.find((s) => validationSplitId === undefined || s.id === validationSplitId);
  ensure(split, 'invalid-input', 'unknown validation split');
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
