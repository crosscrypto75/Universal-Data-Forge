import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareModels, describe, fromUfdBlindComparison, fromUfdTrainingRuns, metricRegistry, welch, wilson,
} from '../src/model-comparison/index.mjs';
import { comparisonReport } from '../src/benchmark-report.mjs';
import { classificationMetrics } from '../src/blind-metrics.mjs';
import { sha } from '../src/dataset-library.mjs';
import { evaluationDigest } from '../src/blind-evaluation.mjs';
import { visionProtocol } from '../src/vision-blind.mjs';

const set = 'a'.repeat(64);
const sealed = 'b'.repeat(64);
const protocol = (extra = {}) => ({
  schemaVersion: 1, id: 'p', version: '1', taskType: 'classification', stage: 'validation',
  dataset: { id: 'synthetic', version: '1' }, evaluationSha256: set,
  metrics: [{ id: 'accuracy', unit: 'ratio', required: true }, { id: 'latency_p50_ms', unit: 'ms' },
    { id: 'model_size_bytes', unit: 'bytes' }],
  conditions: { batchSize: 1 }, ...extra,
});
const values = (accuracy, latency, size) => Object.fromEntries([
  ['accuracy', accuracy, 'ratio'], ['latency_p50_ms', latency, 'ms'], ['model_size_bytes', size, 'bytes'],
].filter(([, v]) => v !== undefined).map(([id, value, unit]) => [id, { value, unit }]));
const run = (model, seed, accuracy, latency, size, extra = {}) => ({
  id: `${model}-${seed}`, model: { id: model, version: '1' }, seed, stage: 'validation',
  protocol: { id: 'p', version: '1' }, dataset: { id: 'synthetic', version: '1' },
  evaluationSha256: set, conditions: { batchSize: 1 }, hardware: { cpu: 'synthetic-cpu' },
  sampleCount: 200, metrics: values(accuracy, latency, size), ...extra,
});
const three = (model, accuracies, latency, size, extra) =>
  accuracies.map((a, i) => run(model, i + 1, a, latency, size, extra));
const models = () => [
  ...three('big', [0.92, 0.93, 0.94], 30, 400),
  ...three('small', [0.88, 0.89, 0.9], 10, 100),
  ...three('poor', [0.7, 0.71, 0.72], 40, 500),
];
const criteria = [{ metric: 'accuracy', weight: 2 }, { metric: 'latency_p50_ms', weight: 1 },
  { metric: 'model_size_bytes', weight: 1 }];
const go = (results = models(), selection, extra = {}) =>
  compareModels({ protocol: protocol(), results, selection, ...extra });
const idOf = (report, model) => report.candidates.find((c) => c.model.id === model).id;

test('compares candidates with statistics and no automatic winner', () => {
  const report = go(models(), { criteria });
  assert.equal(report.candidates.length, 3);
  assert.ok(report.runs.every((r) => r.status === 'comparable'));
  const big = report.candidates.find((c) => c.model.id === 'big');
  assert.equal(big.distinctSeeds, 3);
  assert.ok(Math.abs(big.metrics.accuracy.statistics.mean - 0.93) < 1e-12);
  assert.ok(Math.abs(big.metrics.accuracy.statistics.sd - 0.01) < 1e-12);
  const pair = report.comparisons.find((p) => p.metric === 'accuracy' && p.a === idOf(report, 'big') &&
    p.b === idOf(report, 'poor'));
  assert.equal(pair.verdict, 'difference-supported');
  assert.equal(report.selection.decision, 'requires-human-choice');
  assert.ok(!('winner' in report.selection) && !('selected' in report.selection));
  assert.deepEqual(report.selection.paretoFront,
    [idOf(report, 'big'), idOf(report, 'small')].sort());
  const trade = report.selection.tradeOffs.find((t) => t.id === idOf(report, 'big'));
  assert.deepEqual(trade.bestOn, ['accuracy']);
  assert.equal(trade.behind.find((b) => b.metric === 'latency_p50_ms').gap, 20);
});

test('is deterministic whatever the input order', () => {
  assert.deepEqual(go(models(), { criteria }), go(models().reverse(), { criteria }));
});

