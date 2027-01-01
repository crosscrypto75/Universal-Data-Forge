// What could be done after an interruption. Nothing is restarted.
import { ensure } from './core.mjs';
import { approvedValidation, checkEvidence } from './protection.mjs';
import { attemptsOf, observedCurrent } from './state.mjs';

const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

const matchesAttempt = (result, experiment) => ['providerId', 'engineId', 'runId', 'operationId', 'attempt']
  .every((key) => result?.[key] === experiment.confirmed?.[key]);

function usable(result, experiment, validation, sealed) {
  if (!result || result.fingerprint !== experiment.fingerprint || !hex(result.artifactSha256) ||
    result.artifactVerified !== true) return false;
  try {
    if (!matchesAttempt(result, experiment)) return false;
    checkEvidence(result, validation ? [validation] : [], sealed);
    return true;
  } catch {
    return false;
  }
}

export function resumePlan({ record, plan, results = [], maxAttempts = 2, sealed = [] }) {
  ensure(record.planFingerprint === plan.planFingerprint, 'manifest-changed');
  ensure(!record.frozenCandidates, 'campaign-frozen');
  const byId = new Map(results.map((r) => [r.experimentId, r]));
  const launches = ['pending', 'restart-candidate', 'resume-from-checkpoint'];
  const items = record.experiments.map((experiment) => {
    const result = byId.get(experiment.id);
    const provider = experiment.confirmed?.state;
    const current = observedCurrent(record, experiment);
    const ran = attemptsOf(record, experiment.id) > 0;
    // A launch is only clear if nothing ever ran or was seen, or the latest attempt is seen to be over.
    const clear = !ran && !provider && !experiment.unattributed || current && ['failed', 'cancelled'].includes(provider);
    const item = (action, reason) => ({ id: experiment.id, action, reason,
      declared: experiment.state,
      observed: provider ? { ...experiment.confirmed, current } : experiment.unattributed ?? null,
      reconciliation: clear || action === 'reuse' || action === 'none' && !ran ? 'not-required' : 'required',
      mayLaunch: launches.includes(action) && Boolean(clear) });
    if (['rejected', 'cancelled', 'deferred'].includes(experiment.state))
      return item('none', experiment.state);
    // Whatever was declared, a job the provider still runs must not be launched twice.
    if (provider === 'running' && current) return item('reattach', 'the provider reports it running');
    if (experiment.state === 'completed' || provider === 'completed')
      return provider === 'completed' && current &&
        usable(result, experiment, approvedValidation(plan), sealed)
        ? item('reuse', 'confirmed and verifiable')
        : item('verify', 'completion is not confirmed or its result is not verifiable');
    if (['planned', 'ready'].includes(experiment.state) && !ran && !provider && !experiment.unattributed) return item('pending', 'never started');
    // An observation of an earlier attempt says nothing of the one declared running.
    if (provider === 'unknown' || (!current && (ran || provider || experiment.unattributed)))
      return item('verify', 'the provider state is unknown');
    const attempts = record.history.filter((h) => h.experimentId === experiment.id && h.to === 'running').length;
    if (attempts >= maxAttempts) return item('human-review', 'attempt limit reached');
    return matchesAttempt(result, experiment) && hex(result?.checkpointSha256) ? item('resume-from-checkpoint', 'a checkpoint digest is recorded')
      : item('restart-candidate', 'no usable checkpoint');
  });
  return { campaignId: record.campaignId, autoStart: false, items };
}
