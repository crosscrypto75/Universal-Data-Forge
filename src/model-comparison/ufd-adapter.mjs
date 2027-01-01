// Translates records UFD already produces. It reads no dataset, reference or prediction.
import { compare, digest, ensure } from './errors.mjs';
import { LIMITS } from './schema.mjs';

const metric = (value, unit, source = 'measured') => ({ value, unit, source });
// A set of layer names: order and repeats change nothing. The JSON form keeps names apart.
function moduleSet(names) {
  const text = JSON.stringify([...new Set(names)].sort(compare));
  return text.length <= LIMITS.text ? text : `sha256:${digest(text)}`;
}
const fingerprint = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Validation-stage protocol and results from `training.list()` records sharing one split. */
export function fromUfdTrainingRuns(runs) {
  const done = runs.filter((run) => run.status === 'complete' && run.metrics?.length);
  ensure(done.length, 'invalid-input', 'no completed training run');
  const language = Boolean(done[0].base);
  const accuracy = language ? 'token_accuracy' : 'accuracy';
  const setOf = (run) => digest({ partition: 'validation', splitId: run.splitId,
    datasetVersion: run.datasetVersion, classes: run.classes ?? [],
    validation: run.provenance?.dataset.partitions.find(({ partition }) => partition === 'validation')?.sha256 });
  const protocol = {
    schemaVersion: 1, id: language ? 'ufd-training-validation-text' : 'ufd-training-validation',
    version: '1', taskType: language ? 'language-modeling' : 'image-classification',
    stage: 'validation',
    dataset: { id: `ufd-split:${done[0].splitId}`, version: done[0].datasetVersion },
    evaluationSha256: setOf(done[0]),
    metrics: [
      { id: accuracy, unit: 'ratio', required: true },
      ...(language ? [] : [{ id: 'balanced_accuracy', unit: 'ratio' }]),
      { id: 'loss', unit: 'nats' }, { id: 'training_time_s', unit: 's' },
      { id: 'model_size_bytes', unit: 'bytes' },
    ],
  };
  const results = done.map((run) => {
    const last = run.metrics.at(-1);
    const { seed, ...config } = run.config ?? {};
    // Wall time of a resumed run includes the pause, so it is not reported.
    const resumed = run.logs?.some((entry) => entry.message === 'resumed');
    const seconds = (Date.parse(run.finishedAt) - Date.parse(run.createdAt)) / 1000;
    const side = (values) => ({ [accuracy]: values.accuracy, loss: values.loss });
    return {
      id: run.id,
      model: { id: run.engine, version: String(run.engineVersion), framework: run.engine,
        ...(run.base ? { architecture: run.base.architecture, fineTuning: 'lora' } : {}),
        ...(run.pretrained ? { architecture: run.pretrained.architecture } : {}),
        ...((run.base ?? run.pretrained)?.revision ? { baseRevision: (run.base ?? run.pretrained).revision } : {}),
        // Two recipes on different starting weights are two models.
        ...(fingerprint((run.base ?? run.pretrained)?.sha256)
          ? { baseSha256: (run.base ?? run.pretrained).sha256 } : {}) },
      ...(fingerprint(run.artifact?.sha256) ? { artifactSha256: run.artifact.sha256 } : {}),
      config: Object.fromEntries(Object.entries(config)
        // The adapted layers are part of the recipe.
        .map(([k, v]) => [k, k === 'targetModules' && Array.isArray(v) ? moduleSet(v) : v])
        .filter(([, v]) => ['number', 'string', 'boolean'].includes(typeof v))),
      // Library versions can change what the same recipe produces.
      ...(run.runtime ? { conditions: Object.fromEntries(Object.entries(run.runtime)
        .filter(([, v]) => ['number', 'string', 'boolean'].includes(typeof v))) } : {}),
      ...(seed === undefined ? {} : { seed }),
      stage: 'validation',
      protocol: { id: protocol.id, version: protocol.version },
      dataset: { id: `ufd-split:${run.splitId}`, version: run.datasetVersion },
      evaluationSha256: setOf(run),
      // UFD does not record the processor: timings stay qualified by unknown hardware.
      hardware: { device: run.device, ...(run.compute?.providerId
        ? { provider: run.compute.providerId } : {}) },
      sampleCount: last.validation.count,
      ...(last.validation.byClass ? { classes: last.validation.byClass
        .map((c) => ({ name: c.name, support: c.count, correct: c.correct })) } : {}),
      metrics: {
        [accuracy]: metric(last.validation.accuracy, 'ratio'),
        loss: metric(last.validation.loss, 'nats'),
        ...(!resumed && seconds >= 0 ? { training_time_s: metric(seconds, 's') } : {}),
        ...(run.artifact?.bytes ? { model_size_bytes: metric(run.artifact.bytes, 'bytes') } : {}),
      },
      history: run.metrics.map((point) => ({ epoch: point.epoch,
        training: side(point.training), validation: side(point.validation) })),
    };
  });
  return { protocol, results };
}