test('weights change the ranking and thresholds eliminate on the worst run', () => {
  const rank = (weights) => go(models(), { criteria: criteria.map((c, i) => ({ ...c, weight: weights[i] })) })
    .selection.ranking[0].id.split('@')[0];
  assert.equal(rank([10, 1, 1]), 'big');
  assert.equal(rank([1, 5, 5]), 'small');
  const report = go(models(), { criteria, thresholds: [{ metric: 'accuracy', min: 0.89 }] });
  // small averages 0.89 but one seed is below.
  assert.deepEqual(report.selection.ranking.map((r) => r.id), [idOf(report, 'big')]);
  assert.deepEqual(report.selection.excluded.find((e) => e.id === idOf(report, 'small')).violated,
    ['accuracy']);
});

test('applies hardware ceilings from the protocol', () => {
  const report = compareModels({ protocol: protocol({ hardware: { maxModelBytes: 200 } }),
    results: models(), selection: { criteria } });
  assert.deepEqual(report.selection.paretoFront, [idOf(report, 'small')]);
  assert.throws(() => compareModels({ protocol: protocol({ hardware: { maxRamBytes: 1 } }),
    results: models(), selection: { criteria } }), { code: 'invalid-selection' });
});

test('missing values stay missing and never count as zero', () => {
  const results = [...models(), ...three('silent', [0.99, 0.99, 0.99], undefined, 10)];
  const report = go(results, { criteria });
  const silent = report.candidates.find((c) => c.model.id === 'silent');
  assert.deepEqual(silent.metrics.latency_p50_ms, { state: 'unavailable', unit: 'ms', runs: 0, of: 3 });
  assert.deepEqual(report.selection.excluded.find((e) => e.id === silent.id).missing, ['latency_p50_ms']);
  assert.ok(!report.selection.ranking.some((r) => r.id === silent.id));
  const limited = go(results, { criteria: [criteria[0]], thresholds: [{ metric: 'latency_p50_ms', max: 50 }] });
  assert.deepEqual(limited.selection.excluded.find((e) => e.id === silent.id).undetermined,
    ['latency_p50_ms']);
});

test('separates incompatible and qualified results without showing excluded values', () => {
  const odd = (id, patch) => ({ ...run(id, 1, 0.123456, 1, 1), ...patch });
  const report = go([...models(),
    odd('other-data', { dataset: { id: 'synthetic', version: '2' } }),
    odd('other-set', { evaluationSha256: 'c'.repeat(64) }),
    odd('other-protocol', { protocol: { id: 'p', version: '2' } }),
    odd('other-batch', { conditions: { batchSize: 8 } }),
    odd('unknown-batch', { conditions: {} }),
  ], { criteria });
  const status = Object.fromEntries(report.runs.map((r) => [r.id, r]));
  for (const id of ['other-data-1', 'other-set-1', 'other-protocol-1', 'other-batch-1'])
    assert.equal(status[id].status, 'incompatible', id);
  assert.equal(status['unknown-batch-1'].status, 'qualified');
  assert.equal(report.candidates.length, 4);
  assert.ok(report.selection.excluded.some((e) => e.qualifications?.includes('unknown-condition:batchSize')));
  const allowed = go([...models(), odd('unknown-batch', { conditions: {} })],
    { criteria, allowQualified: true });
  assert.ok(allowed.selection.warnings.includes('includes-qualified-results'));
  assert.equal(report.candidates.filter((c) => c.model.id.startsWith('other')).length, 0);
});

test('refuses resource trade-offs across different or unknown hardware unless qualified', () => {
  const results = [...three('big', [0.92, 0.93, 0.94], 30, 400),
    ...three('edge', [0.88, 0.89, 0.9], 5, 100, { hardware: { cpu: 'other-cpu' } })];
  assert.throws(() => go(results, { criteria }), { code: 'incomparable-hardware' });
  const report = go(results, { criteria, allowDifferentHardware: true });
  assert.equal(report.selection.warnings.length > 0, true);
  assert.equal(report.comparisons.find((p) => p.metric === 'latency_p50_ms').verdict,
    'incomparable-hardware');
  assert.doesNotThrow(() => go(results, { criteria: [criteria[0]] }));
});

