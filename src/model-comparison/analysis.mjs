// Comparability against the protocol, then grouping of seeds into candidates.
import { canonical, compare, digest, ensure } from './errors.mjs';
import { classRecall } from './indicators.mjs';
import { describe, wilson } from './statistics.mjs';

// Reasons that make a result unusable; the others only qualify it.
export function comparability(result, { protocol, sha256, legacySha256 }) {
  const blocking = [];
  const qualifications = [];
  if (result.stage !== protocol.stage) blocking.push('different-stage');
  if (result.protocol.id !== protocol.id || result.protocol.version !== protocol.version ||
    (result.protocol.sha256 && ![sha256, legacySha256].includes(result.protocol.sha256)))
    blocking.push('different-protocol');
  if (result.dataset.id !== protocol.dataset.id ||
    result.dataset.version !== protocol.dataset.version) blocking.push('different-dataset');
  if (result.model.fineTuning !== undefined && result.model.baseSha256 === undefined)
    qualifications.push('unknown-base-model');
  if (!result.evaluationSha256) qualifications.push('unverified-evaluation-set');
  else if (result.evaluationSha256 !== protocol.evaluationSha256)
    blocking.push('different-evaluation-set');
  for (const [key, value] of Object.entries(protocol.conditions ?? {}))
    if (result.conditions?.[key] === undefined) qualifications.push(`unknown-condition:${key}`);
    else if (result.conditions[key] !== value) blocking.push(`different-condition:${key}`);
  for (const [key, value] of Object.entries(protocol.reproducibility?.parameters ?? {}))
    if (result.config?.[key] !== value && result.conditions?.[key] !== value)
      qualifications.push(`reproducibility-parameter:${key}`);
  return {
    status: blocking.length ? 'incompatible' : qualifications.length ? 'qualified' : 'comparable',
    reasons: [...blocking, ...qualifications].sort(compare),
  };
}

// A device name alone does not identify a machine.
export const hardwareId = (hardware) =>
  ['machine', 'cpu', 'gpu'].some((key) => hardware?.[key]) ? digest(hardware) : null;

function derived(result) {
  const rows = classRecall(result);
  if (!rows) return {};
  const recalls = rows.filter((r) => r.recall !== null).map((r) => r.recall);
  const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : undefined);
  const total = rows.reduce((a, r) => a + r.support, 0);
  const matrix = result.confusionMatrix;
  const correct = matrix ? matrix.cells.reduce((a, row, i) => a + row[i], 0)
    : result.classes.reduce((a, c) => a + c.correct, 0);
  const values = { accuracy: total ? correct / total : undefined,
    balanced_accuracy: mean(recalls), recall: mean(recalls) };
  if (matrix) {
    const precision = [];
    const f1 = [];
    rows.forEach((row, i) => {
      const predicted = matrix.cells.reduce((a, line) => a + line[i], 0);
      if (predicted) precision.push(matrix.cells[i][i] / predicted);
      if (predicted + row.support) f1.push(2 * matrix.cells[i][i] / (predicted + row.support));
    });
    values.precision = mean(precision);
    values.f1 = mean(f1);
  }
  return values;
}

/** Usable metric values of one run. A value that contradicts its evidence is dropped, not fixed. */
export function runValues(result, protocol, registry) {
  const values = {};
  const notes = [];
  const evidence = derived(result);
  for (const { id, unit } of protocol.metrics) {
    const reported = result.metrics[id];
    if (reported && reported.unit !== unit) {
      notes.push({ metric: id, note: 'incompatible-unit' });
    } else if (reported && evidence[id] !== undefined &&
      Math.abs(reported.value - evidence[id]) > 1e-6) {
      notes.push({ metric: id, note: 'contradicts-class-evidence' });
    } else if (reported) {
      values[id] = { value: reported.value, source: reported.source ?? 'reported' };
    } else if (evidence[id] !== undefined && registry.get(id).unit === unit) {
      values[id] = { value: evidence[id], source: 'derived' };
    }
  }
  if (values.mse && values.rmse &&
    Math.abs(values.rmse.value ** 2 - values.mse.value) > 1e-6 * Math.max(1, values.mse.value)) {
    notes.push({ metric: 'rmse', note: 'contradicts-mse' });
    delete values.rmse;
    delete values.mse;
  }
  return { values, notes };
}

