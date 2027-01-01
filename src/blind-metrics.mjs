export function accuracyMetrics(correct, timings) {
  const times = [...timings].sort((a, b) => a - b);
  const count = times.length;
  const totalNs = times.reduce((sum, value) => sum + value, 0);
  const quantileMs = (fraction) => times[Math.ceil(count * fraction) - 1] / 1e6;
  const accuracy = correct / count;
  const z2 = 1.959963984540054 ** 2;
  const center = (accuracy + z2 / (2 * count)) / (1 + z2 / count);
  const half = Math.sqrt(accuracy * (1 - accuracy) / count + z2 / (4 * count ** 2)) *
    Math.sqrt(z2) / (1 + z2 / count);
  return {
    count, correct, accuracy,
    inferenceMs: { total: totalNs / 1e6, mean: totalNs / count / 1e6, p50: quantileMs(0.5), p95: quantileMs(0.95) },
    accuracyInterval95: { method: 'Wilson', lower: Math.max(0, center - half), upper: Math.min(1, center + half) },
  };
}

export function classificationMetrics(classes, pairs, { abstention = false, criticalConfusion } = {}) {
  const matrix = classes.map(() => classes.map(() => 0));
  const abstained = classes.map(() => 0);
  let correct = 0;
  for (const { target, index } of pairs) {
    if (index === null) abstained[target]++;
    else matrix[target][index]++;
    if (target === index) correct++;
  }
  const count = pairs.length;
  const perClass = classes.map((name, i) => {
    const support = matrix[i].reduce((a, b) => a + b, abstained[i]);
    const predicted = matrix.reduce((total, row) => total + row[i], 0);
    const truePositive = matrix[i][i];
    return {
      name, support, predicted,
      precision: predicted ? truePositive / predicted : null,
      recall: support ? truePositive / support : null,
      f1: predicted + support ? 2 * truePositive / (predicted + support) : null,
    };
  });
  const withheld = abstained.reduce((a, b) => a + b, 0);
  const a = criticalConfusion ? classes.indexOf(criticalConfusion[0]) : -1;
  const b = criticalConfusion ? classes.indexOf(criticalConfusion[1]) : -1;
  return {
    ...accuracyMetrics(correct, pairs.map(({ elapsedNs }) => elapsedNs)),
    confusionMatrix: { classes, cells: matrix, ...(abstention ? { abstained } : {}) },
    ...(a >= 0 && b >= 0 ? { criticalConfusion: { classes: criticalConfusion, firstAsSecond: matrix[a][b], secondAsFirst: matrix[b][a] } } : {}),
    perClass,
    abstentionRate: abstention ? withheld / count : null,
    ...(abstention ? { selectiveAccuracy: withheld < count ? correct / (count - withheld) : null } : {}),
    limitations: {
      smallSample: count < 30, sparseClasses: perClass.filter((row) => row.support < 5).map((row) => row.name),
    },
  };
}