test('rejects invalid numbers, unknown metrics and fields; flags wrong units', () => {
  const bad = (patch) => () => go([{ ...run('m', 1, 0.5, 1, 1), ...patch }]);
  for (const value of [NaN, Infinity, 1.5, -0.1, '0.5'])
    assert.throws(bad({ metrics: { accuracy: { value, unit: 'ratio' } } }), { code: 'invalid-number' });
  assert.throws(bad({ metrics: { vibes: { value: 1, unit: 'ratio' } } }), { code: 'invalid-metric' });
  assert.throws(bad({ surprise: 1 }), { code: 'unknown-field' });
  assert.throws(() => compareModels({ protocol: protocol({ metrics: [{ id: 'accuracy', unit: '%' }] }),
    results: [] }), { code: 'incompatible-unit' });
  const report = go([run('m', 1, 0.5, 1, 1, { metrics: { latency_p50_ms: { value: 2, unit: 's' } } })]);
  assert.equal(report.candidates[0].metrics.latency_p50_ms.state, 'unavailable');
  assert.deepEqual(report.candidates[0].notes, [{ runId: 'm-1', metric: 'latency_p50_ms', note: 'incompatible-unit' }]);
});

test('bounds input size', () => {
  const many = Array.from({ length: 501 }, (_, i) => run('m', i, 0.5, 1, 1));
  assert.throws(() => go(many), { code: 'input-too-large' });
  assert.throws(() => compareModels({ protocol: protocol(), results: ' '.repeat(6 * 1024 ** 2) }),
    { code: 'input-too-large' });
  const distinct = Array.from({ length: 101 }, (_, i) => run(`m${i}`, 1, 0.5, 1, 1));
  assert.throws(() => go(distinct), { code: 'input-too-large' });
  assert.throws(() => go(distinct.slice(0, 80)), { code: 'report-too-large' });
});

test('computes documented statistics', () => {
  const stats = describe([4, 1, 3, 2]);
  assert.deepEqual([stats.mean, stats.median, stats.min, stats.max], [2.5, 2.5, 1, 4]);
  assert.ok(Math.abs(stats.sd - Math.sqrt(5 / 3)) < 1e-12);
  assert.ok(Math.abs(stats.p95 - 3.85) < 1e-12);
  assert.ok(Math.abs(stats.meanInterval95.upper - (2.5 + 3.182 * stats.sd / 2)) < 1e-9);
  assert.equal(describe([1]).meanInterval95, null);
  const interval = wilson(1, 2);
  assert.ok(Math.abs(interval.lower - 0.3424) < 1e-3);
});

test('draws no statistical conclusion without enough independent evidence', () => {
  assert.equal(welch([0.9, 0.91], [0.5, 0.51], 3).verdict, 'insufficient-data');
  assert.equal(welch([0.9, 0.9, 0.9], [0.5, 0.5, 0.5], 3).verdict, 'no-observed-variance');
  assert.equal(welch([0.9, 0.8, 0.7], [0.88, 0.79, 0.72], 3).verdict, 'not-established');
  // Many repeats of one seed are one piece of evidence.
  const repeated = [0.9, 0.91, 0.92].map((a, i) => ({ ...run('again', 1, a, 1, 1), id: `again-${i}` }));
  const report = go([...repeated, ...three('poor', [0.7, 0.71, 0.72], 1, 1)]);
  assert.equal(report.comparisons.find((p) => p.metric === 'accuracy').verdict, 'insufficient-data');
  assert.ok(report.candidates.find((c) => c.model.id === 'again').warnings.includes('repeated-seed'));
  assert.ok(report.indicators.some((i) => i.code === 'too-few-seeds'));
  const single = go([run('one', 1, 0.9, 1, 1, { sampleCount: 10 })]);
  assert.equal(single.candidates[0].metrics.accuracy.sampleInterval95.method, 'wilson');
  assert.ok(single.indicators.some((i) => i.code === 'small-sample'));
});

test('signals overfitting, imbalance and instability as indicators only', () => {
  const history = [
    { epoch: 1, training: { accuracy: 0.8, loss: 0.5 }, validation: { accuracy: 0.8, loss: 0.5 } },
    { epoch: 2, training: { accuracy: 0.99, loss: 0.05 }, validation: { accuracy: 0.7, loss: 0.9 } },
  ];
  const classes = [{ name: 'x', support: 97, correct: 97 }, { name: 'y', support: 3, correct: 0 }];
  const report = go([run('m', 1, 0.97, 1, 1, { history, classes, sampleCount: 100 }),
    run('m', 2, 0.7, 1, 1, { sampleCount: 100 })]);
  const codes = new Set(report.indicators.map((i) => i.code));
  for (const code of ['training-validation-gap', 'validation-degradation', 'class-imbalance',
    'sparse-classes', 'seed-instability'])
    assert.ok(codes.has(code), code);
  assert.ok(report.indicators.every((i) => i.kind === 'indicator'));
});