export function candidates(results, protocol, registry, limit) {
  const groups = new Map();
  for (const entry of results) {
    const { result } = entry;
    // A fine-tuned model of unknown base is never pooled with another: they may not be the same model.
    const unknownBase = result.model.fineTuning !== undefined && result.model.baseSha256 === undefined;
    const key = canonical({ model: result.model, config: result.config ?? {},
      hardware: result.hardware ?? {}, conditions: result.conditions ?? {}, ...(unknownBase ? { run: result.id } : {}) });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  ensure(groups.size <= limit, 'input-too-large', 'candidates');
  return [...groups].map(([key, runs]) => {
    const { model, config, hardware } = runs[0].result;
    const evaluated = runs.map((r) => ({ ...r, ...runValues(r.result, protocol, registry) }));
    const seeds = runs.map((r) => r.result.seed).filter((s) => s !== undefined);
    const metrics = {};
    for (const { id, unit } of protocol.metrics) {
      const having = evaluated.filter((r) => r.values[id]);
      if (!having.length) {
        metrics[id] = { state: 'unavailable', unit, runs: 0, of: runs.length };
        continue;
      }
      const values = having.map((r) => r.values[id].value);
      // Repeated runs of one seed are not independent: every seed weighs the same, however often it was run.
      // A run without a seed may repeat any seed: it adds no observation unless there is no seeded run.
      const bySeed = new Map();
      for (const r of having)
        if (r.result.seed !== undefined)
          bySeed.set(r.result.seed, [...(bySeed.get(r.result.seed) ?? []), r.values[id].value]);
      const average = (list) => list.reduce((a, b) => a + b, 0) / list.length;
      const perSeed = [...bySeed].sort((a, b) => a[0] - b[0]).map(([, list]) => average(list));
      const unseeded = having.filter((r) => r.result.seed === undefined).map((r) => r.values[id].value);
      const observations = perSeed.length ? perSeed : [average(unseeded)];
      const single = having.length === 1 ? having[0].result.sampleCount : undefined;
      metrics[id] = {
        state: having.length === runs.length ? 'available' : 'partial',
        unit, runs: having.length, of: runs.length,
        sources: [...new Set(having.map((r) => r.values[id].source))].sort(compare),
        // `statistics` is over seeds and drives ranking; `runStatistics` traces every run and drives limits.
        statistics: describe(observations), runStatistics: describe(values), perSeed,
        ...(single && ['accuracy', 'exact_match'].includes(id)
          ? { sampleInterval95: wilson(values[0], single) } : {}),
      };
    }
    return {
      id: `${model.id}@${model.version}#${digest(JSON.parse(key)).slice(0, 8)}`,
      model, config: config ?? {}, hardware: hardware ?? {}, hardwareId: hardwareId(hardware),
      runIds: runs.map((r) => r.result.id),
      // Which artifact each result was measured on. Weights differ by seed, so this is not part of the identity.
      artifacts: runs.filter((r) => r.result.artifactSha256)
        .map((r) => ({ runId: r.result.id, sha256: r.result.artifactSha256 })),
      // Runs without a seed beside seeded ones, or disagreeing with each other: no weight can be given.
      unweightable: seeds.length < runs.length && (seeds.length > 0 ||
        new Set(evaluated.map((r) => canonical(r.values))).size > 1),
      distinctSeeds: new Set(seeds).size,
      qualifications: [...new Set(runs.flatMap((r) => r.check.reasons))].sort(compare),
      warnings: [
        ...(seeds.length < runs.length ? ['undocumented-seed'] : []),
        ...(new Set(seeds).size < seeds.length ? ['repeated-seed'] : []),
      ],
      notes: evaluated.flatMap((r) => r.notes.map((n) => ({ runId: r.result.id, ...n }))),
      metrics,
    };
  }).sort((a, b) => compare(a.id, b.id));
}
