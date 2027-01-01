import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha } from '../src/dataset-library.mjs';
import { visionAbstentionProtocol } from '../src/vision-blind.mjs';
import { protocol } from '../src/blind-inference.mjs';
import { evaluationDigest } from '../src/blind-evaluation.mjs';
import { classificationMetrics } from '../src/blind-metrics.mjs';
import { comparisonCsv, comparisonReport } from '../src/benchmark-report.mjs';

const hash = (text) => sha(text);
function evidence({ split = 'one', machine = 'cpu-a', label = 'class-a', sealed = true } = {}) {
  const classes = [label, 'class-b'];
  const identity = { ...protocol, classes, splitId: hash(split), datasetVersion: hash('version'),
    referenceSha256: hash('references') };
  const run = {
    id: 'fixture', finishedAt: '2026-12-31T09:00:00.000Z', total: 2, completed: 2,
    status: 'complete', model: { id: 'model', sha256: hash('weights') },
    protocol: identity, comparisonId: hash(JSON.stringify(identity)),
    metrics: classificationMetrics(classes, [
      { target: 0, index: 1, elapsedNs: 1000 }, { target: 1, index: 1, elapsedNs: 2000 },
    ]),
    runtime: { arch: 'x64', node: '24' },
    ...(sealed ? { hardware: {
      cpu: machine, threads: 4, platform: 'win32', osRelease: 'fixture', arch: 'x64',
      node: '24', ramBytes: 1024 ** 3, device: 'cpu', concurrency: 1,
    }, measurements: { trainingActive: false } } : {}),
  };
  if (sealed) run.resultSha256 = evaluationDigest(run);
  return run;
}

test('comparison rejects non-equivalent protocols and corrupted evidence', () => {
  const first = evidence();
  assert.throws(() => comparisonReport([first, evidence({ split: 'two' })]), /different protocol/);
  const legacy = evidence({ sealed: false });
  legacy.metrics.perClass[0].f1 = 1;
  assert.throws(() => comparisonReport([first, legacy]), /confusion matrix/);
  const corrupted = evidence();
  corrupted.metrics.accuracy = 1;
  assert.throws(() => comparisonReport([first, corrupted]), /fingerprint/);
});

test('incompatible or unknown timing conditions preserve quality comparison and mark resources unavailable', () => {
  const first = evidence({ label: ' =1+1' });
  const matched = comparisonReport([first, evidence({ label: ' =1+1' })]);
  assert.equal(matched.comparability.timing, 'matched-recorded-conditions');
  assert.match(comparisonCsv(matched), /"' =1\+1"/);
  const changed = comparisonReport([first, evidence({ label: ' =1+1', machine: 'cpu-b' })]);
  assert.deepEqual(changed.comparability.quality, 'matched');
  assert.equal(changed.comparability.timing, 'different');
  const legacy = comparisonReport([first, evidence({ label: ' =1+1', sealed: false })]);
  assert.equal(legacy.comparability.timing, 'undocumented');
  assert.equal(legacy.results[1].summary.inferenceCpuMs.state, 'unavailable');
});

test('selective benchmarks account for abstentions and distinguish different frozen cutoffs', () => {
  function candidate(threshold) {
    const current = evidence({ sealed: true });
    current.protocol = { ...current.protocol, ...visionAbstentionProtocol, threshold, criticalConfusion: ['class-a', 'class-b'] };
    current.comparisonId = hash(JSON.stringify(current.protocol));
    current.metrics = classificationMetrics(current.protocol.classes, [
      { target: 0, index: null, elapsedNs: 1000 }, { target: 1, index: 1, elapsedNs: 2000 },
    ], { abstention: true, criticalConfusion: current.protocol.criticalConfusion });
    current.resultSha256 = evaluationDigest(current);
    return current;
  }
  const pair = comparisonReport([candidate(0.7), candidate(0.7)]);
  assert.equal(pair.results[0].summary.abstentionRate.value, 0.5);
  assert.equal(pair.results[0].summary.selectiveAccuracy.value, 1);
  assert.deepEqual(pair.results[0].confusionMatrix.abstained, [1, 0]);
  assert.match(comparisonCsv(pair), /"abstention","class-a"/);
  assert.throws(() => comparisonReport([candidate(0.7), candidate(0.8)]), /different protocol/);
});
