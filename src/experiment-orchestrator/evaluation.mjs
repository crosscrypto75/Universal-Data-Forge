// Acceptance, candidate freeze, final-evaluation grant and provenance. Nothing is deployed.
import { digest, ensure, hex, known } from './core.mjs';
import { limitsOf } from './budget.mjs';

export function evaluationApi({ store, engine, authority, ports, clock, permit, change, find, log,
  setCampaign }) {
  const iso = () => new Date(clock()).toISOString();

  async function verified(x) {
    if (x.state !== 'completed' || !hex(x.artifactSha256) || !engine.verifyArtifact) return false;
    try { return await engine.verifyArtifact(x.runId, x.artifactSha256) === true; } catch { return false; }
  }

  /** Applies the manifest's criteria to the last validation epoch of each finished experiment. */
  async function assess(id) {
    const c = find(await store.read(), id);
    const limits = limitsOf(c);
    const models = [];
    for (const x of Object.values(c.experiments).sort((a, b) => a.order - b.order)) {
      if (x.state === 'excluded') continue;
      const reasons = [];
      const metrics = x.evidence === 'validation' ? x.epochs.at(-1)?.metrics ?? {} : {};
      if (x.state !== 'completed') reasons.push(`not-completed:${x.state}`);
      else if (!await verified(x)) reasons.push('artifact-not-verified');
      if (x.evidence !== 'validation') reasons.push('no-verified-validation-evidence');
      const violated = [];
      for (const { metric, min, max } of c.manifest.acceptance ?? []) {
        if (metrics[metric] === undefined) reasons.push(`missing-metric:${metric}`);
        else if ((min !== undefined && metrics[metric] < min) || (max !== undefined && metrics[metric] > max))
          violated.push(metric);
      }
      if (known(x.elapsedSeconds) && x.elapsedSeconds > limits.maxExperimentSeconds) violated.push('duration');
      const status = violated.length ? 'rejected' : reasons.length ? 'not-evaluable' : 'eligible';
      models.push({ experimentId: x.id, configFingerprint: x.configFingerprint, status, violated,
        reasons, metrics, evaluated: x.evidence === 'validation' && Object.keys(metrics).length > 0,
        recommended: false, approved: c.approvedModels.some((a) => a.experimentId === x.id) });
    }
    let comparison = null;
    if (ports.compare && models.some((m) => m.status === 'eligible')) {
      const validation = c.plan.splits.find((s) => s.role === 'validation');
      const answer = await ports.compare({
        protocol: { schemaVersion: 1, id: c.id, version: c.manifest.protocolVersion,
          taskType: c.manifest.taskType, stage: 'validation',
          dataset: c.manifest.datasets.find((d) => d.id === validation.datasetId),
          evaluationSha256: validation.digest,
          metrics: c.manifest.metrics.map(({ id: metric, unit }) => ({ id: metric, unit })) },
        experiments: models.filter((m) => m.status === 'eligible').map((m) => c.experiments[m.experimentId]),
      });
      comparison = answer.report ?? null;
      for (const model of models)
        model.recommended = model.status === 'eligible' && (answer.recommended ?? []).includes(model.experimentId);
    }
    return { models, comparison, notice: 'Nothing is approved or deployed automatically.' };
  }

  async function approveModel(id, experimentId, { actor }) {
    await permit('approve-model', actor);
    const { models } = await assess(id);
    ensure(models.find((m) => m.experimentId === experimentId)?.status === 'eligible', 'not-eligible');
    return change(id, (c) => {
      c.approvedModels.push({ experimentId, actor, at: iso() });
      log(c)({ type: 'model-approved', subject: experimentId, actor });
    });
  }

  async function freeze(id, experimentIds, { actor }) {
    await permit('freeze', actor);
    const { models } = await assess(id);
    ensure(experimentIds.length && experimentIds.every((x) =>
      models.find((m) => m.experimentId === x)?.status === 'eligible'), 'not-eligible',
    'candidates must be eligible');
    return change(id, (c) => {
      ensure(c.status === 'completed' && !c.frozen, 'invalid-transition', 'freeze once, after the search');
      const candidates = [...new Set(experimentIds)].sort().map((x) => ({ experimentId: x,
        runId: c.experiments[x].runId, artifactSha256: c.experiments[x].artifactSha256,
        configFingerprint: c.experiments[x].configFingerprint }));
      c.frozen = { candidates, sha256: digest(candidates), actor, at: iso() };
      log(c)({ type: 'candidates-frozen', actor, sha256: c.frozen.sha256 });
    });
  }

  /** Returns a one-time grant. The final evaluation itself is run elsewhere. */
  async function authorizeFinalEvaluation(id, { actor, datasetId }) {
    await permit('final-evaluation', actor);
    const c = find(await store.read(), id);
    ensure(c.status === 'completed' && c.frozen, 'protected-evaluation', 'search not frozen');
    ensure(c.policy.finalEvaluation?.allowed === true, 'protected-evaluation',
      'the campaign policy does not allow a final evaluation');
    ensure(typeof authority?.finalTest === 'function', 'protected-evaluation', 'no final-test authority');
    const test = await authority.finalTest(datasetId);
    const version = c.manifest.datasets.find((d) => d.id === datasetId)?.version;
    ensure(test && test.role === 'test' && test.locked === true && test.conditionsValidated === true &&
      hex(test.digest) && version !== undefined && test.datasetVersion === version &&
      !c.plan.splits.some((s) => s.digest === test.digest),
    'protected-evaluation', 'the final test is not confirmed');
    for (const candidate of c.frozen.candidates) {
      const x = c.experiments[candidate.experimentId];
      ensure(x.artifactSha256 === candidate.artifactSha256 && await verified(x),
        'protected-evaluation', `candidate ${candidate.experimentId} no longer matches its fingerprint`);
    }
    return change(id, (record) => {
      ensure(!record.finalGrant, 'protected-evaluation', 'a grant was already issued');
      const grant = { campaignId: id, candidates: record.frozen.sha256, testSha256: test.digest, actor, at: iso() };
      record.finalGrant = { ...grant, sha256: digest(grant) };
      log(record)({ type: 'final-evaluation-authorised', actor });
      return structuredClone(record.finalGrant);
    });
  }

  async function close(id, { actor }) {
    await permit('close', actor);
    return change(id, (c) => setCampaign(c, 'closed', { actor }));
  }

  /** Nodes in the UFD-007 manifest format. The provenance registry stays UFD-007's. */
  async function provenance(id) {
    const c = find(await store.read(), id);
    const nodes = c.manifest.datasets.map((d) => ({ id: d.id, type: 'dataset', version: d.version }));
    for (const x of Object.values(c.experiments).sort((a, b) => a.order - b.order)) {
      for (const attempt of x.attempts) {
        if (attempt.neverRan) continue;
        // A closed attempt carries its own results; an open one shows the current ones.
        const current = () => ({ runId: x.runId, checkpointSha256: x.checkpointSha256,
          artifactSha256: x.artifactSha256,
          validationMetrics: x.evidence === 'validation' ? x.epochs.at(-1)?.metrics : undefined });
        // Attempts closed before results were kept: only the latest one's are still known.
        const latest = attempt === x.attempts.at(-1) && !['queued', 'submitting'].includes(x.state);
        const results = attempt.results ?? (!attempt.closed || latest ? current() : {});
        // Attempts recorded without a context are not given today's one.
        const context = attempt.context;
        nodes.push({
          id: `${c.id}:${x.id}:${attempt.number}`, type: 'run',
          framework: { name: context?.engine.id ?? engine.id,
            version: String(attempt.executed?.engineVersion ?? context?.engine.version ?? engine.version ?? 'unknown') },
          hyperparameters: attempt.executed?.config ?? (attempt.closed ? undefined : x.executed?.config) ?? x.config,
          seeds: [x.seed], startedAt: attempt.startedAt,
          ...(attempt.endedAt ? { finishedAt: attempt.endedAt } : {}),
          status: !attempt.closed ? (x.state === 'unknown' ? 'interrupted' : 'running')
            : ['completed', 'failed', 'cancelled'].includes(attempt.outcome) ? attempt.outcome : 'interrupted',
          executor: context?.engine.id ?? engine.id, hardware: { device: attempt.device },
          environment: {
            campaign: c.id, experiment: x.id, architecture: x.architecture.id,
            ...(x.architecture.version !== undefined ? { architectureVersion: x.architecture.version } : {}),
            ...(context?.engine.binding ? { boundEngine: context.engine.binding.engine,
              boundArchitecture: context.engine.binding.architecture.id,
              ...(context.engine.binding.architecture.version !== undefined
                ? { boundArchitectureVersion: context.engine.binding.architecture.version } : {}) } : {}), planFingerprint: context?.planFingerprint ?? 'unknown',
            manifestFingerprint: context?.manifestFingerprint ?? 'unknown',
            approvedBy: context?.approvedBy ?? 'unknown', approvedAt: context?.approvedAt ?? 'unknown',
            seconds: attempt.seconds ?? 'unknown', cost: attempt.cost ?? 'unknown',
            ...(context ? { protocolVersion: context.protocolVersion,
              splits: Object.fromEntries(context.splits.map((s) => [s.role, s.digest])),
              acceptance: JSON.stringify(context.acceptance) } : {}),
            ...(results.runId ? { runId: results.runId } : {}),
            ...(attempt.stopCause ? { stopCause: attempt.stopCause } : {}),
            ...(results.checkpointSha256 ? { checkpointSha256: results.checkpointSha256 } : {}),
            ...(results.artifactSha256 ? { artifactSha256: results.artifactSha256 } : {}),
            ...(results.validationMetrics ? { validationMetrics: results.validationMetrics } : {}),
          },
          datasets: (context?.splits ?? c.plan.splits)
            .map((s) => ({ id: s.datasetId, splitId: s.id, partition: s.role })),
        });
      }
    }
    return { schemaVersion: 1, nodes };
  }

  return { assess, approveModel, freeze, authorizeFinalEvaluation, close, provenance };
}
