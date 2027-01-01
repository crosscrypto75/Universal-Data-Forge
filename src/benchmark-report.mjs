import { check, sha } from './dataset-library.mjs';
import { evaluationDigest } from './blind-evaluation.mjs';
import { protocolForBlindResult } from './benchmark-registry.mjs';
import { languageProtocol } from './language-blind.mjs';

const digest = /^[a-f0-9]{64}$/;
const fraction = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const count = (value) => Number.isInteger(value) && value >= 0 && value <= 1000;
const namesEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const same = (a, b) => a === b || (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-12);

function measured(value, unit, estimate = false) {
  return Number.isFinite(value) && value >= 0
    ? { state: estimate ? 'estimated' : 'measured', value, unit }
    : { state: 'unavailable', value: null, unit };
}

function accuracySummary(m, sampleCount, resources = {}) {
  const interval = m.accuracyInterval95;
  check(interval?.method === 'Wilson' && fraction(interval.lower) && fraction(interval.upper) &&
    interval.lower <= m.accuracy + 1e-12 && m.accuracy <= interval.upper + 1e-12, 'Invalid statistical interval');
  const ns = m.inferenceMs;
  check(ns && Number.isFinite(ns.total) && ns.total >= 0 && same(ns.mean, ns.total / sampleCount),
    'Inconsistent inference timings');
  for (const key of ['p50', 'p95'])
    check(ns[key] === undefined || (Number.isFinite(ns[key]) && ns[key] >= 0 && ns[key] <= ns.total),
      'Invalid inference quantile');
  check(ns.p95 === undefined || ns.p50 === undefined || ns.p50 <= ns.p95, 'Invalid inference quantile order');
  return {
    accuracy: measured(m.accuracy, 'ratio'), samples: measured(sampleCount, 'count'),
    inferenceTotalMs: measured(ns.total, 'ms'), latencyMeanMs: measured(ns.mean, 'ms'),
    latencyP50Ms: measured(ns.p50, 'ms'), latencyP95Ms: measured(ns.p95, 'ms'),
    evaluationWallMs: measured(resources.evaluationWallMs, 'ms'),
    inferenceCpuMs: { ...measured(resources.inferenceCpuMs > 0 ? resources.inferenceCpuMs : null, 'ms'),
      ...((resources.cpuResolutionLimited || resources.inferenceCpuMs === 0) ? { reason: 'below-timer-resolution' } : {}) },
    sampledPeakRssBytes: measured(resources.sampledPeakRssBytes, 'bytes'),
    gpuTimeMs: measured(null, 'ms'), vramBytes: measured(null, 'bytes'),
    accuracyLower95: measured(interval.lower, 'ratio', true), accuracyUpper95: measured(interval.upper, 'ratio', true),
  };
}

function textAggregates(run) {
  const m = run.metrics;
  const peak = run.measurements?.peakRssBytes;
  check(m.kind === 'text-exact-match' && count(m.count) && m.count > 0 && m.count <= 64 &&
    m.count === run.total && m.count === run.completed && count(m.correct) && m.correct <= m.count &&
    same(m.accuracy, m.correct / m.count) && Number.isSafeInteger(peak) && peak > 0,
  'Inconsistent exact-match or peak memory evidence');
  const { sampledPeakRssBytes, ...summary } = accuracySummary(m, m.count, run.measurements);
  return {
    summary: { ...summary, correct: measured(m.correct, 'count'), peakRssBytes: measured(peak, 'bytes') },
    limitations: { smallSample: m.count < 30 },
  };
}

