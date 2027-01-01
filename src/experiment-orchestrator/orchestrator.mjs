// Supervises experiments. Training itself is done by the engine behind the adapter.
import { randomUUID } from 'node:crypto';
import { canonical, compare, digest, ensure, hex, known } from './core.mjs';
import { checkPlan } from './contract.mjs';
import { ACTIVE, CAMPAIGN, EXPERIMENT, move, OPEN } from './machines.mjs';
import { elapsedSeconds, limitsOf, overruns, reserve, unknowns, usage } from './budget.mjs';
import { evaluationApi } from './evaluation.mjs';

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

export function createOrchestrator({ store, engine, authority, capacity = async () => ({}),
  ports = {}, clock = Date.now }) {
  ensure(store && engine?.capabilities && typeof engine.submit === 'function' &&
    typeof engine.status === 'function', 'invalid-engine');
  const owner = randomUUID();
  const inFlight = new Set();
  let ticking = Promise.resolve();

  const log = (campaign) => (entry) => {
    campaign.events.push({ seq: ++campaign.sequence, at: new Date(clock()).toISOString(), ...entry });
    if (campaign.events.length > 5000) campaign.events.splice(0, campaign.events.length - 5000);
  };
  const find = (state, id) => {
    ensure(Object.hasOwn(state.campaigns, id), 'unknown-campaign', String(id));
    return state.campaigns[id];
  };
  const item = (campaign, id) => {
    ensure(Object.hasOwn(campaign.experiments, id), 'unknown-experiment', String(id));
    return campaign.experiments[id];
  };
  // Campaign time runs while the campaign runs, and also while anything of it may still be computing.
  const tickClock = (c) => {
    const runs = ['running', 'cancelling'].includes(c.status) ||
      Object.values(c.experiments).some((x) => ACTIVE.includes(x.state));
    if (runs) c.activeSince ??= clock();
    else if (c.activeSince) {
      c.activeMs += clock() - c.activeSince;
      c.activeSince = null;
    }
  };
  /** Every change of a campaign is one atomic transaction. */
  const change = (id, work) => store.transaction((state) => {
    const campaign = find(state, id);
    const result = work(campaign, state);
    tickClock(campaign);
    return result;
  });
  const setCampaign = (c, to, detail) => {
    const record = { id: c.id, state: c.status };
    move(CAMPAIGN, record, to, log(c), detail);
    c.status = record.state;
  };
  const set = (c, x, to, detail) => move(EXPERIMENT, x, to, log(c), detail);

  async function permit(action, actor) {
    ensure(typeof actor === 'string' && actor.length > 0 && actor.length <= 120, 'not-authorised', 'actor');
    // The host decides who may do what. Without it, nothing privileged is possible.
    ensure(await authority?.authorize?.(action, actor) === true, 'not-authorised', action);
  }

  async function checkSplits(plan, manifest) {
    ensure(typeof authority?.split === 'function', 'protected-evaluation', 'no split authority');
    for (const split of plan.splits) {
      const found = await authority.split(split.id, split.role);
      const version = manifest.datasets.find((d) => d.id === split.datasetId)?.version;
      ensure(found && found.role === split.role && found.locked === true &&
        found.digest === split.digest && found.datasetVersion === version,
      'protected-evaluation', `split ${split.id} (${split.role}) is not confirmed`);
    }
  }

  const requires = (c) => [...new Set([...unknowns(c),
    ...(engine.capabilities.telemetry?.cost === false ? ['unmetered-cost'] : [])])].sort(compare);
  // Covers the content, not only the declared fingerprints.
  const approvalDigest = (c) => digest({ plan: c.plan, manifest: c.manifest, policy: c.policy,
    engine: engine.id, ...(engine.binding ? { version: engine.version, binding: engine.binding } : {}),
    requires: requires(c), experiments: Object.values(c.experiments)
      .map((x) => [x.id, x.config, x.seed, x.estimate, x.priority, x.dependsOn]) });

  function records(plan, previous = {}) {
    return Object.fromEntries(plan.experiments.map((x, order) => {
      const before = previous[x.id];
      const estimate = ports.estimate?.({ architecture: x.architecture, config: x.config }) ?? x.estimate;
      const fresh = { id: x.id, order, priority: 0, dependsOn: [], fingerprint: x.fingerprint,
        configFingerprint: x.configFingerprint, architecture: x.architecture, config: x.config,
        seed: x.seed, estimate, state: x.state === 'planned' ? 'pending' : 'excluded',
        reasons: x.reasons, attempts: [], reservation: null, runId: null, epochs: [] };
      // Work already done stays done when a plan is replaced.
      return [x.id, before?.attempts.length ? { ...before, order, estimate } : fresh];
    }));
  }

  function applyPolicy(experiments, policy, budgets) {
    // A policy can only tighten what the manifest sets; raising a budget is an amendment.
    for (const [key, value] of Object.entries(policy.limits ?? {}))
      ensure(['maxExperiments', 'maxExperimentSeconds', 'maxCampaignSeconds', 'maxConcurrent', 'maxCpuHours',
        'maxGpuHours'].includes(key) && known(value) && (budgets[key] === undefined || value <= budgets[key]),
      'invalid-policy', `limit ${key}`);
    for (const [id, value] of Object.entries(policy.priorities ?? {})) {
      ensure(experiments[id] && Number.isFinite(value), 'invalid-policy', 'priorities');
      experiments[id].priority = value;
    }
    for (const [id, list] of Object.entries(policy.dependencies ?? {})) {
      ensure(experiments[id] && Array.isArray(list) && list.every((d) => experiments[d] && d !== id),
        'invalid-policy', 'dependencies');
      experiments[id].dependsOn = [...list];
    }
    const visiting = new Set();
    const done = new Set();
    const visit = (id) => {
      if (done.has(id)) return;
      ensure(!visiting.has(id), 'invalid-policy', 'circular dependencies');
      visiting.add(id);
      experiments[id].dependsOn.forEach(visit);
      done.add(id);
    };
    Object.keys(experiments).forEach(visit);
  }

  async function register({ manifest: m, plan: p, policy = {} }) {
    const { manifest, plan } = checkPlan(m, p);
    await checkSplits(plan, manifest);
    return store.transaction((state) => {
      ensure(!Object.hasOwn(state.campaigns, manifest.id), 'campaign-exists', manifest.id);
      const campaign = { id: manifest.id, status: 'registered', manifest, plan,
        policy: structuredClone(policy), experiments: records(plan), approval: null, amendments: [],
        blocks: [], events: [], sequence: 0, activeMs: 0, activeSince: null, frozen: null,
        finalGrant: null, approvedModels: [] };
      applyPolicy(campaign.experiments, campaign.policy, manifest.budgets);
      log(campaign)({ type: 'registered', planFingerprint: plan.planFingerprint });
      state.campaigns[campaign.id] = campaign;
      ensure(!store.maxBytes || Buffer.byteLength(JSON.stringify(state)) <= 0.9 * store.maxBytes, 'store-full');
      return campaign.id;
    });
  }

  async function requirements(id) {
    const c = find(await store.read(), id);
    return { acknowledge: requires(c), approvalDigest: approvalDigest(c) };
  }

  async function approve(id, { actor, approvalDigest: given, acknowledges = [] }) {
    await permit('approve', actor);
    return change(id, (c) => {
      ensure(c.status === 'registered', 'invalid-transition', `${c.status} -> approved`);
      ensure(given === approvalDigest(c), 'approval-stale', 'the campaign changed since it was reviewed');
      const missing = requires(c).filter((name) => !acknowledges.includes(name));
      // Capacity may be unknown only at launch time, so it may be acknowledged in advance.
      ensure(!missing.length, 'approval-required', missing.join(', '));
      c.approval = { actor, digest: given, acknowledges: [...acknowledges], at: new Date(clock()).toISOString() };
      setCampaign(c, 'approved', { actor });
    });
  }

  /** A substantially changed plan loses its approval. */
  async function replacePlan(id, { manifest: m, plan: p, policy, actor }) {
    await permit('replace-plan', actor);
    const { manifest, plan } = checkPlan(m, p);
    await checkSplits(plan, manifest);
    return change(id, (c, state) => {
      ensure(manifest.id === c.id && !c.frozen, 'invalid-transition', 'campaign is frozen or differs');
      ensure(!Object.values(c.experiments).some((x) => ACTIVE.includes(x.state)),
        'experiments-active', 'stop or suspend them first');
      ensure(Object.values(c.experiments).every((x) => !x.attempts.length ||
        plan.experiments.some((n) => n.id === x.id)), 'invalid-plan', 'executed experiments must remain');
      if (c.status !== 'registered') setCampaign(c, 'registered', { actor });
      Object.assign(c, { manifest, plan, approval: null, amendments: [],
        ...(policy ? { policy: structuredClone(policy) } : {}) });
      c.experiments = records(plan, c.experiments);
      applyPolicy(c.experiments, c.policy, manifest.budgets);
      log(c)({ type: 'plan-replaced', actor, planFingerprint: plan.planFingerprint });
      ensure(!store.maxBytes || Buffer.byteLength(JSON.stringify(state)) <= 0.9 * store.maxBytes, 'store-full');
    });
  }

  const queueAll = (c) => {
    for (const x of Object.values(c.experiments)) if (x.state === 'pending') set(c, x, 'queued');
  };

  async function start(id) {
    return change(id, (c) => {
      ensure(c.status === 'approved' && c.approval?.digest === approvalDigest(c),
        'approval-required', 'the campaign is not approved as it stands');
      const over = overruns(c, clock());
      ensure(!over.length, 'budget-blocked', over.join(', '));
      c.blocks = [];
      setCampaign(c, 'running');
      queueAll(c);
    });
  }

  async function pause(id, { actor, suspendActive = false }) {
    await permit('pause', actor);
    await change(id, (c) => setCampaign(c, 'paused', { actor }));
    if (suspendActive) await stopAll(id, 'suspend', 'manual');
  }

  async function resume(id, { actor }) {
    await permit('resume', actor);
    return change(id, (c) => {
      ensure(c.status === 'paused', 'invalid-transition', `${c.status} -> running`);
      // A budget refusal is lifted by more budget, not by changing state.
      const still = overruns(c, clock());
      ensure(!still.length, 'budget-blocked', still.join(', '));
      c.blocks = [];
      setCampaign(c, 'running', { actor });
      queueAll(c);
    });
  }

  async function amend(id, { actor, budgets, reason }) {
    await permit('increase-budget', actor);
    const allowed = ['maxExperiments', 'maxExperimentSeconds', 'maxCampaignSeconds', 'maxConcurrent',
      'maxCost', 'maxCpuHours', 'maxGpuHours', 'storageBytes'];
    ensure(budgets && Object.entries(budgets).every(([k, v]) => allowed.includes(k) &&
      (k === 'maxCost' ? known(v?.amount) && typeof v.currency === 'string' : known(v))) && reason,
    'invalid-budget');
    return change(id, (c) => {
      ensure(!['closed', 'cancelled'].includes(c.status), 'invalid-transition', 'campaign is over');
      ensure(!budgets.maxCost || budgets.maxCost.currency === c.manifest.budgets.maxCost.currency,
        'invalid-budget', 'currency');
      c.amendments.push({ actor, reason, at: new Date(clock()).toISOString(),
        budgets: { ...c.amendments.at(-1)?.budgets, ...budgets } });
      log(c)({ type: 'budget-amended', actor, reason, budgets });
    });
  }

  // A copy taken at launch: later plans, criteria and approvals must not rewrite this attempt's history.
  const launchContext = (c) => structuredClone({ planFingerprint: c.plan.planFingerprint,
    manifestFingerprint: c.plan.manifestFingerprint, protocolVersion: c.manifest.protocolVersion,
    approvedBy: c.approval.actor, approvedAt: c.approval.at, approvalDigest: c.approval.digest,
    splits: c.plan.splits, acceptance: c.manifest.acceptance ?? [],
    engine: { id: engine.id, version: engine.version ?? null, binding: engine.binding ?? null } });

  const sameEngine = (context) => !context || (context.engine.id === engine.id &&
    canonical(context.engine.binding) === canonical(engine.binding ?? null));

  // Run identifiers mean nothing to another engine: it is neither asked nor told anything about them.
  // A resumed run descends from earlier attempts, and every one of them must be of this engine.
  const ours = (x) => {
    let first = Math.max(0, x.attempts.length - 1);
    while (first > 0 && x.attempts[first].resumeOf) first -= 1;
    return x.attempts.slice(first).every((a) => sameEngine(a.context));
  };

  function request(c, x, device) {
    return { experimentId: x.id, campaignId: c.id, architecture: x.architecture, config: x.config,
      seed: x.seed, device, splits: c.plan.splits,
      maxSeconds: Math.ceil(limitsOf(c).maxExperimentSeconds) };
  }

  // Engines report either figures for the whole run, or for the current attempt only.
  const ofAttempt = (attempt, key, value) => (!known(value) ? null
    : engine.capabilities.telemetry?.perAttempt ? value : Math.max(0, value - (attempt.base?.[key] ?? 0)));

  const release = (x, observed, clockNow) => {
    const attempt = x.attempts.at(-1);
    if (attempt && !attempt.closed) {
      Object.assign(attempt, { closed: true, endedAt: new Date(clockNow).toISOString(),
        seconds: ofAttempt(attempt, 'seconds', observed?.elapsedSeconds),
        cost: ofAttempt(attempt, 'cost', observed?.cost),
        reservedSeconds: x.reservation?.seconds ?? null, reservedCost: x.reservation?.cost ?? null,
        // The engine reports no size: the reserved figure stays charged.
        storageBytes: x.reservation?.storageBytes ?? null,
        executed: x.executed, stopCause: x.stopCause,
        results: structuredClone({ runId: x.runId, checkpointSha256: x.checkpointSha256,
          artifactSha256: x.artifactSha256,
          validationMetrics: x.evidence === 'validation' ? x.epochs.at(-1)?.metrics : undefined }) });
    }
    x.reservation = null;
  };
  /** Closes an attempt which is known to have consumed nothing. */
  const discard = (x) => {
    Object.assign(x.attempts.at(-1), { closed: true, endedAt: new Date(clock()).toISOString(),
      seconds: 0, cost: 0, storageBytes: 0, neverRan: true });
    x.reservation = null;
  };

  async function launchOne(id) {
    const limits = await capacity();
    const chosen = await store.transaction((state) => {
      const c = find(state, id);
      if (c.status !== 'running' || c.blocks.length) return null;
      if (c.approval?.digest !== approvalDigest(c)) {
        for (const x of Object.values(c.experiments)) if (x.state === 'queued') x.waiting = 'approval-required';
        return null;
      }
      if (store.maxBytes && Buffer.byteLength(JSON.stringify(state)) > 0.9 * store.maxBytes) {
        for (const x of Object.values(c.experiments)) if (x.state === 'queued') x.waiting = 'store-nearly-full';
        return null;
      }
      const list = Object.values(c.experiments).filter((x) => x.state === 'queued' &&
        x.dependsOn.every((d) => c.experiments[d].state === 'completed'))
        .sort((a, b) => b.priority - a.priority || a.order - b.order);
      const resumable = Object.values(c.experiments).filter((x) =>
        x.state === 'suspended' && x.resumeRequested).sort((a, b) => a.order - b.order);
      const held = Object.values(state.campaigns).flatMap((o) => Object.values(o.experiments))
        .filter((x) => x.reservation).length;
      for (const x of Object.values(c.experiments))
        if (x.state === 'queued' && !list.includes(x)) x.waiting = 'dependency-not-completed';
      for (const x of [...resumable, ...list]) {
        if (held >= (engine.capabilities.maxConcurrent ?? 1)) { x.waiting = 'engine-capacity'; continue; }
        // Refused before anything is recorded: the attempt which made the run keeps its engine's identity.
        if ((x.state === 'suspended' || x.resumeRequested) && x.runId && !ours(x)) {
          x.waiting = 'engine-mismatch';
          if (!c.blocks.includes('engine-mismatch')) c.blocks.push('engine-mismatch');
          return null;
        }
        const result = reserve(state, c, x, limits, clock());
        if (result.blocked) { x.waiting = result.blocked; continue; }
        const resumeRun = x.state === 'suspended' || x.resumeRequested ? x.runId : null;
        const attempt = x.attempts.length + 1;
        const key = digest({ campaign: c.id, experiment: x.fingerprint, attempt });
        x.reservation = result.reservation;
        x.attempts.push({ number: attempt, key, owner, pid: process.pid, device: result.reservation.device,
          context: launchContext(c),
          startedAt: new Date(clock()).toISOString(), resumeOf: resumeRun,
          ...(resumeRun ? { resumesAttempt: x.attempts.at(-1).number } : {}),
          base: resumeRun ? { ...x.reported, total: x.elapsedSeconds ?? 0, spent: x.spent ?? 0 } : {} });
        delete x.waiting;
        delete x.resumeRequested;
        x.intent = null;
        x.stopCause = undefined;
        x.executed = undefined;
        if (!resumeRun) {
          Object.assign(x, { runId: null, epochs: [], evidence: undefined, elapsedSeconds: null, spent: null,
            reported: undefined, checkpointSha256: undefined, artifactSha256: undefined, failure: undefined });
        }
        // Recorded before the engine is called: a crash cannot lead to a silent second launch.
        set(c, x, 'submitting', { attempt });
        return { experimentId: x.id, key, resumeRun, request: request(c, x, result.reservation.device),
          plan: c.plan, manifest: c.manifest };
      }
      return null;
    });
    // After a refusal by the engine or a check, launching resumes at the next tick.
    return chosen ? submit(id, chosen) : false;
  }

  async function submit(id, { experimentId, key, resumeRun, request: body, plan, manifest }) {
    inFlight.add(key);
    try {
      let outcome;
      // Nothing is sent during these checks, so their failure is never ambiguous.
      try { await checkSplits(plan, manifest); } catch { outcome = { block: 'split-authority' }; }
      if (!outcome && !resumeRun) {
        try {
          const valid = await engine.validate?.(body) ?? { ok: true };
          if (!valid.ok) outcome = { failed: valid.reason ?? 'configuration-refused' };
        } catch { outcome = { retry: true }; }
      }
      if (!outcome) {
        try {
          const answer = resumeRun
            ? await engine.resume(resumeRun, { idempotencyKey: key, request: body })
            : await engine.submit(body, { idempotencyKey: key });
          ensure(typeof answer?.runId === 'string' && answer.runId, 'engine-error', 'no run identifier');
          outcome = { runId: answer.runId };
        } catch (error) {
          outcome = error.retryable ? { retry: true }
            : error.definite ? { failed: 'submission-refused' }
              // It may or may not exist: only reconciliation can tell.
              : { unknown: true };
        }
      }
      await recorded(id, (c) => {
        const x = item(c, experimentId);
        // A concurrent reconciliation may have marked it unknown; the answer still counts.
        const waiting = x.state === 'submitting' || (x.state === 'unknown' && !x.runId);
        if (!waiting || x.attempts.at(-1).key !== key) return;
        if (outcome.runId) {
          x.runId = outcome.runId;
          set(c, x, 'running', { runId: x.runId });
        } else if (outcome.retry || outcome.block) {
          x.attempts.pop();
          x.reservation = null;
          if (resumeRun) x.resumeRequested = true;
          set(c, x, 'queued', { reason: outcome.block ?? 'engine-busy' });
          x.waiting = outcome.block ?? 'engine-busy';
          if (outcome.block && !c.blocks.includes(outcome.block)) c.blocks.push(outcome.block);
        } else if (outcome.failed) {
          x.failure = outcome.failed;
          discard(x);
          set(c, x, 'failed', { reason: outcome.failed });
        } else if (x.state !== 'unknown') set(c, x, 'unknown', { reason: 'submission-outcome-unknown' });
      }, outcome.runId);
      return !outcome.retry && !outcome.block;
    } finally {
      inFlight.delete(key);
    }
  }

  async function requestStop(id, experimentId, intent, cause) {
    const record = find(await store.read(), id);
    if (!ours(item(record, experimentId))) {
      await change(id, (c) => log(c)({ type: 'stop-engine-mismatch', subject: experimentId, cause }));
      return false;
    }
    const runId = await change(id, (c) => {
      const x = item(c, experimentId);
      if (!['running', 'stopping'].includes(x.state)) return null;
      // A cancellation is never downgraded to a suspension.
      if (x.intent !== 'cancel') x.intent = intent;
      x.stopCause = cause;
      if (x.state === 'running') set(c, x, 'stopping', { intent: x.intent, cause });
      return x.runId;
    });
    if (!runId) return false;
    if (!engine.capabilities.stop) {
      await change(id, (c) => log(c)({ type: 'stop-unsupported', subject: experimentId, cause }));
      return false;
    }
    // A request only: the state becomes final when the engine reports it.
    try { await engine.stop(runId); } catch {
      await change(id, (c) => log(c)({ type: 'stop-request-failed', subject: experimentId }));
    }
    return true;
  }

  async function stopAll(id, intent, cause) {
    const c = find(await store.read(), id);
    for (const x of Object.values(c.experiments))
      if (['running', 'stopping'].includes(x.state)) await requestStop(id, x.id, intent, cause);
  }

  async function sync(id) {
    const snapshot = find(await store.read(), id);
    for (const x of Object.values(snapshot.experiments)) {
      if (!['running', 'stopping', 'unknown'].includes(x.state) || !x.runId) continue;
      if (!ours(x)) {
        // Still possibly running there: uncertain, its reservation kept.
        await change(id, (c) => {
          const held = item(c, x.id);
          if (held.state !== 'unknown') set(c, held, 'unknown', { reason: 'engine-mismatch' });
          held.waiting = 'engine-mismatch';
        });
        continue;
      }
      let observed;
      try { observed = await engine.status(x.runId); } catch { observed = null; }
      await change(id, (c) => apply(c, item(c, x.id), x.runId, observed));
    }
  }

  function apply(c, x, runId, observed) {
    if (x.runId !== runId || !['running', 'stopping', 'unknown'].includes(x.state)) return;
    if (!observed) { x.waiting = 'engine-unreachable'; return; }
    delete x.waiting;
    const validation = c.plan.splits.find((s) => s.role === 'validation').digest;
    const epochs = (Array.isArray(observed.epochs) ? observed.epochs : []).filter((p) => Number.isInteger(p?.epoch) &&
      Object.values(p.metrics ?? {}).every(Number.isFinite)).slice(-10_000);
    if (epochs.length && observed.evaluationSha256 && observed.evaluationSha256 !== validation) {
      // Metrics from any other set could steer the search: none are kept.
      x.epochs = [];
      x.evidence = 'rejected';
      if (!c.blocks.includes('unexpected-evaluation-set')) c.blocks.push('unexpected-evaluation-set');
      log(c)({ type: 'protected-evaluation', subject: x.id });
    } else if (x.evidence !== 'rejected') {
      x.epochs = epochs;
      x.evidence = observed.evaluationSha256 === validation ? 'validation' : 'unverified';
    }
    const attempt = x.attempts.at(-1);
    const seconds = ofAttempt(attempt, 'seconds', observed.elapsedSeconds);
    const cost = ofAttempt(attempt, 'cost', observed.cost);
    x.elapsedSeconds = seconds === null ? null : (attempt.base?.total ?? 0) + seconds;
    x.spent = cost === null ? null : (attempt.base?.spent ?? 0) + cost;
    x.reported = { seconds: observed.elapsedSeconds, cost: observed.cost };
    for (const key of ['checkpointSha256', 'artifactSha256'])
      if (hex(observed[key])) x[key] = observed[key];
    if (observed.executed) x.executed = observed.executed;
    const ran = observed.executed?.engine;
    if (engine.binding && ran !== undefined && ran !== engine.binding.engine) {
      x.epochs = [];
      x.evidence = 'rejected';
      if (!c.blocks.includes('engine-mismatch')) c.blocks.push('engine-mismatch');
      log(c)({ type: 'engine-mismatch', subject: x.id });
    }
    if (observed.state === 'running') {
      if (x.state === 'unknown') set(c, x, 'running', { reason: 'reconciled' });
      return;
    }
    if (observed.state === 'unknown') {
      // The reservation is kept: the job may still be using it.
      if (x.state !== 'unknown') set(c, x, 'unknown', { reason: 'engine-does-not-know' });
      return;
    }
    const to = observed.state === 'completed' ? 'completed'
      : observed.state === 'failed' ? 'failed'
        : observed.state === 'cancelled' && x.intent
          ? { suspend: 'suspended', cancel: 'cancelled', stop: 'stopped' }[x.intent] : 'interrupted';
    if (observed.state === 'failed') x.failure = String(observed.failure ?? 'engine-failure').slice(0, 200);
    release(x, observed, clock());
    attempt.outcome = to;
    set(c, x, to, { cause: x.stopCause });
  }

  async function enforce(id) {
    const c = find(await store.read(), id);
    for (const x of Object.values(c.experiments)) {
      // A stop request may have been lost; asking again is harmless.
      if (x.state === 'stopping' && engine.capabilities.stop && ours(x)) await engine.stop(x.runId).catch(() => {});
      if (x.state !== 'running') continue;
      if (c.status === 'cancelling') await requestStop(id, x.id, 'cancel', 'manual');
      else if (x.evidence === 'rejected') await requestStop(id, x.id, 'stop', 'unexpected-evaluation-set');
    }
    if (!['running', 'paused'].includes(c.status)) return;
    const limits = limitsOf(c);
    for (const x of Object.values(c.experiments)) {
      if (x.state !== 'running') continue;
      const since = (clock() - Date.parse(x.attempts.at(-1).startedAt)) / 1000;
      // Our own clock applies when the engine reports no duration.
      if ((x.elapsedSeconds ?? since) > limits.maxExperimentSeconds)
        await requestStop(id, x.id, 'stop', 'experiment-duration');
    }
    const over = overruns(c, clock());
    const live = Object.values(c.experiments).reduce((a, x) => a + (x.reservation && known(x.spent)
      ? x.spent - (x.attempts.at(-1).base?.spent ?? 0) : 0), 0);
    if (usage(c, clock()).cost.consumed + live > limits.maxCost.amount && !over.includes('cost')) over.push('cost');
    if (over.length) {
      await change(id, (record) => {
        const fresh = over.filter((name) => !record.blocks.includes(name));
        record.blocks.push(...fresh);
        if (fresh.length) log(record)({ type: 'budget-exceeded', causes: fresh });
        if (record.status === 'running') setCampaign(record, 'paused', { reason: 'budget' });
      });
      await stopAll(id, engine.capabilities.resume ? 'suspend' : 'stop', `budget:${over.join(',')}`);
    }
    await advise(id);
  }

  /** Metric-based rules are evaluated by the planner's own function, supplied as a port. */
  async function advise(id) {
    if (!ports.stopping) return;
    const c = find(await store.read(), id);
    const results = Object.values(c.experiments).filter((x) =>
      (x.evidence === 'validation' && x.epochs.length) || x.state === 'failed').map((x) => ({
      experimentId: x.id, status: x.state, stage: 'validation',
      evaluationSha256: c.plan.splits.find((s) => s.role === 'validation').digest,
      epochs: x.evidence === 'validation' ? x.epochs : [],
      ...(known(x.elapsedSeconds) ? { elapsedSeconds: x.elapsedSeconds } : {}),
      ...(known(x.spent) ? { cost: x.spent } : {}), ...(x.failure ? { failure: x.failure } : {}) }));
    if (!results.length) return;
    let advice;
    try { advice = await ports.stopping({ manifest: c.manifest, plan: c.plan, results }); } catch {
      await change(id, (record) => log(record)({ type: 'stopping-advisor-failed' }));
      return;
    }
    for (const entry of advice?.experiments ?? [])
      if (entry.recommendation === 'stop' && c.experiments[entry.experimentId]?.state === 'running')
        await requestStop(id, entry.experimentId, 'stop', 'stopping-rule');
    const review = (advice?.experiments ?? []).filter((e) => e.recommendation === 'human-review' &&
      c.experiments[e.experimentId] && !c.experiments[e.experimentId].review);
    if (review.length) await change(id, (record) => {
      for (const { experimentId } of review) {
        const x = item(record, experimentId);
        x.review = true;
        log(record)({ type: 'human-review-advised', subject: x.id });
      }
    });
    if (advice.campaign === 'stop' || advice.campaign === 'human-review') {
      const seen = digest((advice.reasons ?? []).filter((r) => !r.experimentId));
      await change(id, (record) => {
        // A reviewed reason does not pause the campaign again.
        if (record.adviceSeen === seen || record.status !== 'running') return;
        record.adviceSeen = seen;
        log(record)({ type: 'stopping-advice', recommendation: advice.campaign });
        setCampaign(record, 'paused', { reason: 'stopping-rule' });
      });
    }
  }

  async function settle(id) {
    await change(id, (c) => {
      const list = Object.values(c.experiments);
      if (c.status === 'cancelling') {
        for (const x of list)
          if (['pending', 'queued', 'suspended', 'interrupted'].includes(x.state)) set(c, x, 'cancelled');
        if (!list.some((x) => OPEN.includes(x.state))) setCampaign(c, 'cancelled');
      } else if (['running', 'paused'].includes(c.status) && !list.some((x) => OPEN.includes(x.state)))
        setCampaign(c, 'completed');
    });
  }

  // Needs no write: what can no longer be recorded can no longer be supervised, so it is stopped.
  async function safeStop() {
    if (!engine.capabilities.stop) return;
    for (const c of Object.values((await store.read()).campaigns))
      for (const x of Object.values(c.experiments))
        if (['running', 'stopping', 'unknown'].includes(x.state) && x.runId && ours(x))
          await engine.stop(x.runId).catch(() => {});
  }

  // A run whose identifier cannot be recorded would be lost: it is asked to stop.
  async function recorded(id, work, runId) {
    try { return await change(id, work); } catch (error) {
      if (error.code === 'store-full' && runId && engine.capabilities.stop)
        await engine.stop(runId).catch(() => {});
      throw error;
    }
  }

  function tick() {
    const run = ticking.then(async () => {
      try {
        for (const id of Object.keys((await store.read()).campaigns).sort(compare)) {
          await sync(id);
          await enforce(id);
          while (await launchOne(id));
          await settle(id);
        }
      } catch (error) {
        if (error.code === 'store-full') await safeStop();
        throw error;
      }
    });
    ticking = run.catch(() => {});
    return run;
  }

  async function cancel(id, { actor }) {
    await permit('cancel', actor);
    await change(id, (c) => {
      const running = ['running', 'paused'].includes(c.status);
      setCampaign(c, running ? 'cancelling' : 'cancelled', { actor });
      for (const x of Object.values(c.experiments))
        if (['pending', 'queued', 'suspended', 'interrupted'].includes(x.state)) set(c, x, 'cancelled', { actor });
    });
    await stopAll(id, 'cancel', 'manual');
    await settle(id);
  }

  async function suspend(id, experimentId, { actor }) {
    await permit('pause', actor);
    ensure(engine.capabilities.stop && engine.capabilities.resume, 'not-supported', 'suspension');
    return requestStop(id, experimentId, 'suspend', 'manual');
  }

  async function cancelExperiment(id, experimentId, { actor }) {
    await permit('cancel', actor);
    const active = await change(id, (c) => {
      const x = item(c, experimentId);
      if (['running', 'stopping'].includes(x.state)) return true;
      // What may be running somewhere has to be reconciled before it can be closed.
      ensure(['pending', 'queued', 'suspended', 'interrupted', 'failed'].includes(x.state),
        'invalid-transition', `${x.state} -> cancelled`);
      set(c, x, 'cancelled', { actor });
      return false;
    });
    if (active) await requestStop(id, experimentId, 'cancel', 'manual');
  }

  /** Continues a suspended or interrupted experiment from its checkpoint. */
  async function resumeExperiment(id, experimentId, { actor }) {
    await permit('resume', actor);
    ensure(engine.capabilities.resume, 'not-supported', 'resume');
    return change(id, (c) => {
      const x = item(c, experimentId);
      ensure(['suspended', 'interrupted'].includes(x.state) && x.runId && hex(x.checkpointSha256),
        'no-checkpoint', 'nothing verifiable to resume from');
      x.resumeRequested = true;
      if (x.state === 'interrupted') set(c, x, 'queued', { actor, reason: 'resume' });
      log(c)({ type: 'resume-requested', subject: x.id, actor });
    });
  }

  /** Starts a finished, failed, stopped or cancelled experiment again, from nothing. */
  async function rerun(id, experimentId, { actor, reason }) {
    await permit('rerun', actor);
    ensure(typeof reason === 'string' && reason.trim(), 'reason-required');
    return change(id, (c) => {
      const x = item(c, experimentId);
      ensure(!c.frozen && !['cancelling', 'cancelled', 'closed'].includes(c.status), 'invalid-transition',
        'the campaign no longer accepts runs');
      ensure(['completed', 'failed', 'stopped', 'cancelled', 'interrupted', 'suspended'].includes(x.state),
        'invalid-transition', x.state);
      set(c, x, 'queued', { actor, reason });
      // Earlier results are cleared at launch; the attempts themselves remain recorded.
      Object.assign(x, { runId: null, epochs: [], intent: null, resumeRequested: false, evidence: undefined, review: false,
        checkpointSha256: undefined, artifactSha256: undefined });
      if (c.status === 'completed') setCampaign(c, 'paused', { actor, reason: 'rerun' });
    });
  }

  /** After a restart. Never launches again unless the engine makes that provably safe. */
  async function recover() {
    const state = await store.read();
    for (const c of Object.values(state.campaigns)) {
      for (const x of Object.values(c.experiments)) {
        const attempt = x.attempts.at(-1);
        if (!['submitting', 'unknown'].includes(x.state) || inFlight.has(attempt.key)) continue;
        // Another live process of this machine may still be submitting it.
        if (x.state === 'submitting' && attempt.pid !== process.pid && alive(attempt.pid)) continue;
        if (x.runId) {
          // An interrupted resume: the engine's status will settle it.
          if (x.state === 'submitting') await change(c.id, (record) => {
            const target = item(record, x.id);
            if (target.state === 'submitting') set(record, target, 'unknown', { reason: 'resume-unconfirmed' });
          });
          continue;
        }
        const body = request(c, x, attempt.device);
        let found = { status: 'unknown' };
        try {
          // Sending again may start a run, so only where a launch is still permitted.
          if (engine.capabilities.idempotency && c.status === 'running' && !c.blocks.length &&
            c.approval?.digest === approvalDigest(c) && sameEngine(attempt.context)) {
            await checkSplits(c.plan, c.manifest);
            const answer = attempt.resumeOf
              ? await engine.resume(attempt.resumeOf, { idempotencyKey: attempt.key, request: body })
              : await engine.submit(body, { idempotencyKey: attempt.key });
            found = { status: 'found', runId: answer.runId };
          } else if (engine.find && sameEngine(attempt.context)) {
            const claimed = Object.values(state.campaigns).flatMap((o) =>
              Object.values(o.experiments).map((e) => e.runId).filter(Boolean));
            found = await engine.find(attempt.key, body, { since: attempt.startedAt, claimed });
          }
        } catch { found = { status: 'unknown' }; }
        await recorded(c.id, (record) => {
          const target = item(record, x.id);
          if (!['submitting', 'unknown'].includes(target.state) || target.runId) return;
          if (found.status === 'found') {
            target.runId = found.runId;
            set(record, target, 'running', { reason: 'reconciled', runId: found.runId });
          } else if (found.status === 'absent' && engine.capabilities.reliableLookup) {
            target.attempts.pop();
            target.reservation = null;
            set(record, target, 'queued', { reason: 'never-submitted' });
          } else if (target.state !== 'unknown') set(record, target, 'unknown', { reason: 'needs-intervention' });
        }, found.status === 'found' ? found.runId : null);
      }
      await sync(c.id);
    }
  }

  /** A person states what happened to a run the module cannot determine. */
  async function resolveUnknown(id, experimentId, { actor, runId, notSubmitted }) {
    await permit('resolve', actor);
    ensure(Boolean(runId) !== Boolean(notSubmitted), 'invalid-input', 'give runId or notSubmitted');
    await change(id, (c, state) => {
      const x = item(c, experimentId);
      ensure(x.state === 'unknown', 'invalid-transition', x.state);
      if (runId) {
        ensure(ours(x), 'engine-mismatch', 'the run belongs to the engine of the attempt');
        ensure(!Object.values(state.campaigns).some((o) => Object.values(o.experiments)
          .some((e) => e !== x && e.runId === runId)), 'invalid-input', 'that run belongs to another experiment');
        x.runId = String(runId);
        set(c, x, 'running', { actor, reason: 'resolved' });
      } else {
        discard(x);
        x.runId = null;
        set(c, x, 'queued', { actor, reason: 'declared-not-submitted' });
      }
    });
    await sync(id);
  }

  async function status(id) {
    const c = find(await store.read(), id);
    const counts = {};
    for (const x of Object.values(c.experiments)) counts[x.state] = (counts[x.state] ?? 0) + 1;
    return {
      id: c.id, status: c.status, blocks: c.blocks, counts,
      approved: Boolean(c.approval && c.approval.digest === approvalDigest(c)),
      elapsedSeconds: elapsedSeconds(c, clock()), budget: usage(c, clock()),
      experiments: Object.values(c.experiments).sort((a, b) => a.order - b.order),
      events: c.events,
    };
  }

  const context = { store, engine, authority, ports, clock, permit, change, find, item, log,
    setCampaign, checkSplits };
  return { register, requirements, approve, replacePlan, start, tick, pause, resume, cancel, suspend,
    cancelExperiment, resumeExperiment, rerun, amend, recover, resolveUnknown, status,
    ...evaluationApi(context) };
}
