// Applies a policy to evidence fetched from trusted ports. It runs no benchmark.
import { compare, digest, ensure, hex, token, words } from './core.mjs';
import { weightDigests } from './schema.mjs';

export const OUTCOMES = Object.freeze(['satisfied', 'not-satisfied', 'not-measured', 'not-applicable']);
export const MODEL_USES = Object.freeze(['retain', 'train', 'inference', 'modify', 'redistribute', 'commercial']);

export function checkPolicy(input) {
  ensure(input && typeof input === 'object', 'invalid-policy');
  const allowed = ['id', 'version', 'protocol', 'criteria', 'requireProvenance', 'requiredUses'];
  for (const key of Object.keys(input)) ensure(allowed.includes(key), 'unknown-field', `policy.${key}`);
  token(input.id, 'policy.id');
  token(input.version, 'policy.version');
  const p = input.protocol;
  ensure(p && token(p.id, 'protocol.id') && token(p.version, 'protocol.version') && p.dataset?.id &&
    p.dataset.version && hex(p.evaluationSha256), 'invalid-policy', 'a policy pins its evaluation conditions');
  ensure(Array.isArray(input.criteria) && input.criteria.length >= 1 && input.criteria.length <= 64,
    'invalid-policy', 'criteria');
  for (const c of input.criteria) {
    for (const key of Object.keys(c))
      ensure(['metric', 'unit', 'min', 'max', 'maxRegression', 'direction', 'mandatory', 'tasks', 'hardwareBound'].includes(key),
        'unknown-field', `criterion.${key}`);
    words(c.metric, 'criterion.metric', 100);
    ensure([c.min, c.max, c.maxRegression].some((v) => v !== undefined) &&
      [c.min, c.max, c.maxRegression].every((v) => v === undefined || Number.isFinite(v)),
    'invalid-policy', c.metric);
    ensure(c.maxRegression === undefined || (c.maxRegression >= 0 && ['higher', 'lower'].includes(c.direction)),
      'invalid-policy', `${c.metric}: a regression bound needs a direction`);
  }
  ensure(Array.isArray(input.requiredUses) && input.requiredUses.length &&
    input.requiredUses.every((u) => MODEL_USES.includes(u)), 'invalid-policy', 'requiredUses');
  return structuredClone(input);
}

const measured = (result, criterion) => {
  const found = result.metrics?.[criterion.metric];
  if (!found || !Number.isFinite(found.value)) return undefined;
  // A value in another unit measures something else.
  return criterion.unit !== undefined && found.unit !== criterion.unit ? undefined : found.value;
};

/** Fetches each referenced result again and keeps those measured on this model, under the policy's conditions. */
async function results(revision, policy, ports) {
  const weights = new Set(weightDigests(revision));
  const usable = [];
  const refused = [];
  for (const reference of [...revision.evidence].sort(compare)) {
    let result;
    try { result = await ports.benchmarks.fetch(reference); } catch { result = null; }
    const p = policy.protocol;
    const reason = !result ? 'unavailable'
      : result.stage === 'final-test' || await ports.benchmarks.isSealed?.(result.evaluationSha256) ? 'protected-evaluation'
        : !weights.has(result.artifactSha256) ? 'another-model'
          : result.protocol?.id !== p.id || result.protocol.version !== p.version ||
            result.dataset?.id !== p.dataset.id || result.dataset.version !== p.dataset.version ||
            result.evaluationSha256 !== p.evaluationSha256 ? 'not-comparable' : null;
    if (reason) refused.push({ reference, reason });
    else usable.push({ reference, result });
  }
  return { usable, refused };
}

/**
 * The whole verdict on one revision, recomputed at every gate. `digest` identifies exactly what was
 * examined: an approval is tied to it.
 */
export async function assess({ revision, policy, baseline, ports }) {
  const blockers = [];
  const integrity = await ports.storage.inspect(revision);
  if (!integrity.every((a) => a.status === 'verified')) blockers.push('integrity');
  if (!weightDigests(revision).length) blockers.push('no-weight-digest');

  let provenance = { status: 'absent' };
  if (ports.provenance) {
    try { provenance = await ports.provenance.check(revision); } catch { provenance = { status: 'unverified' }; }
  }
  if (policy.requireProvenance !== false && provenance.status !== 'verified')
    blockers.push(`provenance-${provenance.status}`);

  const rights = [];
  for (const use of [...policy.requiredUses].sort(compare)) {
    let decision = { outcome: 'unknown' };
    if (ports.rights) {
      try { decision = await ports.rights.decide({ revision, use }); } catch { decision = { outcome: 'unknown' }; }
    }
    rights.push({ use, outcome: String(decision.outcome), reference: decision.reference ?? null });
    if (decision.outcome !== 'allowed') blockers.push(`rights-${use}`);
  }

  const own = ports.benchmarks ? await results(revision, policy, ports) : { usable: [], refused: [] };
  const reference = baseline && ports.benchmarks ? await results(baseline, policy, ports) : { usable: [] };
  const criteria = policy.criteria.map((c) => {
    const say = (outcome, detail = {}) => ({ metric: c.metric, mandatory: c.mandatory !== false, outcome, ...detail });
    // Unstated tasks do not make a criterion inapplicable.
    if (c.tasks && !revision.declared.tasks?.length) return say('not-measured', { reason: 'task-unstated' });
    if (c.tasks && !c.tasks.some((t) => revision.declared.tasks.includes(t))) return say('not-applicable');
    const values = own.usable.map((e) => measured(e.result, c)).filter((v) => v !== undefined);
    if (!values.length)
      return say('not-measured', own.refused.length ? { reason: own.refused[0].reason } : {});
    // Every comparable result must pass: a favourable one cannot be picked.
    if (values.some((v) => (c.min !== undefined && v < c.min) || (c.max !== undefined && v > c.max)))
      return say('not-satisfied', { values });
    if (c.maxRegression !== undefined) {
      const sign = c.direction === 'higher' ? 1 : -1;
      const hardware = (e) => digest(e.result.hardware ?? null);
      const machines = new Set(own.usable.map(hardware));
      // Speed and memory only compare between runs of the same machine.
      const before = reference.usable.filter((e) => !c.hardwareBound || machines.has(hardware(e)))
        .map((e) => measured(e.result, c)).filter((v) => v !== undefined);
      if (!before.length) return say('not-measured', { reason: 'no-comparable-baseline' });
      const best = Math.max(...before.map((v) => v * sign));
      if (values.some((v) => best - v * sign > c.maxRegression + 1e-12)) return say('not-satisfied', { values });
    }
    return say('satisfied', { values });
  });
  for (const c of criteria)
    if (c.mandatory && ['not-satisfied', 'not-measured'].includes(c.outcome)) blockers.push(`${c.outcome}:${c.metric}`);

  if (!criteria.some((c) => c.mandatory && c.outcome !== 'not-applicable')) blockers.push('nothing-required');

  const examined = {
    revision: revision.id, policy: digest(policy), baseline: baseline?.id ?? null,
    integrity: integrity.map((a) => [a.root, a.path, a.sha256 ?? null, a.status]),
    provenance: [provenance.status, provenance.reference ?? null], rights,
    results: own.usable.map((e) => [e.reference, digest(e.result)]),
    baselineResults: reference.usable.map((e) => [e.reference, digest(e.result)]),
  };
  return { passed: blockers.length === 0, blockers, criteria, refusedEvidence: own.refused, integrity,
    provenance, rights, policyDigest: examined.policy, digest: digest(examined) };
}

export function assertPassed(assessment) {
  ensure(assessment.passed, 'not-qualified', assessment.blockers.join(', '));
}