test('derives classification metrics and drops contradicted values', () => {
  const confusionMatrix = { classes: ['x', 'y'], cells: [[8, 2], [0, 10]] };
  const spec = protocol({ metrics: ['accuracy', 'balanced_accuracy', 'precision', 'recall', 'f1']
    .map((id) => ({ id, unit: 'ratio' })) });
  const report = compareModels({ protocol: spec, results: [run('m', 1, 0.99, undefined, undefined,
    { confusionMatrix, sampleCount: 20 })] });
  const [candidate] = report.candidates;
  assert.equal(candidate.metrics.accuracy.state, 'unavailable');
  assert.equal(candidate.notes[0].note, 'contradicts-class-evidence');
  assert.ok(Math.abs(candidate.metrics.balanced_accuracy.statistics.mean - 0.9) < 1e-12);
  assert.deepEqual(candidate.metrics.precision.sources, ['derived']);
});

test('supports regression and registered extension metrics', () => {
  const spec = protocol({ taskType: 'regression', conditions: undefined,
    metrics: ['mae', 'mse', 'rmse', 'r2'].map((id) => ({ id, unit: metricRegistry().get(id).unit }))
      .concat({ id: 'audio.snr', unit: 'dB' }) });
  const metrics = (mae, mse, rmse, r2) => ({ mae: { value: mae, unit: 'target' },
    mse: { value: mse, unit: 'target^2' }, rmse: { value: rmse, unit: 'target' },
    r2: { value: r2, unit: 'ratio' }, 'audio.snr': { value: 12, unit: 'dB' } });
  const report = compareModels({ protocol: spec, metricExtensions: { 'audio.snr': { unit: 'dB', better: 'higher', min: null } },
    results: [run('good', 1, 0, 0, 0, { metrics: metrics(1, 4, 2, -0.5) }),
      run('wrong', 1, 0, 0, 0, { metrics: metrics(1, 4, 3, 0.5) })] });
  const by = Object.fromEntries(report.candidates.map((c) => [c.model.id, c]));
  assert.equal(by.good.metrics.r2.statistics.mean, -0.5);
  assert.equal(by.good.metrics['audio.snr'].statistics.mean, 12);
  assert.equal(by.wrong.metrics.rmse.state, 'unavailable');
});

test('protects the locked final test', () => {
  const final = (id) => run(id, 1, 0.9, 1, 1, { stage: 'final-test', evaluationSha256: sealed });
  const spec = protocol({ stage: 'final-test', evaluationSha256: sealed });
  const args = { protocol: spec, results: [final('a'), final('b')] };
  const report = compareModels(args);
  assert.equal(report.selection, null);
  assert.deepEqual(report.comparisons, []);
  assert.throws(() => compareModels({ ...args, selection: { criteria: [criteria[0]] } }),
    { code: 'protected-evaluation' });

  // Final results given to a validation comparison are excluded, values included.
  const mixed = go([...models(), { ...final('leak'), metrics: values(0.987654, 1, 1) }], { criteria });
  assert.equal(mixed.runs.find((r) => r.id === 'leak-1').status, 'incompatible');
  assert.ok(!JSON.stringify(mixed).includes('0.987654'));
  // Relabelling the sealed set as validation is refused.
  const relabelled = run('r', 1, 0.9, 1, 1, { evaluationSha256: sealed });
  assert.throws(() => go([final('a'), relabelled]), { code: 'protected-evaluation' });
  assert.throws(() => compareModels({ protocol: protocol({ evaluationSha256: sealed }), results: [relabelled],
    lockedEvaluationSets: [sealed] }), { code: 'protected-evaluation' });
  assert.throws(() => go([{ ...final('h'), history: [] }]), { code: 'protected-content' });

  for (const patch of [{ references: ['x'] }, { predictions: ['x'] }])
    assert.throws(() => go([run('m', 1, 0.5, 1, 1, patch)]), { code: 'unknown-field' });
  assert.throws(() => go([run('m', 1, 0.5, 1, 1, { config: { expected_answers: 'x' } })]),
    { code: 'protected-content' });
  assert.throws(() => go([run('m', 1, 0.5, 1, 1, { config: { anything: ['x', 'y'] } })]),
    { code: 'invalid-number' });
});

