import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classificationMetrics } from '../src/blind-metrics.mjs';

test('blind scoring distinguishes false positives, false negatives and undefined ratios', () => {
  const result = classificationMetrics(['a', 'b', 'c'], [
    { target: 0, index: 0, elapsedNs: 1000 },
    { target: 0, index: 1, elapsedNs: 2000 },
    { target: 1, index: 0, elapsedNs: 3000 },
    { target: 1, index: 1, elapsedNs: 4000 },
    { target: 1, index: 1, elapsedNs: 5000 },
  ]);
  assert.deepEqual(result.confusionMatrix.cells, [[1, 1, 0], [1, 2, 0], [0, 0, 0]]);
  assert.equal(result.accuracy, 3 / 5);
  assert.deepEqual(result.perClass.map(({ precision, recall, f1 }) => [precision, recall, f1]),
    [[1 / 2, 1 / 2, 1 / 2], [2 / 3, 2 / 3, 2 / 3], [null, null, null]]);
  assert.equal(result.inferenceMs.total, 0.015);
  assert.equal(result.inferenceMs.mean, 0.003);
});

test('abstentions preserve support and remain visible in accuracy and critical confusions', () => {
  const result = classificationMetrics(['roses', 'tulips'], [
    { target: 0, index: null, elapsedNs: 1000 },
    { target: 0, index: 1, elapsedNs: 1500 },
    { target: 1, index: 1, elapsedNs: 1800 },
    { target: 1, index: null, elapsedNs: 2000 },
  ], { abstention: true, criticalConfusion: ['roses', 'tulips'] });
  assert.deepEqual(result.confusionMatrix.abstained, [1, 1]);
  assert.equal(result.count, 4);
  assert.equal(result.accuracy, 0.25);
  assert.equal(result.selectiveAccuracy, 0.5);
  assert.equal(result.abstentionRate, 0.5);
  assert.equal(result.perClass[1].support, 2);
  assert.equal(result.perClass[1].recall, 0.5);
  assert.deepEqual(result.criticalConfusion, { classes: ['roses', 'tulips'], firstAsSecond: 1, secondAsFirst: 0 });
});
