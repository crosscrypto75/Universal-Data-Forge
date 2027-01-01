// What could be done after an interruption. Nothing is restarted.
import { ensure } from './core.mjs';
import { checkEvidence } from './protection.mjs';

const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

function usable(result, experiment, splits, sealed) {
  if (!result || result.fingerprint !== experiment.fingerprint || !hex(result.artifactSha256) ||
    result.artifactVerified !== true) return false;
  try {
    checkEvidence(result, splits, sealed);
    return true;
  } catch {
    return false;
  }
}

export function resumePlan({ record, plan, results = [], maxAttempts = 2, sealed = [] }) {
  ensure(record.planFingerprint === plan.planFingerprint, 'manifest-changed');
  ensure(!record.frozenCandidates, 'campaign-frozen');
  const byId = new Map(results.map((r) => [r.experimentId, r]));
  const items = record.experiments.map((experiment) => {
    const result = byId.get(experiment.id);
    const provider = experiment.confirmed?.state;
    const item = (action, reason) => ({ id: experiment.id, action, reason });
    if (['rejected', 'cancelled', 'deferred'].includes(experiment.state))
      return item('none', experiment.state);
    // Whatever was declared, a job the provider still runs must not be launched twice.
    if (provider === 'running') return item('reattach', 'the provider reports it running');
    if (experiment.state === 'completed' || provider === 'completed')
      return provider === 'completed' && usable(result, experiment, plan.splits, sealed)
        ? item('reuse', 'confirmed and verifiable')
        : item('verify', 'completion is not confirmed or its result is not verifiable');
    if (['planned', 'ready'].includes(experiment.state) && !provider) return item('pending', 'never started');
    if (provider === 'unknown' || (!provider && ['running', 'paused'].includes(experiment.state)))
      return item('verify', 'the provider state is unknown');
    const attempts = record.history.filter((h) => h.experimentId === experiment.id && h.to === 'running').length;
    if (attempts >= maxAttempts) return item('human-review', 'attempt limit reached');
    return hex(result?.checkpointSha256) ? item('resume-from-checkpoint', 'a checkpoint digest is recorded')
      : item('restart-candidate', 'no usable checkpoint');
  });
  return { campaignId: record.campaignId, autoStart: false, items };
}
