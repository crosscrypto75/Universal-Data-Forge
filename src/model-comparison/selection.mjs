// Multi-criteria view. It informs a choice; it never makes one.
import { compare, ensure } from './errors.mjs';
import { checkBounds } from './schema.mjs';

const ceilings = { maxRamBytes: 'ram_peak_bytes', maxVramBytes: 'vram_peak_bytes',
  maxModelBytes: 'model_size_bytes' };

function rules(selection, protocol, registry) {
  const list = [...(protocol.acceptance ?? []), ...(selection.thresholds ?? []),
    ...Object.entries(protocol.hardware ?? {}).map(([key, max]) => ({ metric: ceilings[key], max }))];
  for (const rule of list) {
    ensure(protocol.metrics.some((m) => m.id === rule.metric), 'invalid-selection',
      `constraint on a metric absent from the protocol: ${rule.metric}`);
    checkBounds(rule, registry.get(rule.metric), 'invalid-selection');
  }
  return list;
}

const ceilingRules = (protocol) => Object.entries(protocol.hardware ?? {})
  .map(([key, max]) => ({ metric: ceilings[key], max }));
const missingRequired = (candidate, protocol) => protocol.metrics
  .filter((m) => m.required && candidate.metrics[m.id].state !== 'available').map((m) => m.id).sort(compare);
const statusOf = ({ violated, undetermined }, no, yes) =>
  violated.length ? no : undetermined.length ? 'undetermined' : yes;

/** Whether the model fits the protocol's hardware ceilings, whatever its scientific quality. */
export const hardwareCompatibility = (all, protocol) => {
  const list = ceilingRules(protocol);
  if (!list.length) return null;
  return all.map((candidate) => {
    // A ceiling on a measure the protocol does not collect cannot be shown to hold.
    const absent = list.filter((r) => !candidate.metrics[r.metric]).map((r) => r.metric);
    const found = constraints(candidate, list.filter((r) => candidate.metrics[r.metric]));
    const undetermined = [...new Set([...found.undetermined, ...absent])].sort(compare);
    return { id: candidate.id, status: statusOf({ ...found, undetermined }, 'incompatible', 'compatible'),
      violated: found.violated, undetermined };
  });
};

/**
 * The protocol's own criteria: scientific quality, reported per candidate without ordering them.
 * A required metric that is missing is never a success.
 */
export const acceptance = (all, protocol) => (protocol.acceptance?.length
  ? all.map((candidate) => {
    const found = constraints(candidate, protocol.acceptance);
    const undetermined = [...new Set([...found.undetermined, ...missingRequired(candidate, protocol)])].sort(compare);
    return { id: candidate.id, status: statusOf({ ...found, undetermined }, 'not-met', 'met'),
      violated: found.violated, undetermined, qualifications: candidate.qualifications };
  })
  : null);

/**
 * What stands between each candidate and a promotion. An empty list is not a decision to promote:
 * it only means this report holds nothing against it.
 */
export const promotion = (all, protocol, minSeeds) => {
  const accepted = acceptance(all, protocol);
  const hardware = hardwareCompatibility(all, protocol);
  return all.map((candidate, i) => {
    const blockers = [
      ...(!accepted ? ['no-acceptance-criteria'] : accepted[i].status === 'met' ? [] : [`acceptance-${accepted[i].status}`]),
      ...(!hardware || hardware[i].status === 'compatible' ? [] : [`hardware-${hardware[i].status}`]),
      ...(missingRequired(candidate, protocol).length ? ['required-metric-missing'] : []),
      ...(candidate.qualifications.length ? ['qualified-results'] : []),
      ...(candidate.unweightable ? ['undocumented-seed'] : []),
      ...(candidate.distinctSeeds < minSeeds ? ['too-few-seeds'] : []),
    ];
    return { id: candidate.id, blockers, blocked: blockers.length > 0 };
  });
};

function constraints(candidate, list) {
  const violated = [];
  const undetermined = [];
  for (const { metric, min, max } of list) {
    const found = candidate.metrics[metric];
    const stats = found.runStatistics;
    // The worst observed run decides.
    if (stats && ((min !== undefined && stats.min < min) || (max !== undefined && stats.max > max)))
      violated.push(metric);
    else if (found.state !== 'available') undetermined.push(metric);
  }
  return { violated: [...new Set(violated)].sort(compare),
    undetermined: [...new Set(undetermined)].sort(compare) };
}

