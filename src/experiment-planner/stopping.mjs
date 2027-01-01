// Recommendations from declared results. Nothing is stopped here.
import { compare, ensure } from './core.mjs';
import { loadManifest } from './manifest.mjs';
import { approvedValidation, checkEvidence } from './protection.mjs';

const order = ['continue', 'human-review', 'stop'];
const strongest = (list) => list.reduce((a, r) => (order.indexOf(r.recommendation) > order.indexOf(a)
  ? r.recommendation : a), 'continue');

function checkResult(result, ids) {
  ensure(result && ids.has(result.experimentId), 'invalid-input', 'result of an unknown experiment');
  ensure(Array.isArray(result.epochs ?? []) && (result.epochs?.length ?? 0) <= 10_000, 'too-large', 'epochs');
  for (const point of result.epochs ?? [])
    ensure(Number.isInteger(point.epoch) && Object.values(point.metrics ?? {}).every(Number.isFinite),
      'invalid-number', 'epochs');
  for (const key of ['elapsedSeconds', 'cost'])
    ensure(result[key] === undefined || (Number.isFinite(result[key]) && result[key] >= 0), 'invalid-number', key);
}

function forExperiment(rule, result, directions) {
  const series = [...(result.epochs ?? [])].sort((a, b) => a.epoch - b.epoch);
  const say = (recommendation, reason) => ({ recommendation, rule: rule.type, reason,
    experimentId: result.experimentId });
  if (rule.type === 'max-epochs')
    return (series.at(-1)?.epoch ?? 0) >= rule.value ? say('stop', 'epoch limit reached') : null;
  if (rule.type === 'max-duration')
    return result.elapsedSeconds === undefined ? say('human-review', 'elapsed time unknown')
      : result.elapsedSeconds >= rule.seconds ? say('stop', 'duration limit reached') : null;
  if (rule.type === 'insufficient-resources')
    return ['out-of-memory', 'out-of-storage'].includes(result.failure) ? say('stop', result.failure) : null;
  if (!rule.metric) return null;
  const sign = directions.get(rule.metric) === 'higher' ? 1 : -1;
  const values = series.map((p) => p.metrics?.[rule.metric]);
  if (!values.length || values.some((v) => v === undefined))
    return result.status === 'failed' ? null : say('human-review', `missing ${rule.metric}`);
  const scores = values.map((v) => v * sign);
  if (rule.type === 'target-reached')
    return Math.max(...scores) >= rule.value * sign ? say('stop', 'target reached') : null;
  if (rule.type === 'validation-degradation')
    return Math.max(...scores) - scores.at(-1) > rule.tolerance ? say('stop', 'validation degraded') : null;
  // no-improvement: no epoch in the last `patience` beat the earlier best by more than minDelta.
  if (rule.patience < 1 || scores.length <= rule.patience) return null;
  const before = Math.max(...scores.slice(0, -rule.patience));
  return Math.max(...scores.slice(-rule.patience)) <= before + (rule.minDelta ?? 0)
    ? say('stop', 'no improvement') : null;
}

export function evaluateStopping({ manifest: input, plan, results, sealed = [] }) {
  const { manifest, fingerprint } = loadManifest(input);
  ensure(plan.manifestFingerprint === fingerprint, 'manifest-changed');
  ensure(Array.isArray(results) && results.length <= 500, 'too-large', 'results');
  const ids = new Set(plan.experiments.map((x) => x.id));
  ensure(new Set(results.map((r) => r?.experimentId)).size === results.length, 'invalid-input', 'one result each');
  const validation = approvedValidation(plan);
  for (const result of results) {
    checkResult(result, ids);
    // A failure without metrics carries no evaluation evidence.
    if (result.epochs?.length) {
      ensure(validation, 'ambiguous-validation', 'stopping rules require one approved validation');
      checkEvidence(result, [validation], sealed);
      ensure(result.epochs.every((point) => Object.keys(point.metrics ?? {}).every((metric) =>
        manifest.metrics.some((declared) => declared.id === metric && declared.stage === result.stage))),
      'protected-evaluation', 'an observed metric has a different approved stage');
    }
    else ensure(result.stage !== 'final-test', 'protected-evaluation');
  }
  const directions = new Map(manifest.metrics.map((m) => [m.id, m.direction]));
  const sorted = [...results].sort((a, b) => compare(a.experimentId, b.experimentId));
  const reasons = [];
  for (const rule of manifest.stopping ?? []) {
    if (rule.type === 'repeated-failure') {
      const failed = sorted.filter((r) => r.status === 'failed').length;
      if (failed >= rule.count) reasons.push({ recommendation: 'human-review', rule: rule.type,
        reason: `${failed} failed experiments` });
    } else if (rule.type === 'budget-exceeded') {
      const total = (key) => sorted.reduce((a, r) => a + (r[key] ?? 0), 0);
      const { budgets } = manifest;
      if (total('cost') > budgets.maxCost.amount)
        reasons.push({ recommendation: 'stop', rule: rule.type, reason: 'cost budget exceeded' });
      else if (sorted.some((r) => r.cost === undefined))
        reasons.push({ recommendation: 'human-review', rule: rule.type, reason: 'spend is unknown' });
      // Summed compute time over the workers is a lower bound of the elapsed time.
      if (total('elapsedSeconds') / budgets.maxConcurrent > budgets.maxCampaignSeconds)
        reasons.push({ recommendation: 'stop', rule: rule.type, reason: 'time budget exceeded' });
      else if (sorted.some((r) => r.elapsedSeconds === undefined))
        reasons.push({ recommendation: 'human-review', rule: rule.type, reason: 'elapsed time unknown' });
    } else for (const result of sorted) {
      const found = forExperiment(rule, result, directions);
      if (found) reasons.push(found);
    }
  }
  const experiments = sorted.map((r) => ({ experimentId: r.experimentId,
    recommendation: strongest(reasons.filter((x) => x.experimentId === r.experimentId)) }));
  return { campaign: strongest(reasons.filter((x) => !x.experimentId)), experiments, reasons, applied: false };
}