function aggregates(run) {
  const m = run.metrics;
  const classes = run.protocol?.classes;
  const matrix = m?.confusionMatrix?.cells;
  check(Array.isArray(classes) && classes.length >= 2 && classes.length <= 32 &&
    new Set(classes).size === classes.length && classes.every((label) =>
      typeof label === 'string' && label.length > 0 && label.length <= 160) &&
    namesEqual(classes, m?.confusionMatrix?.classes) &&
    Array.isArray(matrix) && matrix.length === classes.length &&
    matrix.every((row) => Array.isArray(row) && row.length === classes.length && row.every(count)) &&
    Array.isArray(m.perClass) && m.perClass.length === classes.length, 'Invalid classification evidence');
  const selective = run.protocol.abstention === true;
  const abstained = selective ? m.confusionMatrix.abstained : classes.map(() => 0);
  check(Array.isArray(abstained) && abstained.length === classes.length && abstained.every(count), 'Invalid abstention evidence');
  const skipped = abstained.reduce((sum, value) => sum + value, 0);
  let sampleCount = 0;
  let correct = 0;
  const perClass = classes.map((name, i) => {
    const support = matrix[i].reduce((sum, value) => sum + value, abstained[i]);
    const predicted = matrix.reduce((sum, row) => sum + row[i], 0);
    const tp = matrix[i][i];
    sampleCount += support;
    correct += tp;
    const row = {
      name, support, predicted, precision: predicted ? tp / predicted : null,
      recall: support ? tp / support : null, f1: support + predicted ? 2 * tp / (support + predicted) : null,
    };
    const reported = m.perClass[i];
    check(reported && Object.keys(row).every((key) => same(row[key], reported[key])),
      'Per-class metrics disagree with the confusion matrix');
    return row;
  });
  check(sampleCount > 0 && count(sampleCount) && [m.count, run.total, run.completed].every((n) => n === sampleCount) &&
    m.correct === correct && same(m.accuracy, correct / sampleCount) &&
    (!selective ? m.abstentionRate === null : same(m.abstentionRate, skipped / sampleCount) &&
      same(m.selectiveAccuracy, skipped === sampleCount ? null : correct / (sampleCount - skipped))),
  'Reported accuracy or sample count disagrees with the confusion matrix');
  const critical = run.protocol.criticalConfusion;
  if (critical) {
    const a = classes.indexOf(critical[0]), b = classes.indexOf(critical[1]);
    check(a >= 0 && b >= 0 && a !== b && namesEqual(critical, m.criticalConfusion?.classes) &&
      m.criticalConfusion.firstAsSecond === matrix[a][b] && m.criticalConfusion.secondAsFirst === matrix[b][a],
    'Critical confusion evidence disagrees with the confusion matrix');
  }

  const macro = (key) => {
    const values = perClass.map((row) => row[key]).filter(Number.isFinite);
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  };
  const summary = {
    ...accuracySummary(m, sampleCount, run.measurements),
    macroPrecision: measured(macro('precision'), 'ratio'), macroRecall: measured(macro('recall'), 'ratio'),
    macroF1: measured(macro('f1'), 'ratio'),
    abstentionRate: measured(m.abstentionRate, 'ratio'),
    selectiveAccuracy: measured(selective ? m.selectiveAccuracy : null, 'ratio'),
  };
  return {
    summary, confusionMatrix: { classes, cells: matrix, ...(selective ? { abstained } : {}) }, perClass,
    ...(critical ? { criticalConfusion: m.criticalConfusion } : {}),
    limitations: { smallSample: sampleCount < 30, sparseClasses: perClass.filter((row) => row.support < 5).map((row) => row.name) },
  };
}

function metadata(run) {
  const config = Object.fromEntries(['epochs', 'batchSize', 'learningRate', 'seed']
    .map((key) => [key, Number.isFinite(run.model.config?.[key]) ? run.model.config[key] : null]));
  const h = run.hardware;
  const runtime = run.runtime ?? {};
  const machine = {
    cpu: h?.cpu ?? null, threads: h?.threads ?? null, platform: h?.platform ?? null, osRelease: h?.osRelease ?? null,
    arch: h?.arch ?? runtime.arch ?? null, node: h?.node ?? runtime.node ?? null, ramBytes: h?.ramBytes ?? null,
    device: h?.device ?? null, concurrency: h?.concurrency ?? null,
  };
  const conditionsId = Object.values(machine).every((value) => value !== null) ? sha(JSON.stringify(machine)) : null;
  return {
    model: { id: run.model.id, sha256: run.model.sha256, engine: run.protocol.engine,
      engineVersion: run.protocol.engineVersion, config },
    conditions: { ...machine, freeRamBytesAtStart: h?.freeRamBytesAtStart ?? null, id: conditionsId,
      trainingOverlap: run.measurements?.trainingActive ?? null },
  };
}

