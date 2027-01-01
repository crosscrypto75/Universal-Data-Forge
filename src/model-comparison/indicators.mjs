// Warning signs, not diagnoses.
export const THRESHOLDS = Object.freeze({
  generalizationGap: 0.1, relativeLossGap: 0.2, degradation: 0.02, classRecallSpread: 0.2,
  seedSpread: 0.02, minSamples: 30, minClassSupport: 5,
});
const indicator = (code, detail) => ({ code, kind: 'indicator', ...detail });

/** Recall per class from either form of evidence. */
export function classRecall(result) {
  const matrix = result.confusionMatrix;
  const rows = matrix
    ? matrix.classes.map((name, i) => ({ name, correct: matrix.cells[i][i],
      support: matrix.cells[i].reduce((a, b) => a + b, matrix.abstained?.[i] ?? 0) }))
    : result.classes;
  return rows?.map((r) => ({ name: r.name, support: r.support,
    recall: r.support ? r.correct / r.support : null }));
}

export function runIndicators(result, registry, limits) {
  const found = [];
  const add = (code, detail) => found.push(indicator(code, { runId: result.id, ...detail }));
  const history = [...(result.history ?? [])].sort((a, b) => a.epoch - b.epoch);
  const last = history.at(-1);
  for (const metric of Object.keys(last?.validation ?? {}).sort()) {
    const spec = registry.get(metric);
    const train = last.training?.[metric];
    const valid = last.validation[metric];
    const sign = spec.better === 'higher' ? 1 : -1;
    if (train !== undefined) {
      const gap = sign * (train - valid);
      // Bounded scores use an absolute gap, unbounded errors a relative one.
      const observed = spec.max === 1 ? gap : gap / Math.max(Math.abs(valid), 1e-12);
      const threshold = spec.max === 1 ? limits.generalizationGap : limits.relativeLossGap;
      if (observed > threshold) add('training-validation-gap', { metric, observed, threshold });
    }
    const seen = history.map((p) => p.validation?.[metric]).filter((v) => v !== undefined);
    const best = sign > 0 ? Math.max(...seen) : Math.min(...seen);
    const drop = sign * (best - valid) / (spec.max === 1 ? 1 : Math.max(Math.abs(best), 1e-12));
    if (drop > limits.degradation)
      add('validation-degradation', { metric, observed: drop, threshold: limits.degradation });
  }
  const recalls = classRecall(result)?.filter((r) => r.recall !== null) ?? [];
  if (recalls.length > 1) {
    const spread = Math.max(...recalls.map((r) => r.recall)) - Math.min(...recalls.map((r) => r.recall));
    if (spread > limits.classRecallSpread)
      add('class-imbalance', { metric: 'recall', observed: spread, threshold: limits.classRecallSpread });
  }
  const sparse = classRecall(result)?.filter((r) => r.support < limits.minClassSupport) ?? [];
  if (sparse.length) add('sparse-classes', { classes: sparse.map((r) => r.name) });
  if (result.sampleCount === undefined) add('unknown-sample-count', {});
  else if (result.sampleCount < limits.minSamples)
    add('small-sample', { observed: result.sampleCount, threshold: limits.minSamples });
  return found;
}
