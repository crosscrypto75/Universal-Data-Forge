import { ensureUnambiguous } from './adapters.mjs';
import { canonical, compare, digest, ensure, LIMITS } from './core.mjs';
import { loadManifest, STRATEGIES } from './manifest.mjs';
import { confirmSplits } from './protection.mjs';
import { loadSpace } from './space.mjs';

function configurations(manifest, space, suggestions) {
  const { strategy } = manifest;
  const rejected = [];
  const accept = (list) => list.flatMap((config, index) => {
    try {
      return [space.check(config)];
    } catch (error) {
      rejected.push({ index, reason: error.message });
      return [];
    }
  });
  let list;
  if (strategy.type === 'grid') list = space.grid();
  else if (strategy.type === 'random') {
    ensure(strategy.seed !== undefined && strategy.samples >= 1 && strategy.samples <= LIMITS.experiments,
      'invalid-input', 'random search needs seed and samples');
    list = space.random(strategy.samples, strategy.seed);
  } else if (strategy.type === 'list') {
    ensure(strategy.configurations, 'invalid-input', 'strategy.configurations');
    list = accept(strategy.configurations);
  } else if (strategy.type === 'one-at-a-time') {
    ensure(strategy.baseline && strategy.vary, 'invalid-input', 'baseline and vary are required');
    const baseline = space.check(strategy.baseline);
    const variants = strategy.vary.flatMap((name) => {
      ensure(space.order.includes(name) && baseline[name] !== undefined, 'invalid-input', 'vary');
      return space.gridValues(name).filter((v) => v !== baseline[name]).map((v) => ({ ...baseline, [name]: v }));
    });
    ensure(variants.length <= LIMITS.combinations, 'search-space-too-large');
    list = [baseline, ...accept(variants)];
  } else {
    ensure(STRATEGIES.prepared.includes(strategy.type) && Array.isArray(suggestions) && suggestions.length,
      'strategy-not-operational', strategy.type);
    ensure(suggestions.length <= LIMITS.experiments, 'too-large', 'suggestions');
    list = accept(suggestions);
  }
  const unique = [...new Map(list.map((c) => [canonical(c), c])).values()];
  return { list: unique, rejected, duplicates: list.length - unique.length };
}

const span = (v) => v && Number.isFinite(v.lower) && Number.isFinite(v.upper) && v.lower >= 0 && v.upper >= v.lower;

// A port's answer is untrusted: anything unreadable counts as unknown, never as zero.
function estimateOf(port, experiment) {
  let raw = {};
  try {
    raw = port?.(structuredClone({ architecture: experiment.architecture, config: experiment.config })) ?? {};
  } catch { /* a failing estimator leaves everything unknown */ }
  const size = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  return {
    verdict: ['compatible-by-estimate', 'compatible-with-conditions', 'unknown', 'insufficient'].includes(raw.verdict)
      ? raw.verdict : 'unknown',
    device: typeof raw.device === 'string' ? raw.device : null,
    ...(raw.inventoryId ? { inventoryId: raw.inventoryId } : {}),
    ...(raw.memory ? { memory: raw.memory } : {}),
    ...(raw.limits ? { limits: structuredClone(raw.limits) } : {}),
    ...(Array.isArray(raw.conditions) ? { conditions: raw.conditions.filter((v) => typeof v === 'string') } : {}),
    ...(Array.isArray(raw.missingInformation) ? { missingInformation: raw.missingInformation.filter((v) => typeof v === 'string') } : {}),
    ramBytes: size(raw.ramBytes), vramBytes: size(raw.vramBytes), storageBytes: size(raw.storageBytes),
    seconds: span(raw.seconds) ? { lower: raw.seconds.lower, upper: raw.seconds.upper } : null,
    cost: span(raw.cost) && typeof raw.cost.currency === 'string'
      ? { lower: raw.cost.lower, upper: raw.cost.upper, currency: raw.cost.currency } : null,
  };
}