test('reads UFD training records as validation evidence', () => {
  const side = (accuracy, loss) => ({ count: 4, accuracy, loss,
    byClass: [{ name: 'a', count: 2, correct: 2 }, { name: 'b', count: 2, correct: accuracy * 4 - 2 }] });
  const record = (id, seed, extra = {}) => ({
    id, status: 'complete', engine: 'ufd-cpu-png', engineVersion: 1, splitId: 's', datasetVersion: 'v',
    classes: ['a', 'b'], device: 'cpu', config: { seed, epochs: 1, learningRate: 0.02, batchSize: 2 },
    createdAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:09.000Z', logs: [],
    artifact: { bytes: 100 }, metrics: [{ epoch: 1, training: side(1, 0.1), validation: side(0.75, 0.4) }],
    ...extra,
  });
  const input = fromUfdTrainingRuns([record('one', 1), record('two', 2, { logs: [{ message: 'resumed' }] }),
    record('stopped', 3, { status: 'cancelled' })]);
  const report = compareModels(input);
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].metrics.training_time_s.state, 'partial');
  assert.equal(report.candidates[0].metrics.balanced_accuracy.statistics.mean, 0.75);
  assert.equal(report.candidates[0].hardwareId, null);
  assert.ok(report.indicators.some((i) => i.code === 'training-validation-gap'));
});

// The input is produced by the existing benchmark engine, so its real shape is exercised.
test('describes a report from the existing blind benchmark without selecting from it', () => {
  const classes = ['a', 'b'];
  const identity = { ...visionProtocol, splitId: '1'.repeat(64), datasetVersion: '2'.repeat(64),
    referenceSha256: '3'.repeat(64), classes };
  const evaluation = (n, artifact) => {
    const pairs = [{ target: 0, index: 0, elapsedNs: 1000000 }, { target: 1, index: n, elapsedNs: 2000000 }];
    const record = { id: `e${artifact[0]}`, status: 'complete', finishedAt: '2026-01-01T00:00:00.000Z',
      protocol: identity, comparisonId: sha(JSON.stringify(identity)), total: 2, completed: 2,
      model: { id: 'm', sha256: artifact, config: { seed: n, epochs: 1 } },
      hardware: { cpu: 'c', threads: 1, platform: 'x', arch: 'x', ramBytes: 1, device: 'cpu' },
      measurements: { trainingActive: false }, metrics: classificationMetrics(classes, pairs) };
    return { ...record, resultSha256: evaluationDigest(record) };
  };
  const existing = comparisonReport([evaluation(1, '4'.repeat(64)), evaluation(0, '5'.repeat(64))]);
  const input = fromUfdBlindComparison(existing);
  const report = compareModels(input);
  assert.equal(report.protocol.stage, 'final-test');
  assert.ok(report.runs.every((r) => r.status === 'comparable'), JSON.stringify(report.runs));
  assert.deepEqual(report.candidates.map((c) => c.metrics.accuracy.statistics.mean).sort(), [0.5, 1]);
  assert.deepEqual(report.comparisons, []);
  assert.throws(() => compareModels({ ...input, selection: { criteria: [{ metric: 'accuracy', weight: 1 }] } }),
    { code: 'protected-evaluation' });
});

test('reports acceptance criteria without ranking, including on the final test', () => {
  const spec = protocol({ stage: 'final-test', evaluationSha256: sealed,
    acceptance: [{ metric: 'accuracy', min: 0.8 }, { metric: 'latency_p50_ms', max: 5 }] });
  const final = (id, accuracy, latency) =>
    run(id, 1, accuracy, latency, 1, { stage: 'final-test', evaluationSha256: sealed });
  const report = compareModels({ protocol: spec,
    results: [final('ok', 0.9, 2), final('low', 0.7, 2), final('blank', 0.9, undefined)] });
  assert.deepEqual(Object.fromEntries(report.acceptance.map((a) => [a.id.split('@')[0], a.status])),
    { blank: 'undetermined', low: 'not-met', ok: 'met' });
  assert.equal(report.selection, null);
});

test('returns an empty selection when every candidate is eliminated', () => {
  const report = go(models(), { criteria, thresholds: [{ metric: 'accuracy', min: 0.999 }] });
  assert.deepEqual([report.selection.ranking, report.selection.paretoFront], [[], []]);
  assert.equal(report.selection.excluded.length, 3);
});
