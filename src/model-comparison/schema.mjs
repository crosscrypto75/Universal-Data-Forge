// Allow-list validation: a field that is not listed is refused, so per-sample data cannot be carried.
import { compare, digest, ensure } from './errors.mjs';
import { inRange } from './metrics.mjs';

export const STAGES = Object.freeze(['development', 'validation', 'final-test']);
export const LIMITS = Object.freeze({
  bytes: 5 * 1024 ** 2, results: 500, candidates: 100, comparisons: 5000, epochs: 1000, metrics: 64, classes: 64,
  fields: 64, text: 200,
});
const forbidden = new Set(['references', 'expected', 'expectedanswers', 'answers', 'labels',
  'targets', 'predictions', 'groundtruth', 'samples', 'examples', 'prompts']);

const text = (v, w) => {
  ensure(typeof v === 'string' && v.length > 0 && v.length <= LIMITS.text, 'invalid-input', w);
  return v;
};
const number = (v, w) => {
  ensure(Number.isFinite(v), 'invalid-number', w);
  return v;
};
const count = (v, w) => {
  ensure(Number.isSafeInteger(v) && v >= 0, 'invalid-input', w);
  return v;
};
const oneOf = (values) => (v, w) => {
  ensure(values.includes(v), 'invalid-input', w);
  return v;
};
const hex = (v, w) => {
  ensure(typeof v === 'string' && /^[a-f0-9]{64}$/.test(v), 'invalid-input', w);
  return v;
};
function entries(v, w, max = LIMITS.fields) {
  ensure(v && typeof v === 'object' && !Array.isArray(v), 'invalid-input', w);
  const list = Object.entries(v);
  ensure(list.length <= max, 'input-too-large', w);
  return list;
}
const object = (fields, required = []) => (v, w) => {
  const result = {};
  for (const [key, item] of entries(v, w)) {
    ensure(Object.hasOwn(fields, key), 'unknown-field', `${w}.${key}`);
    // null and absent both mean unknown; nothing is replaced by zero.
    if (item !== undefined && item !== null) result[key] = fields[key](item, `${w}.${key}`);
  }
  for (const key of required) ensure(key in result, 'invalid-input', `${w}.${key}`);
  return result;
};
const listOf = (each, max = LIMITS.fields) => (v, w) => {
  ensure(Array.isArray(v), 'invalid-input', w);
  ensure(v.length <= max, 'input-too-large', w);
  return v.map((item) => each(item, w));
};
/** Flat settings only: nested values or lists could hide per-sample content. */
const scalars = (v, w) => Object.fromEntries(entries(v, w).flatMap(([key, item]) => {
  text(key, w);
  ensure(!forbidden.has(key.toLowerCase().replace(/[^a-z]/g, '')), 'protected-content', `${w}.${key}`);
  if (item === null) return [];
  if (typeof item === 'string') return [[key, text(item, `${w}.${key}`)]];
  if (typeof item === 'boolean') return [[key, item]];
  return [[key, number(item, `${w}.${key}`)]];
}));

export const RECIPE_NORMALIZATION = 'ufd-recipe-parameters/v1';
const legacyModule = /^[A-Za-z_][A-Za-z0-9_]*$/;
function targetModules(value, where) {
  if (typeof value === 'string') {
    text(value, where);
    if (/^sha256:[a-f0-9]{64}$/.test(value)) return value;
    if (legacyModule.test(value)) value = [value];
    else {
      ensure(value.startsWith('['), 'ambiguous-target-modules', where);
      try { value = JSON.parse(value); } catch { ensure(false, 'ambiguous-target-modules', where); }
    }
  }
  ensure(Array.isArray(value) && value.length > 0 && value.length <= 256, 'invalid-input', where);
  const encoded = JSON.stringify([...new Set(value.map((name) => text(name, where)))].sort(compare));
  return encoded.length <= LIMITS.text ? encoded : 'sha256:' + digest(encoded);
}
function recipeScalars(value, where) {
  const fields = entries(value, where).map(([key, item]) =>
    [key, key === 'targetModules' && item !== null ? targetModules(item, where + '.targetModules') : item]);
  return scalars(Object.fromEntries(fields), where);
}

const bound = object({ metric: text, min: number, max: number }, ['metric']);
const protocolSchema = object({
  schemaVersion: oneOf([1]), id: text, version: text, taskType: text, stage: oneOf(STAGES),
  dataset: object({ id: text, version: text }, ['id', 'version']),
  evaluationSha256: hex,
  metrics: listOf(object({ id: text, unit: text, required: oneOf([true, false]) }, ['id', 'unit']),
    LIMITS.metrics),
  conditions: scalars,
  hardware: object({ maxRamBytes: number, maxVramBytes: number, maxModelBytes: number }),
  reproducibility: object({ minSeeds: count, parameters: recipeScalars }),
  acceptance: listOf(bound),
}, ['schemaVersion', 'id', 'version', 'taskType', 'stage', 'dataset', 'evaluationSha256', 'metrics']);

const values = (v, w) => Object.fromEntries(entries(v, w, LIMITS.metrics)
  .map(([key, item]) => [key, number(item, `${w}.${key}`)]));