export function select(all, selection, protocol, registry) {
  ensure(protocol.stage !== 'final-test', 'protected-evaluation',
    'final-test results must not drive model or hyperparameter selection');
  const { criteria } = selection;
  ensure(Array.isArray(criteria) && criteria.length && criteria.length <= 16, 'invalid-selection', 'criteria');
  ensure(new Set(criteria.map((c) => c.metric)).size === criteria.length, 'invalid-selection', 'repeated criterion');
  for (const { metric, weight } of criteria)
    ensure(protocol.metrics.some((m) => m.id === metric) && Number.isFinite(weight) && weight > 0,
      'invalid-selection', String(metric));
  const list = rules(selection, protocol, registry);

  const excluded = [];
  const eligible = [];
  for (const candidate of all) {
    const { violated, undetermined } = constraints(candidate, list);
    const missing = criteria.map((c) => c.metric)
      .filter((m) => candidate.metrics[m].state !== 'available');
    const qualified = candidate.qualifications.length && !selection.allowQualified;
    const required = selection.allowIncomplete === true ? [] : missingRequired(candidate, protocol);
    const unweightable = candidate.unweightable;
    if (violated.length || undetermined.length || missing.length || qualified || required.length || unweightable)
      excluded.push({ id: candidate.id,
        ...(violated.length ? { violated } : {}),
        ...(undetermined.length ? { undetermined } : {}),
        ...(missing.length ? { missing } : {}),
        ...(qualified ? { qualifications: candidate.qualifications } : {}),
        ...(required.length ? { missingRequired: required } : {}),
        ...(unweightable ? { undocumentedSeeds: true } : {}) });
    else eligible.push(candidate);
  }

  const warnings = [];
  const hardwareBound = [...criteria.map((c) => c.metric), ...list.map((r) => r.metric)]
    .filter((m) => registry.get(m).hardware);
  const machines = new Set(eligible.map((c) => c.hardwareId));
  if (hardwareBound.length && eligible.length > 1 && (machines.size > 1 || machines.has(null))) {
    ensure(selection.allowDifferentHardware === true, 'incomparable-hardware',
      [...new Set(hardwareBound)].join(', '));
    warnings.push('timing-and-resource-values-come-from-different-or-unknown-hardware');
  }
  if (eligible.some((c) => c.qualifications.length)) warnings.push('includes-qualified-results');
  const incomplete = eligible.some((c) => missingRequired(c, protocol).length);
  if (incomplete) warnings.push('exploratory-incomplete-ranking');
  if (eligible.some((c) => criteria.some((k) => c.metrics[k.metric].sources.includes('estimated'))))
    warnings.push('includes-estimated-values');
  if (eligible.some((c) => c.distinctSeeds < (protocol.reproducibility?.minSeeds ?? 3)))
    warnings.push('ranking-rests-on-few-seeds');

  const total = criteria.reduce((a, c) => a + c.weight, 0);
  const value = (c, metric) => c.metrics[metric].statistics.mean;
  const oriented = (c, metric) =>
    (registry.get(metric).better === 'higher' ? 1 : -1) * value(c, metric);
  const range = Object.fromEntries(criteria.map(({ metric }) => {
    const values = eligible.map((c) => oriented(c, metric));
    return [metric, [Math.min(...values), Math.max(...values)]];
  }));
  const ranking = eligible.map((c) => {
    const normalized = Object.fromEntries(criteria.map(({ metric }) => {
      const [low, high] = range[metric];
      return [metric, high === low ? 1 : (oriented(c, metric) - low) / (high - low)];
    }));
    return { id: c.id, normalized,
      score: criteria.reduce((a, k) => a + k.weight * normalized[k.metric], 0) / total,
      values: Object.fromEntries(criteria.map((k) => [k.metric, value(c, k.metric)])) };
  }).sort((a, b) => b.score - a.score || compare(a.id, b.id));

  const dominates = (a, b) => criteria.every((k) => oriented(a, k.metric) >= oriented(b, k.metric)) &&
    criteria.some((k) => oriented(a, k.metric) > oriented(b, k.metric));
  const front = eligible.filter((c) => !eligible.some((other) => dominates(other, c)));

  const tradeOffs = front.map((c) => ({
    id: c.id,
    bestOn: criteria.map((k) => k.metric)
      .filter((m) => oriented(c, m) === range[m][1] && range[m][0] !== range[m][1]),
    behind: criteria.flatMap(({ metric }) => {
      const leader = eligible.filter((o) => oriented(o, metric) === range[metric][1])
        .map((o) => o.id).sort(compare)[0];
      return oriented(c, metric) === range[metric][1] ? []
        : [{ metric, leader, gap: Math.abs(value(c, metric) - value(eligible.find((o) => o.id === leader), metric)) }];
    }),
  })).sort((a, b) => compare(a.id, b.id));

  return {
    decision: 'requires-human-choice',
    // An exploratory ranking cannot support a promotion.
    exploratory: incomplete || eligible.some((c) => c.qualifications.length > 0),
    normalization: 'min-max over eligible candidates, 1 is best; scores change if the set changes',
    criteria: criteria.map(({ metric, weight }) => ({ metric, weight: weight / total,
      better: registry.get(metric).better })),
    constraints: list, ranking, paretoFront: front.map((c) => c.id).sort(compare),
    tradeOffs, excluded, warnings,
  };
}
