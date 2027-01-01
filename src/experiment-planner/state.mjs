// Logical states. "declared" is what the orchestrator says; "confirmed" comes from a compute provider.
import { digest, ensure, sentence, token } from './core.mjs';

export const CAMPAIGN = Object.freeze({
  draft: ['planned', 'cancelled'],
  planned: ['awaiting-approval', 'ready', 'cancelled'],
  'awaiting-approval': ['ready', 'cancelled'],
  ready: ['running', 'cancelled'],
  running: ['paused', 'interrupted', 'completed', 'failed', 'cancelled'],
  paused: ['running', 'interrupted', 'cancelled'],
  interrupted: ['awaiting-approval', 'ready', 'failed', 'cancelled'],
  completed: [], failed: [], cancelled: [],
});
export const EXPERIMENT = Object.freeze({
  // A deferred experiment only returns through a new plan, so a budget cannot be sidestepped.
  planned: ['ready', 'cancelled'], deferred: ['cancelled'], rejected: [],
  ready: ['running', 'cancelled'],
  running: ['paused', 'interrupted', 'completed', 'failed', 'cancelled'],
  paused: ['running', 'interrupted', 'cancelled'],
  interrupted: ['ready', 'failed', 'cancelled'],
  completed: [], failed: ['ready', 'cancelled'], cancelled: [],
});

export function createCampaign(plan) {
  return { campaignId: plan.campaignId, manifestFingerprint: plan.manifestFingerprint,
    planFingerprint: plan.planFingerprint, state: 'draft', approvalRequired: plan.approvalRequired,
    experiments: plan.experiments.map((x) => ({ id: x.id, fingerprint: x.fingerprint,
      configFingerprint: x.configFingerprint, seed: x.seed, state: x.state, reasons: [...(x.reasons ?? [])],
      confirmed: null })),
    frozenCandidates: null, history: [] };
}

const stamp = ({ at, actor }) => ({ at: sentence(at, 'at'), actor: token(actor, 'actor') });

/** Pure: returns a new record. The host authenticates the actor; this module cannot. */
export function transition(record, to, event) {
  ensure(Object.hasOwn(CAMPAIGN, record.state) && CAMPAIGN[record.state].includes(to),
    'invalid-transition', `${record.state} -> ${to}`);
  const pending = record.approvalRequired;
  if (to === 'ready') {
    // Every open item must be approved by name; a blanket "approved" is not enough.
    const approved = new Set(event.approves ?? []);
    ensure(pending.every((item) => approved.has(item)), 'approval-required', pending.join(', '));
  }
  if (to === 'completed')
    ensure(!record.experiments.some((x) => ['planned', 'ready', 'running', 'paused', 'interrupted'].includes(x.state)),
      'invalid-transition', 'experiments are still open');
  return { ...record, state: to,
    history: [...record.history, { ...stamp(event), from: record.state, to,
      ...(event.approves ? { approves: [...event.approves] } : {}) }] };
}

export function transitionExperiment(record, id, to, event) {
  const current = record.experiments.find((x) => x.id === id);
  ensure(current, 'invalid-input', 'unknown experiment');
  ensure(Object.hasOwn(EXPERIMENT, current.state) && EXPERIMENT[current.state].includes(to),
    'invalid-transition', `${current.state} -> ${to}`);
  ensure(to !== 'running' || record.state === 'running', 'invalid-transition', 'campaign is not running');
  return { ...record,
    // The declared state only: what a provider observed is never erased by it.
    experiments: record.experiments.map((x) => (x.id === id ? { ...x, state: to } : x)),
    history: [...record.history, { ...stamp(event), experimentId: id, from: current.state, to }] };
}

/** How many times this experiment was started. Resuming a paused one is not a new attempt. */
export const attemptsOf = (record, id) =>
  record.history.filter((h) => h.experimentId === id && h.from === 'ready' && h.to === 'running').length;

/** Whether the last observation is about the latest attempt rather than an earlier one. */
export const observedCurrent = (record, experiment) =>
  Boolean(experiment.confirmed) && (experiment.confirmed.attempt ?? 0) >= attemptsOf(record, experiment.id);

/**
 * A provider's report is recorded beside the declared state, never over it. It is about the latest
 * attempt unless `report.attempt` says otherwise; a report about an older attempt than the one already
 * observed is ignored.
 */
export function confirm(record, report) {
  const states = ['running', 'completed', 'failed', 'cancelled', 'unknown'];
  ensure(record.experiments.some((x) => x.id === report.experimentId) && states.includes(report.state),
    'invalid-input', 'confirmation');
  const latest = attemptsOf(record, report.experimentId);
  const attempt = report.attempt ?? latest;
  ensure(Number.isInteger(attempt) && attempt >= 0 && attempt <= latest, 'invalid-input', 'attempt');
  const previous = record.experiments.find((x) => x.id === report.experimentId).confirmed;
  if (previous && (previous.attempt ?? 0) > attempt) return record;
  const confirmed = { providerId: token(report.providerId, 'providerId'), state: report.state,
    at: sentence(report.at, 'at'), attempt };
  return { ...record, experiments: record.experiments.map((x) =>
    (x.id === report.experimentId ? { ...x, confirmed } : x)) };
}

/**
 * What a campaign actually did. `completed` only means that nothing is left open: it says nothing of
 * success, and no outcome says that a model is good.
 */
export function campaignOutcome(record) {
  const count = (test) => record.experiments.filter(test).length;
  const done = (x) => x.state === 'completed';
  const succeeded = (x) => x.confirmed?.state === 'completed' && observedCurrent(record, x);
  const reused = (x) => x.state === 'deferred' && (x.reasons ?? []).includes('already-run');
  const counts = {
    total: record.experiments.length,
    completed: count(done),
    confirmed: count((x) => done(x) && succeeded(x)),
    reused: count(reused),
    deferred: count((x) => x.state === 'deferred' && !reused(x)),
    rejected: count((x) => x.state === 'rejected'),
    failed: count((x) => x.state === 'failed'),
    cancelled: count((x) => x.state === 'cancelled'),
  };
  // A reused experiment was run before; this record holds no evidence of how it ended.
  const outcome = record.state !== 'completed' ? 'not-completed'
    : !counts.completed ? (counts.failed || counts.cancelled ? 'no-success' : 'nothing-run')
      : counts.confirmed < counts.completed ? 'unconfirmed'
        : counts.confirmed === counts.total ? 'all-confirmed'
          : counts.confirmed + counts.reused === counts.total ? 'confirmed-with-unverified-reuse' : 'partial';
  return { state: record.state, outcome, counts };
}

/** Fixes the candidates before any final evaluation. Nothing may be added afterwards. */
export function freezeCandidates(record, configFingerprints, event) {
  ensure(record.state === 'completed' && !record.frozenCandidates, 'invalid-transition',
    'freeze once, after completion');
  ensure(configFingerprints.length && configFingerprints.every((f) =>
    record.experiments.some((x) => x.configFingerprint === f && x.state === 'completed' &&
      x.confirmed?.state === 'completed' && observedCurrent(record, x))), 'invalid-input',
    'candidates must be confirmed completions');
  const candidates = [...new Set(configFingerprints)].sort();
  return { ...record, frozenCandidates: { candidates, sha256: digest(candidates), ...stamp(event) } };
}