function limitsBroken(estimate, { hardware, budgets }, margin) {
  const broken = [];
  const over = (value, limit) => value !== null && limit !== undefined && value * (1 + margin) > limit;
  if (estimate.verdict === 'insufficient') broken.push('insufficient-resources');
  if (estimate.device && !hardware.devices.includes(estimate.device)) broken.push('device-not-allowed');
  if (over(estimate.ramBytes === null ? null : estimate.ramBytes * budgets.maxConcurrent, hardware.maxRamBytes))
    broken.push('ram');
  if (over(estimate.vramBytes === null ? null : estimate.vramBytes * budgets.maxConcurrent, hardware.maxVramBytes))
    broken.push('vram');
  if (over(estimate.storageBytes, hardware.storageBytes)) broken.push('storage');
  if (over(estimate.seconds?.upper ?? null, budgets.maxExperimentSeconds)) broken.push('experiment-duration');
  if (estimate.cost && estimate.cost.currency !== budgets.maxCost.currency) broken.push('cost-currency');
  return broken;
}

function uncertainties(estimate, hardware) {
  const list = [];
  if (estimate.verdict !== 'compatible-by-estimate') list.push(`resources-${estimate.verdict}`);
  for (const key of ['ramBytes', 'storageBytes', 'seconds', 'cost', 'device'])
    if (estimate[key] === null) list.push(`unknown-${key}`);
  if (hardware.maxVramBytes !== undefined && estimate.vramBytes === null) list.push('unknown-vramBytes');
  return list;
}

function governance(manifest, ports) {
  const blockers = [];
  const pending = [];
  for (const { id, version } of manifest.datasets) {
    const rights = ports.rights?.({ id, version }, 'training')?.decision ?? 'unknown';
    const quality = ports.quality?.({ id, version })?.status ?? 'unknown';
    if (rights === 'denied') blockers.push(`rights-denied:${id}`);
    else if (rights !== 'allowed') pending.push(`rights-unconfirmed:${id}`);
    if (quality === 'failed') blockers.push(`quality-failed:${id}`);
    else if (quality !== 'passed') pending.push(`quality-unconfirmed:${id}`);
  }
  ensure(!blockers.length, 'dataset-not-usable', blockers.join(', '));
  return pending;
}

/**
 * Builds a plan. `ports` are optional read-only functions: estimate, rights, quality. `previous`
 * lists fingerprints already run, which are not scheduled again.
 */
export function configurationContext(manifest, splits) {
  // What must be identical for two experiments to be the same experiment.
  return { taskType: manifest.taskType, protocolVersion: manifest.protocolVersion,
    ...(manifest.referenceModels?.length ? { referenceModels: [...manifest.referenceModels].sort((a, b) => compare(a.id, b.id)) } : {}),
    ...(manifest.validationSplitId ? { validationSplitId: manifest.validationSplitId } : {}),
    datasets: [...manifest.datasets].sort((a, b) => compare(a.id, b.id)),
    splits: splits.map((s) => [s.role, s.digest]).sort() };
}

