import {
  digest, ensure, finite, LIMITS, listOf, natural, object, oneOf, positive, sentence, token,
} from './core.mjs';

export const STRATEGIES = Object.freeze({
  operational: Object.freeze(['grid', 'random', 'list', 'one-at-a-time']),
  // No algorithm behind these: the caller supplies suggestions, which are validated like any other.
  prepared: Object.freeze(['bayesian', 'hyperband', 'successive-halving', 'evolutionary',
    'multi-objective', 'agent']),
});
export const DEVELOPMENT_STAGES = Object.freeze(['development', 'validation']);

const sha = (v, w) => {
  ensure(typeof v === 'string' && /^[a-f0-9]{64}$/.test(v), 'invalid-input', w);
  return v;
};
const flat = (v, w) => {
  ensure(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= LIMITS.parameters,
    'invalid-input', w);
  return v; // checked against the search space
};
const ruleShape = {
  'no-improvement': ['metric', 'patience'], 'max-epochs': ['value'], 'validation-degradation': ['metric', 'tolerance'],
  'target-reached': ['metric', 'value'], 'max-duration': ['seconds'], 'budget-exceeded': [],
  'insufficient-resources': [], 'repeated-failure': ['count'],
};
const stopping = (v, w) => {
  const rule = object({ type: oneOf(Object.keys(ruleShape)), metric: token, patience: natural,
    minDelta: finite, tolerance: finite, value: finite, seconds: positive, count: natural }, ['type'])(v, w);
  for (const key of ruleShape[rule.type]) ensure(rule[key] !== undefined, 'invalid-input', `${w}.${key}`);
  return rule;
};
const bound = object({ metric: token, min: finite, max: finite }, ['metric']);

const schema = object({
  schemaVersion: oneOf([1]), id: token, objective: sentence, protocolVersion: token,
  taskType: token,
  architectures: listOf(object({ id: token, version: token }, ['id']), 20, 1),
  referenceModels: listOf(object({ id: token, sha256: sha }, ['id']), 20),
  datasets: listOf(object({ id: token, version: token }, ['id', 'version']), 20, 1),
  splits: listOf(object({ id: token, datasetId: token, role: oneOf(['train', 'validation']) },
    ['id', 'datasetId', 'role']), 40, 2),
  validationSplitId: token,
  space: flat,
  forbidden: (v) => v,
  strategy: object({ type: oneOf([...STRATEGIES.operational, ...STRATEGIES.prepared]), seed: natural,
    samples: natural, baseline: flat, configurations: listOf(flat, LIMITS.experiments, 1),
    vary: listOf(token, LIMITS.parameters, 1) }, ['type']),
  seeds: listOf(natural, LIMITS.seeds, 1),
  metrics: listOf(object({ id: token, unit: token, direction: oneOf(['higher', 'lower']),
    stage: oneOf(DEVELOPMENT_STAGES) }, ['id', 'unit', 'direction', 'stage']), 20, 1),
  hardware: object({ devices: listOf(token, 16, 1), maxRamBytes: positive, maxVramBytes: positive,
    storageBytes: positive }, ['devices', 'maxRamBytes', 'storageBytes']),
  budgets: object({ maxExperiments: positive, maxExperimentSeconds: positive, maxCampaignSeconds: positive,
    maxConcurrent: positive, maxCost: object({ amount: finite, currency: token }, ['amount', 'currency']),
    safetyMargin: finite },
  ['maxExperiments', 'maxExperimentSeconds', 'maxCampaignSeconds', 'maxConcurrent', 'maxCost']),
  acceptance: listOf(bound, 20),
  stopping: listOf(stopping, LIMITS.rules),
  decisions: listOf(object({ at: sentence, actor: token, note: sentence }, ['at', 'actor', 'note']), 200),
}, ['schemaVersion', 'id', 'objective', 'protocolVersion', 'taskType', 'architectures', 'datasets',
  'splits', 'space', 'strategy', 'seeds', 'metrics', 'hardware', 'budgets']);

export function loadManifest(input) {
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    ensure(Buffer.byteLength(input) <= LIMITS.manifestBytes, 'too-large', 'manifest');
    try { input = JSON.parse(input.toString()); } catch { ensure(false, 'invalid-input', 'not JSON'); }
  }
  const manifest = schema(input, 'manifest');
  const unique = (list, label) => ensure(new Set(list).size === list.length, 'invalid-input', `repeated ${label}`);
  unique(manifest.architectures.map((a) => a.id), 'architecture');
  unique(manifest.datasets.map((d) => d.id), 'dataset');
  unique(manifest.splits.map((s) => `${s.id}/${s.role}`), 'split');
  unique(manifest.seeds, 'seed');
  unique(manifest.metrics.map((m) => m.id), 'metric');
  for (const split of manifest.splits)
    ensure(manifest.datasets.some((d) => d.id === split.datasetId), 'invalid-input', 'split dataset');
  for (const role of ['train', 'validation'])
    ensure(manifest.splits.some((s) => s.role === role), 'invalid-input', `a ${role} split is required`);
  if (manifest.validationSplitId !== undefined)
    ensure(manifest.splits.some((s) => s.role === 'validation' && s.id === manifest.validationSplitId),
      'invalid-input', 'unknown approved validation split');
  const names = new Set(manifest.metrics.map((m) => m.id));
  for (const rule of [...(manifest.acceptance ?? []), ...(manifest.stopping ?? [])])
    ensure(rule.metric === undefined || names.has(rule.metric), 'invalid-input', 'rule on an undeclared metric');
  ensure(manifest.budgets.maxExperiments <= LIMITS.experiments &&
    Number.isInteger(manifest.budgets.maxConcurrent) && manifest.budgets.maxCost.amount >= 0 &&
    (manifest.budgets.safetyMargin ?? 0) >= 0 && (manifest.budgets.safetyMargin ?? 0) <= 2,
  'invalid-input', 'budgets');
  return { manifest, fingerprint: digest(manifest) };
}
