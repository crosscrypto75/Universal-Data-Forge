// Non-regression for the DOT-UFD-001 findings on UFD-008, with the audit's own scenarios and their expected outcome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/model-comparison/errors.mjs';
import { compareModels, fromUfdTrainingRuns } from '../src/model-comparison/index.mjs';

const set = 'a'.repeat(64);
const protocol = (extra = {}) => ({ schemaVersion: 1, id: 'p', version: '1', taskType: 'classification',
  stage: 'validation', dataset: { id: 'dataset', version: '1' }, evaluationSha256: set,
  metrics: [{ id: 'accuracy', unit: 'ratio', required: true }], ...extra });
const withSize = (extra = {}) => protocol({ metrics: [{ id: 'accuracy', unit: 'ratio', required: true },
  { id: 'model_size_bytes', unit: 'bytes' }], ...extra });
const row = (id, model, seed, accuracy, size, extra = {}) => ({ id, model: { id: model, version: '1' },
  stage: 'validation', protocol: { id: 'p', version: '1' }, dataset: { id: 'dataset', version: '1' },
  evaluationSha256: set, sampleCount: 100, ...(seed === undefined ? {} : { seed }),
  metrics: { ...(accuracy === undefined ? {} : { accuracy: { value: accuracy, unit: 'ratio' } }),
    ...(size === undefined ? {} : { model_size_bytes: { value: size, unit: 'bytes' } }) }, ...extra });
const select = { criteria: [{ metric: 'accuracy', weight: 1 }] };
const base = [row('a1', 'A', 1, 1), row('a2', 'A', 2, 0), row('b1', 'B', 1, 0.6), row('b2', 'B', 2, 0.6)];
const name = (entry) => entry.id.split('@')[0];
const of = (report, model) => report.candidates.find((c) => c.model.id === model);

test('B008-01: repeating a seed changes neither rank, dominance nor interval', () => {
  const before = compareModels({ protocol: protocol(), results: base, selection: select });
  const after = compareModels({ protocol: protocol(), selection: select,
    results: [...base, row('a1-again', 'A', 1, 1), row('a1-once-more', 'A', 1, 1)] });
  assert.deepEqual(after.selection.ranking.map((r) => [name(r), r.values.accuracy]), [['B', 0.6], ['A', 0.5]]);
  assert.deepEqual(after.selection.paretoFront.map((id) => id.split('@')[0]), ['B']);
  const [x, y] = [before, after].map((r) => of(r, 'A').metrics.accuracy);
  assert.deepEqual(y.statistics, x.statistics);
  assert.deepEqual(y.perSeed, [1, 0]);
  assert.equal(y.runStatistics.n, 4, 'every run stays traced');
  assert.equal(after.selection.ranking.length, 2);
});

test('B008-01: runs whose seed is unknown cannot be weighed, so they are not ranked', () => {
  const report = compareModels({ protocol: protocol(), selection: select,
    results: [row('a', 'A', undefined, 1), row('a2', 'A', undefined, 1), row('a3', 'A', 2, 0), row('b', 'B', 1, 0.6)] });
  assert.deepEqual(report.selection.ranking.map(name), ['B']);
  assert.equal(report.selection.excluded[0].undocumentedSeeds, true);
  // A limit still looks at every run.
  const strict = compareModels({ protocol: protocol(), results: base,
    selection: { ...select, thresholds: [{ metric: 'accuracy', min: 0.1 }] } });
  assert.deepEqual(strict.selection.ranking.map(name), ['B']);
});

const language = (id, fingerprint, accuracy, seed = 1, extra = {}) => ({ id, status: 'complete',
  engine: 'transformers-peft-lora', engineVersion: 1, splitId: 's', datasetVersion: 'v', device: 'cpu',
  base: { architecture: 'gpt2', ...(fingerprint ? { sha256: fingerprint.repeat(64) } : {}) }, config: { seed },
  metrics: [{ epoch: 1, training: { count: 100, loss: 1, accuracy }, validation: { count: 100, loss: 1, accuracy } }],
  ...extra });

