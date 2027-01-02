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

const fields = ['providerId', 'engineId', 'runId', 'operationId'];
const bindingFrom = (input) => Object.fromEntries(fields.map((key) => [key, token(input[key], key)]));
const sameBinding = (binding, report) => Boolean(binding && fields.every((key) => binding[key] === report[key]));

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
  const binding = current.state === 'ready' && to === 'running' && event.binding ? bindingFrom(event.binding) : null;
  return { ...record,
    // The declared state only: what a provider observed is never erased by it.
    experiments: record.experiments.map((x) => (x.id === id ? { ...x, state: to } : x)),
    history: [...record.history, { ...stamp(event), experimentId: id, from: current.state, to, ...(binding ? { binding } : {}) }] };
}

/** How many times this experiment was started. Resuming a paused one is not a new attempt. */
export const attemptsOf = (record, id) =>
  record.history.filter((h) => h.experimentId === id && h.from === 'ready' && h.to === 'running').length;

const causalTime = (at) => typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(at) &&
  Number.isFinite(Date.parse(at)) && new Date(at).toISOString() === (at.includes('.') ? at : at.replace('Z', '.000Z'));

export const observedCurrent = (record, experiment) =>
  Boolean(experiment.confirmed?.causal) && experiment.confirmed.attempt === attemptsOf(record, experiment.id) &&
  experiment.observationConflict !== experiment.confirmed.attempt &&
  sameBinding(record.history.findLast((h) => h.experimentId === experiment.id && h.from === 'ready' && h.to === 'running')?.binding, experiment.confirmed);

// Exact duplicate reports are idempotent. Conflicting valid evidence is sticky for the attempt.
function contradictory(a, b) {
  const time = Math.sign(Date.parse(a.at) - Date.parse(b.at));
  if (!time && a.state !== b.state) return true;
  if (a.sequence === null || b.sequence === null) return a.sequence !== b.sequence;
  const order = Math.sign(a.sequence - b.sequence);
  if (!order) return true; // Exact duplicates were removed before this check.
  return Boolean(time && time !== order);
}

export function confirm(record, report) {
  const states = ['running', 'completed', 'failed', 'cancelled', 'unknown'];
  const current = record.experiments.find((x) => x.id === report.experimentId);
  ensure(current && states.includes(report.state), 'invalid-input', 'confirmation');
  const starts = record.history.filter((h) => h.experimentId === current.id && h.from === 'ready' && h.to === 'running');
  const attempt = report.attempt ?? null;
  ensure(attempt === null || Number.isInteger(attempt) && attempt >= 0 && attempt <= starts.length, 'invalid-input', 'attempt');
  const sequence = report.sequence ?? null;
  const observation = { providerId: token(report.providerId, 'providerId'), state: report.state,
    at: sentence(report.at, 'at'), attempt };
  const start = starts[attempt - 1];
  const binding = start?.binding;
  const beforeStart = causalTime(start?.at) && causalTime(report.at) && Date.parse(report.at) < Date.parse(start.at);
  const attributable = attempt === starts.length && sameBinding(binding, report);
  const update = (patch) => ({ ...record, experiments: record.experiments.map((x) => x.id === current.id ? { ...x, ...patch } : x) });
  if (!attributable || !causalTime(report.at) || beforeStart || sequence !== null && !(Number.isSafeInteger(sequence) && sequence >= 0))
    return update({ unattributed: { ...observation, reason: attributable ? 'observation-causality-unverified' : 'observation-identity-unverified' } });
  const evidence = { ...observation, at: new Date(report.at).toISOString(), ...binding, sequence, attributed: true, causal: true };
  const received = current.observations ?? [];
  const key = digest(evidence);
  if (received.some((item) => digest(item) === key)) return record;
  const conflict = current.observationConflict === attempt || received.some((item) => item.attempt === attempt && contradictory(item, evidence));
  const observations = [...received, evidence].sort((a, b) => a.attempt - b.attempt || a.at.localeCompare(b.at) ||
    (a.sequence ?? -1) - (b.sequence ?? -1) || a.state.localeCompare(b.state));
  return update({ observations, observationConflict: conflict ? attempt : null,
    confirmed: conflict ? null : observations.at(-1), ...(conflict ? { unattributed: { reason: 'observation-conflict' } } : {}) });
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