const blindMetrics = {
  accuracy: ['accuracy', 'ratio'], exactMatch: ['exact_match', 'ratio'],
  macroPrecision: ['precision', 'ratio'], macroRecall: ['recall', 'ratio'], macroF1: ['f1', 'ratio'],
  latencyMeanMs: ['latency_mean_ms', 'ms'], latencyP50Ms: ['latency_p50_ms', 'ms'],
  latencyP95Ms: ['latency_p95_ms', 'ms'], peakRssBytes: ['ram_peak_bytes', 'bytes'],
};

/**
 * Final-test protocol and results from the existing `benchmarks.compare()` report, which has
 * already checked fingerprints. Only its aggregates are read. The result is descriptive only.
 */
export function fromUfdBlindComparison(report) {
  const { dataset, benchmark, results: rows } = report;
  const text = benchmark.domain === 'text-exact-match';
  const names = { ...blindMetrics, ...(text ? { accuracy: ['exact_match', 'ratio'] } : {}) };
  const converted = rows.map((row) => {
    const metrics = {};
    for (const [from, [id, unit]] of Object.entries(names)) {
      const found = row.summary[from];
      if (found?.state === 'measured') metrics[id] = metric(found.value, unit);
    }
    const c = row.conditions;
    return {
      id: row.evaluationId,
      ...(fingerprint(row.model.sha256) ? { artifactSha256: row.model.sha256 } : {}),
      model: { id: row.model.id, version: row.model.sha256, framework: row.model.engine },
      config: Object.fromEntries(Object.entries(row.model.config).filter(([k, v]) =>
        k !== 'seed' && (k === 'targetModules' || ['string', 'number', 'boolean'].includes(typeof v)))),
      ...(row.model.config.seed === null ? {} : { seed: row.model.config.seed }),
      stage: 'final-test',
      protocol: { id: benchmark.id, version: String(benchmark.version) },
      dataset: { id: `ufd-split:${dataset.splitId}`, version: dataset.version },
      evaluationSha256: dataset.referenceSha256,
      hardware: Object.fromEntries(['cpu', 'threads', 'ramBytes', 'platform', 'arch', 'device']
        .filter((key) => c[key] !== null).map((key) => [key, c[key]])),
      sampleCount: dataset.count,
      ...(row.confusionMatrix ? { confusionMatrix: row.confusionMatrix } : {}),
      metrics,
    };
  });
  const used = [...new Map(converted.flatMap((r) =>
    Object.entries(r.metrics).map(([id, m]) => [id, m.unit])))];
  return {
    protocol: {
      schemaVersion: 1, id: benchmark.id, version: String(benchmark.version),
      taskType: benchmark.domain, stage: 'final-test',
      dataset: { id: `ufd-split:${dataset.splitId}`, version: dataset.version },
      evaluationSha256: dataset.referenceSha256,
      metrics: used.map(([id, unit]) => ({ id, unit })),
    },
    results: converted,
  };
}