test('B008-02: two bases are two candidates; seeds of one recipe still aggregate', () => {
  const two = compareModels(fromUfdTrainingRuns([language('run-a', 'a', 0.2), language('run-b', 'b', 0.8)]));
  assert.equal(two.candidates.length, 2);
  const seeds = compareModels(fromUfdTrainingRuns([
    language('r1', 'a', 0.2, 1, { artifact: { bytes: 10, sha256: 'c'.repeat(64) } }),
    language('r2', 'a', 0.4, 2, { artifact: { bytes: 10, sha256: 'd'.repeat(64) } })]));
  assert.equal(seeds.candidates.length, 1);
  assert.deepEqual(seeds.candidates[0].artifacts,
    [{ runId: 'r1', sha256: 'c'.repeat(64) }, { runId: 'r2', sha256: 'd'.repeat(64) }]);
});

test('B008-02: an unknown base is never pooled nor promotable', () => {
  const report = compareModels(fromUfdTrainingRuns([language('r1', null, 0.2, 1), language('r2', null, 0.8, 2)]));
  assert.equal(report.candidates.length, 2);
  assert.ok(report.candidates.every((c) => c.qualifications.includes('unknown-base-model')));
  assert.ok(report.promotion.every((p) => p.blockers.includes('qualified-results')));
});

test('B008-03: a criterion without an applicable bound is refused in both modes', () => {
  const results = [row('a', 'A', 1, 0)];
  for (const rule of [{ metric: 'accuracy' }, { metric: 'accuracy', min: 0.9, max: 0.1 },
    { metric: 'accuracy', min: 2 }, { metric: 'accuracy', max: -1 }])
    for (const selection of [undefined, select])
      assert.throws(() => compareModels({ protocol: protocol({ acceptance: [rule] }), results, selection }),
        { code: 'invalid-criterion' }, JSON.stringify(rule));
  assert.throws(() => compareModels({ protocol: protocol(), results,
    selection: { ...select, thresholds: [{ metric: 'accuracy', min: 7 }] } }), { code: 'invalid-selection' });
});

test('B008-04: scientific acceptance and hardware compatibility are two statuses', () => {
  const report = compareModels({ selection: select,
    protocol: withSize({ hardware: { maxModelBytes: 100 }, acceptance: [{ metric: 'accuracy', min: 0.7 }] }),
    results: [row('big', 'big', 1, 0.9, 200)] });
  assert.equal(report.acceptance[0].status, 'met');
  assert.equal(report.hardwareCompatibility[0].status, 'incompatible');
  assert.deepEqual(report.promotion[0].blockers, ['hardware-incompatible', 'too-few-seeds']);
  const unmeasured = compareModels({ protocol: withSize({ hardware: { maxModelBytes: 100 } }),
    results: [row('x', 'x', 1, 0.9)] });
  assert.equal(unmeasured.hardwareCompatibility[0].status, 'undetermined');
});

test('B008-05: a missing required metric is no success; an incomplete ranking is marked exploratory', () => {
  const results = [row('no-acc', 'incomplete', 1, undefined, 10)];
  const spec = withSize({ acceptance: [{ metric: 'model_size_bytes', max: 100 }] });
  const size = { criteria: [{ metric: 'model_size_bytes', weight: 1 }] };
  const closed = compareModels({ protocol: spec, results, selection: size });
  assert.equal(closed.acceptance[0].status, 'undetermined');
  assert.equal(closed.selection.ranking.length, 0);
  assert.deepEqual(closed.selection.excluded[0].missingRequired, ['accuracy']);
  const explored = compareModels({ protocol: spec, results, selection: { ...size, allowIncomplete: true } });
  assert.equal(explored.selection.ranking.length, 1);
  assert.equal(explored.selection.exploratory, true);
  assert.ok(explored.selection.warnings.includes('exploratory-incomplete-ranking'));
  assert.ok(explored.promotion[0].blockers.includes('required-metric-missing'));
});

test('review: no promotion verdict from the final test; a negative ceiling is refused with and without selection', () => {
  const uncollected = compareModels({ protocol: protocol({ hardware: { maxRamBytes: 10 } }), results: base });
  assert.ok(uncollected.hardwareCompatibility.every((h) => h.status === 'undetermined'));
  const sealed = compareModels({ protocol: protocol({ stage: 'final-test', acceptance: [{ metric: 'accuracy', min: 0.8 }] }),
    results: [row('a', 'A', 1, 0.9, undefined, { stage: 'final-test' })] });
  assert.equal(sealed.promotion, null);
  for (const selection of [undefined, select]) {
    assert.throws(() => compareModels({ protocol: withSize({ hardware: { maxModelBytes: -1 } }),
      results: base, selection }), { code: 'invalid-criterion' });
  }
});

