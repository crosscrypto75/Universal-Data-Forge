import { compare, digest, ensure } from './errors.mjs';
import { candidates, comparability } from './analysis.mjs';
import { runIndicators, THRESHOLDS } from './indicators.mjs';
import { metricRegistry } from './metrics.mjs';
import { LIMITS, loadProtocol, loadResults, RECIPE_NORMALIZATION } from './schema.mjs';
import { acceptance, hardwareCompatibility, promotion, select } from './selection.mjs';
import { welch } from './statistics.mjs';

function thresholds(overrides = {}) {
  for (const [key, value] of Object.entries(overrides))
    ensure(Object.hasOwn(THRESHOLDS, key) && Number.isFinite(value) && value >= 0,
      'invalid-input', `thresholds.${key}`);
  return { ...THRESHOLDS, ...overrides };
}

/**
 * `lockedEvaluationSets` are digests of sealed final-test sets, supplied by the host, so that
 * their results cannot be relabelled as validation results.
 */
export function compareModels({ protocol, results, selection, lockedEvaluationSets = [],
  thresholds: overrides, metricExtensions }) {
  const registry = metricRegistry(metricExtensions);
  const loaded = loadProtocol(protocol, registry);
  const spec = loaded.protocol;
  const runs = loadResults(results, registry);
  const limits = thresholds(overrides);

  const sealed = new Set([...lockedEvaluationSets,
    ...runs.filter((r) => r.stage === 'final-test').map((r) => r.evaluationSha256).filter(Boolean)]);
  if (spec.stage === 'final-test') sealed.add(spec.evaluationSha256);
  ensure(spec.stage === 'final-test' || !sealed.has(spec.evaluationSha256), 'protected-evaluation',
    'a sealed final-test set cannot be used as a development or validation set');
  ensure(runs.every((r) => r.stage === 'final-test' || !sealed.has(r.evaluationSha256)),
    'protected-evaluation', 'a final-test result is labelled as another stage');

  const checked = runs.map((result) => ({ result, check: comparability(result, loaded) }));
  const usable = checked.filter((e) => e.check.status !== 'incompatible');
  const classSets = new Set(usable.map((e) => e.result.confusionMatrix?.classes ??
    e.result.classes?.map((c) => c.name)).filter(Boolean).map((c) => JSON.stringify([...c].sort(compare))));
  ensure(classSets.size <= 1, 'incompatible-classes');
  const counts = new Set(usable.filter((e) => e.result.evaluationSha256)
    .map((e) => e.result.sampleCount).filter((n) => n !== undefined));
  ensure(counts.size <= 1, 'incompatible-sample-count');

  const groups = candidates(usable, spec, registry, LIMITS.candidates);
  const locked = spec.stage === 'final-test';
  const minSeeds = Math.max(2, spec.reproducibility?.minSeeds ?? 3);

  ensure(locked || groups.length * (groups.length - 1) / 2 * spec.metrics.length <= LIMITS.comparisons,
    'report-too-large', 'compare fewer candidates or metrics');
  const pairs = [];
  if (!locked)
    for (let i = 0; i < groups.length; i++)
      for (let j = i + 1; j < groups.length; j++)
        for (const { id } of spec.metrics) {
          const [a, b] = [groups[i], groups[j]];
          const sameMachine = a.hardwareId !== null && a.hardwareId === b.hardwareId;
          const outcome = registry.get(id).hardware && !sameMachine
            ? { verdict: 'incomparable-hardware' }
            : welch(a.metrics[id].perSeed ?? [], b.metrics[id].perSeed ?? [], minSeeds);
          pairs.push({ metric: id, a: a.id, b: b.id,
            qualified: a.qualifications.length + b.qualifications.length > 0, ...outcome });
        }

  const indicators = usable.flatMap((e) => runIndicators(e.result, registry, limits));
  for (const group of groups) {
    for (const [metric, value] of Object.entries(group.metrics)) {
      const stats = value.statistics;
      if (stats?.sd > limits.seedSpread && registry.get(metric).max === 1 && group.distinctSeeds > 1)
        indicators.push({ code: 'seed-instability', kind: 'indicator', candidate: group.id,
          metric, observed: stats.sd, threshold: limits.seedSpread });
    }
    if (group.distinctSeeds < minSeeds)
      indicators.push({ code: 'too-few-seeds', kind: 'indicator', candidate: group.id,
        observed: group.distinctSeeds, threshold: minSeeds });
    for (const { id, required } of spec.metrics)
      if (required && group.metrics[id].state !== 'available')
        indicators.push({ code: 'insufficiently-documented', kind: 'indicator',
          candidate: group.id, metric: id });
  }

  const report = {
    schemaVersion: 1, kind: 'ufd.model-comparison', recipeNormalization: RECIPE_NORMALIZATION,
    protocol: { id: spec.id, version: spec.version, taskType: spec.taskType, stage: spec.stage,
      sha256: loaded.sha256, dataset: spec.dataset, evaluationSha256: spec.evaluationSha256 },
    // Excluded runs appear with their reasons only, never with their values.
    runs: checked.map((e) => ({ id: e.result.id, ...e.check })),
    candidates: groups,
    comparisons: pairs,
    comparisonNote: pairs.length > spec.metrics.length
      ? 'several intervals computed without multiple-comparison correction' : null,
    indicators,
    acceptance: acceptance(groups, spec),
    hardwareCompatibility: hardwareCompatibility(groups, spec),
    promotion: promotion(groups, spec, minSeeds),
    selection: selection ? select(groups, selection, spec, registry) : null,
    finalTest: locked ? 'descriptive only: no pairwise test, ranking or selection' : null,
  };
  return { reportId: digest(report), ...report };
}
