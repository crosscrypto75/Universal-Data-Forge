// Validates what the experiment planner (UFD-010) produced. Its code is not needed, only its output.
import { canonical, digest, ensure, hex } from './core.mjs';

const without = (value) => JSON.parse(JSON.stringify(value, (key, v) => (v === null ? undefined : v)));

export function checkPlan(manifestInput, planInput) {
  ensure(manifestInput && planInput, 'invalid-plan', 'manifest and plan are required');
  ensure(canonical(manifestInput).length + canonical(planInput).length <= 8 * 1024 ** 2, 'too-large');
  const manifest = without(manifestInput);
  const plan = structuredClone(planInput);
  const { planFingerprint, ...body } = plan;
  ensure(plan.schemaVersion === 1 && plan.kind === 'ufd.experiment-plan', 'invalid-plan', 'kind');
  ensure(planFingerprint === digest(body), 'invalid-plan', 'plan fingerprint');
  ensure(plan.manifestFingerprint === digest(manifest) && plan.campaignId === manifest.id,
    'invalid-plan', 'plan belongs to another manifest');
  ensure(Array.isArray(plan.experiments) && plan.experiments.length >= 1 &&
    plan.experiments.length <= 10_000, 'invalid-plan', 'experiments');
  const splits = plan.splits ?? [];
  ensure(splits.some((s) => s.role === 'train') && splits.some((s) => s.role === 'validation') &&
    splits.every((s) => ['train', 'validation'].includes(s.role) && hex(s.digest)),
  'protected-evaluation', 'a plan may only use train and validation splits');
  ensure(splits.filter((s) => s.role === 'validation').length === 1, 'invalid-plan',
    'exactly one validation split: evidence and comparison are bound to it');
  const budgets = manifest.budgets;
  ensure(budgets && ['maxExperiments', 'maxExperimentSeconds', 'maxCampaignSeconds', 'maxConcurrent']
    .every((key) => budgets[key] > 0) && budgets.maxCost?.amount >= 0, 'invalid-plan', 'budgets');

  // Recomputed so that a setting cannot be changed while keeping the approved identifier.
  const context = { taskType: manifest.taskType, protocolVersion: manifest.protocolVersion,
    datasets: [...manifest.datasets].sort((a, b) => (a.id < b.id ? -1 : 1)),
    splits: splits.map((s) => [s.role, s.digest]).sort() };
  const seen = new Set();
  for (const x of plan.experiments) {
    const config = digest({ ...context, architecture: x.architecture, config: x.config });
    const own = digest({ configFingerprint: config, seed: x.seed });
    ensure(x.configFingerprint === config && x.fingerprint === own && x.id === `exp-${own.slice(0, 16)}`,
      'invalid-plan', `experiment ${x.id} does not match its fingerprint`);
    ensure(!seen.has(x.id), 'invalid-plan', 'repeated experiment');
    ensure(['planned', 'deferred', 'rejected'].includes(x.state), 'invalid-plan', 'experiment state');
    seen.add(x.id);
  }
  return { manifest, plan };
}