test('review: rounding, unseeded repeats and unlisted conditions do not change or blur a decision', () => {
  const equal = [row('a', 'A', 1, 0.7), row('b', 'B', 1, 0.7)];
  const repeated = compareModels({ protocol: protocol(), selection: select,
    results: [...equal, row('a2', 'A', 1, 0.7), row('a3', 'A', 1, 0.7)] });
  assert.deepEqual(repeated.selection.paretoFront.length, 2);
  assert.deepEqual(repeated.selection.ranking.map((r) => r.score), [1, 1]);
  const unseeded = compareModels({ protocol: protocol(), selection: select,
    results: [row('a', 'A', undefined, 0.9), row('a2', 'A', undefined, 0.9), row('b', 'B', 1, 0.5)] });
  assert.deepEqual(unseeded.selection.ranking.map(name), ['A', 'B']);
  const mixed = compareModels({ protocol: protocol(),
    results: [row('a', 'A', 1, 0.9), row('a2', 'A', 2, 0.5), row('a3', 'A', undefined, 0.7)] });
  assert.equal(mixed.candidates[0].metrics.accuracy.statistics.n, 2);
  const conditions = compareModels({ protocol: protocol(), results: [
    row('a', 'A', 1, 0.9, undefined, { conditions: { temperature: 0 } }),
    row('a2', 'A', 2, 0.3, undefined, { conditions: { temperature: 1.5 } })] });
  assert.equal(conditions.candidates.length, 2);
});

test('cycle 3: the order of targetModules does not split a recipe, a different set does', () => {
  const runs = (a, b) => compareModels(fromUfdTrainingRuns([
    language('r1', 'a', 0.2, 1, { config: { seed: 1, targetModules: a } }),
    language('r2', 'a', 0.4, 2, { config: { seed: 2, targetModules: b } })])).candidates.length;
  assert.equal(runs(['c_attn', 'c_proj'], ['c_proj', 'c_attn']), 1);
  assert.equal(runs(['c_attn', 'c_proj'], ['c_proj', 'c_attn', 'c_proj']), 1);
  assert.equal(runs(['c_attn'], ['c_proj']), 2);
  assert.equal(runs(['c_attn'], ['c_attn', 'c_proj']), 2);
  assert.equal(runs(['a,b'], ['a', 'b']), 2);
  const many = Array.from({ length: 60 }, (_, i) => `layer_${i}`);
  assert.equal(runs(many, [...many].reverse()), 1);
  assert.equal(runs(many, many.slice(1)), 2);
});

test('E006-008-A normalizes known singletons without reweighting seeds or changing originals', () => {
  const spec = protocol({ reproducibility: { parameters: { targetModules: 'c_attn' } } });
  const old = row('old', 'A', 1, 0.8, undefined, { config: { targetModules: 'c_attn' },
    protocol: { id: 'p', version: '1', sha256: digest(spec) } });
  const repeated = row('repeat', 'A', 1, 0.8, undefined, { config: { targetModules: ['c_attn'] } });
  const next = row('next', 'A', 2, 0.2, undefined, { config: { targetModules: ['c_attn', 'c_attn'] } });
  const original = structuredClone([old, repeated, next]);
  const result = compareModels({ protocol: spec, results: [old, repeated, next], selection: select });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.selection.ranking.length, 1);
  assert.deepEqual(result.candidates[0].metrics.accuracy.perSeed, [0.8, 0.2]);
  assert.equal(result.candidates[0].metrics.accuracy.statistics.mean, 0.5);
  assert.deepEqual([old, repeated, next], original);
  assert.equal(spec.reproducibility.parameters.targetModules, 'c_attn');
});

test('ambiguous legacy recipes are refused; explicit distinct sets and base revisions stay distinct', () => {
  const create = (id, targetModules, baseRevision = 'first') => row(id, 'A', 1, 0.5, undefined, {
    config: { targetModules }, model: { id: 'A', version: '1', baseSha256: set, baseRevision },
  });
  const rows = [create('a', ['a,b']), create('b', ['a', 'b']), create('c', ['a,b'], 'second')];
  assert.equal(compareModels({ protocol: protocol(), results: rows }).candidates.length, 3);
  assert.throws(() => compareModels({ protocol: protocol(), results: [create('legacy', 'a,b')] }),
    { code: 'ambiguous-target-modules' });
  assert.throws(() => compareModels({ protocol: protocol({ reproducibility: { parameters: { targetModules: 'a,b' } } }),
    results: rows }), { code: 'ambiguous-target-modules' });
});