export function planCampaign({ manifest: input, splitAuthority, ports = {}, suggestions, previous = [], sealed = [] }) {
  const { manifest, fingerprint } = loadManifest(input);
  const splits = confirmSplits(manifest, splitAuthority, sealed);
  const space = loadSpace(manifest.space, manifest.forbidden);
  ensureUnambiguous(space.order);
  const pending = governance(manifest, ports);
  const generated = configurations(manifest, space, suggestions);
  const total = generated.list.length * manifest.architectures.length * manifest.seeds.length;
  ensure(total <= LIMITS.combinations, 'search-space-too-large', `${total} experiments`);

  const context = configurationContext(manifest, splits);
  const done = new Set(previous);
  const margin = manifest.budgets.safetyMargin ?? 0.15;
  const experiments = [];
  // Every configuration gets its first seed before any gets a second one.
  for (const seed of manifest.seeds)
    for (const config of generated.list)
      for (const architecture of manifest.architectures) {
        const configFingerprint = digest({ ...context, architecture, config });
        const own = digest({ configFingerprint, seed });
        const experiment = { id: `exp-${own.slice(0, 16)}`, fingerprint: own, configFingerprint,
          architecture, config, seed };
        experiment.estimate = estimateOf(ports.estimate, experiment);
        experiments.push(experiment);
      }

  const used = { count: 0, seconds: 0, longest: 0, cost: 0, storage: 0, unknownSeconds: 0, unknownCost: 0 };
  const { budgets, hardware } = manifest;
  for (const experiment of experiments) {
    const e = experiment.estimate;
    experiment.uncertainties = [...new Set([...uncertainties(e, hardware),
      ...(e.conditions ?? []).map((condition) => 'device-condition:' + condition),
      ...(e.missingInformation ?? []).map((item) => 'inventory-unknown:' + item)])];
    const broken = limitsBroken(e, manifest, margin);
    if (done.has(experiment.fingerprint)) {
      Object.assign(experiment, { state: 'deferred', reasons: ['already-run'] });
      continue;
    }
    if (broken.length) {
      Object.assign(experiment, { state: 'rejected', reasons: broken });
      continue;
    }
    const seconds = (e.seconds?.upper ?? 0) * (1 + margin);
    const longest = Math.max(used.longest, seconds);
    const reasons = [];
    if (used.count + 1 > budgets.maxExperiments) reasons.push('experiment-budget');
    // Greedy upper bound of the elapsed time with parallel workers.
    if ((used.seconds + seconds) / budgets.maxConcurrent +
      (budgets.maxConcurrent > 1 ? longest : 0) > budgets.maxCampaignSeconds) reasons.push('campaign-duration');
    if (used.cost + (e.cost?.upper ?? 0) * (1 + margin) > budgets.maxCost.amount) reasons.push('cost-budget');
    if (used.storage + (e.storageBytes ?? 0) * (1 + margin) > hardware.storageBytes) reasons.push('storage-budget');
    if (reasons.length) {
      Object.assign(experiment, { state: 'deferred', reasons });
      continue;
    }
    Object.assign(experiment, { state: 'planned', reasons: [] });
    used.count++;
    used.seconds += seconds;
    used.longest = longest;
    used.cost += (e.cost?.upper ?? 0) * (1 + margin);
    used.storage += (e.storageBytes ?? 0) * (1 + margin);
    if (!e.seconds) used.unknownSeconds++;
    if (!e.cost) used.unknownCost++;
  }

  const planned = experiments.filter((x) => x.state === 'planned');
  const approvals = [...new Set([...pending, ...planned.flatMap((x) => x.uncertainties)])].sort(compare);
  const plan = {
    schemaVersion: 1, kind: 'ufd.experiment-plan', campaignId: manifest.id, manifestFingerprint: fingerprint,
    strategy: { type: manifest.strategy.type,
      operational: STRATEGIES.operational.includes(manifest.strategy.type) },
    splits, ...(manifest.validationSplitId ? { validationSplitId: manifest.validationSplitId } : {}), experiments,
    rejectedConfigurations: generated.rejected, duplicatesRemoved: generated.duplicates,
    budget: {
      planned: used.count,
      deferred: experiments.filter((x) => x.state === 'deferred').length,
      rejected: experiments.filter((x) => x.state === 'rejected').length,
      knownSecondsUpper: used.seconds, experimentsWithUnknownDuration: used.unknownSeconds,
      knownCostUpper: used.cost, experimentsWithUnknownCost: used.unknownCost,
      currency: budgets.maxCost.currency,
    },
    approvalRequired: approvals,
    notice: 'A plan reserves, spends and starts nothing. Budgets must be enforced at execution.',
  };
  return { planFingerprint: digest(plan), ...plan };
}