export function comparisonReport(runs) {
  check(Array.isArray(runs) && runs.length >= 2 && runs.length <= 8, 'Choose 2 to 8 completed evaluations');
  let identity;
  let registered;
  const results = runs.map((run) => {
    check(run?.status === 'complete' && run.metrics && digest.test(run.model?.sha256 ?? '') &&
      run.finishedAt && Number.isFinite(Date.parse(run.finishedAt)), 'An evaluation is incomplete');
    check(run.protocol && digest.test(run.protocol.referenceSha256 ?? '') &&
      digest.test(run.protocol.splitId ?? '') && digest.test(run.protocol.datasetVersion ?? '') &&
      run.comparisonId === sha(JSON.stringify(run.protocol)), 'Evaluation protocol fingerprint has changed');
    check(run.resultSha256 ? run.resultSha256 === evaluationDigest(run) :
      run.measurements === undefined && run.hardware === undefined, 'Evaluation result fingerprint has changed');
    const definition = protocolForBlindResult(run.protocol.id);
    check(definition && definition.judge === 'deterministic', 'No compatible benchmark protocol is available');
    if (!identity) {
      identity = run.comparisonId;
      registered = definition;
    }
    check(identity === run.comparisonId && definition.sha256 === registered.sha256 &&
      run.total === runs[0].total, 'Results use different protocol, dataset, references or sample count');
    return {
      evaluationId: run.id, finishedAt: run.finishedAt, resultSha256: run.resultSha256 ?? null,
      ...metadata(run), ...(run.protocol.id === languageProtocol.id ? textAggregates(run) : aggregates(run)),
    };
  });
  const conditionIds = new Set(results.map((row) => row.conditions.id));
  const unknown = conditionIds.has(null) || results.some((row) => row.conditions.trainingOverlap === null);
  const overlap = results.some((row) => row.conditions.trainingOverlap === true);
  const timing = unknown ? 'undocumented' : conditionIds.size !== 1 ? 'different' : overlap ? 'concurrent-training' : 'matched-recorded-conditions';
  return {
    schemaVersion: 1,
    benchmark: registered,
    comparisonId: identity,
    dataset: { version: runs[0].protocol.datasetVersion, splitId: runs[0].protocol.splitId,
      referenceSha256: runs[0].protocol.referenceSha256, count: runs[0].total },
    evaluationProtocol: runs[0].protocol,
    comparability: { quality: 'matched', timing, independentFinalTest: 'affected-by-repeated-consultation' },
    results,
  };
}

function cell(value) {
  let str = value == null ? '' : String(value);
  // Keep strings inert in spreadsheet applications when an export is opened.
  if (typeof value === 'string' && /^[\s\u0000-\u001f]*[=+\-@]/.test(value)) str = "'" + str;
  return '"' + str.replaceAll('"', '""') + '"';
}

export function comparisonCsv(report) {
  const header = ['evaluation_id', 'model_sha256', 'model_engine_version', 'finished_at', 'benchmark', 'protocol_sha256',
    'comparison_id', 'dataset_version', 'split_id', 'reference_sha256', 'conditions_id', 'timing_equivalence', 'independence_limit',
    'epochs', 'batch_size', 'learning_rate', 'seed', 'cpu', 'threads', 'ram_bytes', 'free_ram_bytes_at_start',
    'device', 'runtime', 'section', 'class', 'prediction', 'metric', 'evidence', 'value', 'unit', 'unavailable_reason'];
  const table = [header];
  for (const row of report.results) {
    const { model, conditions } = row;
    const prefix = [
      row.evaluationId, model.sha256, model.engineVersion, row.finishedAt, report.benchmark.id,
      report.benchmark.sha256, report.comparisonId, report.dataset.version, report.dataset.splitId,
      report.dataset.referenceSha256, conditions.id, report.comparability.timing, report.comparability.independentFinalTest,
      model.config.epochs, model.config.batchSize, model.config.learningRate, model.config.seed,
      conditions.cpu, conditions.threads, conditions.ramBytes, conditions.freeRamBytesAtStart,
      conditions.device, conditions.node,
    ];
    const append = (section, label, prediction, key, metric) =>
      table.push([...prefix, section, label, prediction, key, metric.state, metric.value, metric.unit, metric.reason]);
    for (const [key, metric] of Object.entries(row.summary)) append('summary', '', '', key, metric);
    for (const item of row.perClass ?? [])
      for (const key of ['precision', 'recall', 'f1', 'support', 'predicted'])
        append('class', item.name, '', key, measured(item[key], key === 'support' || key === 'predicted' ? 'count' : 'ratio'));
    for (const [i, line] of (row.confusionMatrix?.cells ?? []).entries())
      for (const [j, n] of line.entries())
        append('confusion', row.confusionMatrix.classes[i], row.confusionMatrix.classes[j], 'samples', measured(n, 'count'));
    row.confusionMatrix?.abstained?.forEach((n, i) => append('abstention', row.confusionMatrix.classes[i], '', 'samples', measured(n, 'count')));
  }
  return table.map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