const resultSchema = object({
  id: text,
  model: object({ id: text, version: text, architecture: text, framework: text,
    quantization: text, fineTuning: text, baseRevision: text, baseSha256: hex }, ['id', 'version']),
  artifactSha256: hex,
  config: recipeScalars, seed: count, stage: oneOf(STAGES),
  protocol: object({ id: text, version: text, sha256: hex }, ['id', 'version']),
  dataset: object({ id: text, version: text }, ['id', 'version']),
  evaluationSha256: hex, conditions: scalars, hardware: scalars, sampleCount: count,
  metrics: (v, w) => Object.fromEntries(entries(v, w, LIMITS.metrics).map(([key, item]) =>
    [key, object({ value: number, unit: text, source: oneOf(['measured', 'reported', 'estimated']) },
      ['value', 'unit'])(item, `${w}.${key}`)])),
  confusionMatrix: object({
    classes: listOf(text, LIMITS.classes),
    cells: listOf(listOf(count, LIMITS.classes), LIMITS.classes),
    abstained: listOf(count, LIMITS.classes),
  }, ['classes', 'cells']),
  classes: listOf(object({ name: text, support: count, correct: count },
    ['name', 'support', 'correct']), LIMITS.classes),
  history: listOf(object({ epoch: count, training: values, validation: values }, ['epoch']),
    LIMITS.epochs),
}, ['id', 'model', 'stage', 'protocol', 'dataset', 'metrics']);

function parse(input) {
  if (typeof input !== 'string' && !Buffer.isBuffer(input)) return input;
  ensure(Buffer.byteLength(input) <= LIMITS.bytes, 'input-too-large');
  try {
    return JSON.parse(input.toString());
  } catch {
    ensure(false, 'invalid-input', 'not JSON');
  }
}

/** A criterion without an applicable bound could only ever succeed: it is refused. */
export function checkBounds({ metric, min, max }, spec, code) {
  const given = [min, max].filter((v) => v !== undefined);
  ensure(given.length && given.every((v) => inRange(spec, v)) &&
    (min === undefined || max === undefined || min <= max), code, metric);
}

export function loadProtocol(input, registry) {
  const protocol = protocolSchema(parse(input), 'protocol');
  const ids = new Set();
  for (const metric of protocol.metrics) {
    const spec = registry.get(metric.id);
    ensure(spec && !ids.has(metric.id), 'invalid-metric', metric.id);
    ensure(spec.unit === null || spec.unit === metric.unit, 'incompatible-unit', metric.id);
    ids.add(metric.id);
  }
  ensure(ids.size, 'invalid-input', 'protocol.metrics');
  for (const [key, max] of Object.entries(protocol.hardware ?? {}))
    ensure(max >= 0, 'invalid-criterion', key);
  for (const rule of protocol.acceptance ?? []) {
    ensure(ids.has(rule.metric), 'invalid-metric', rule.metric);
    checkBounds(rule, registry.get(rule.metric), 'invalid-criterion');
  }
  const normalized = protocol.reproducibility?.parameters?.targetModules;
  let legacySha256;
  if (normalized?.startsWith('[')) {
    const names = JSON.parse(normalized);
    if (names.length === 1 && legacyModule.test(names[0]))
      legacySha256 = digest({ ...protocol, reproducibility: { ...protocol.reproducibility,
        parameters: { ...protocol.reproducibility.parameters, targetModules: names[0] } } });
  }
  return { protocol, sha256: digest(protocol), legacySha256 };
}

function checkEvidence(result, w) {
  const matrix = result.confusionMatrix;
  if (matrix) {
    const n = matrix.classes.length;
    ensure(n >= 2 && new Set(matrix.classes).size === n && matrix.cells.length === n &&
      matrix.cells.every((row) => row.length === n) &&
      (!matrix.abstained || matrix.abstained.length === n), 'invalid-input', `${w}.confusionMatrix`);
  }
  if (result.classes) {
    ensure(!matrix && new Set(result.classes.map((c) => c.name)).size === result.classes.length &&
      result.classes.every((c) => c.correct <= c.support), 'invalid-input', `${w}.classes`);
  }
  const total = matrix
    ? matrix.cells.flat().concat(matrix.abstained ?? []).reduce((a, b) => a + b, 0)
    : result.classes?.reduce((a, c) => a + c.support, 0);
  ensure(total === undefined || result.sampleCount === undefined || total === result.sampleCount,
    'invalid-input', `${w}.sampleCount`);
  if (total !== undefined) result.sampleCount = total;
}

export function loadResults(input, registry) {
  const raw = parse(input);
  ensure(Array.isArray(raw), 'invalid-input', 'results');
  ensure(raw.length <= LIMITS.results, 'input-too-large', 'results');
  const results = raw.map((item, i) => {
    const result = resultSchema(item, `results[${i}]`);
    for (const [id, metric] of Object.entries(result.metrics)) {
      const spec = registry.get(id);
      ensure(spec, 'invalid-metric', id);
      // A value in another unit is kept aside later; its range only means something in ours.
      ensure((spec.unit !== null && spec.unit !== metric.unit) || inRange(spec, metric.value),
        'invalid-number', `results[${i}].metrics.${id}`);
    }
    for (const point of result.history ?? [])
      for (const side of [point.training, point.validation])
        for (const [id, value] of Object.entries(side ?? {}))
          ensure(registry.has(id) && inRange(registry.get(id), value), 'invalid-metric', id);
    ensure(result.stage !== 'final-test' || !result.history, 'protected-content',
      'final-test results carry no training history');
    checkEvidence(result, `results[${i}]`);
    return result;
  }).sort((a, b) => compare(a.id, b.id));
  ensure(new Set(results.map((r) => r.id)).size === results.length, 'duplicate-id');
  return results;
}
