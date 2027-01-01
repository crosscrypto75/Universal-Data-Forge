// Deterministic decisions: same policy, catalog, request and reference date give the same result.
import { lifecycle } from './lifecycle.mjs';
import {
  boolean, compare, conditions, digest, ensure, instant, list, loadCatalog, object, oneOf,
  MODEL_KINDS, PROOF_KINDS, SUBJECT_KINDS, territory, text, USES, uses,
} from './schema.mjs';

export const OUTCOMES = Object.freeze(['allowed', 'review-required', 'denied']);
const blocking = ['revoked', 'quarantined', 'expired', 'to-delete', 'deletion-declared'];
const MAX_DEPTH = 64;
const fingerprint = /^[a-f0-9]{64}$/;
const metadataOnly = new Set(['consult', 'retain']);
const bases = ['model-revision', 'derived-model'];
const requiredParent = { 'model-revision': ['model'], artifact: [...bases, 'adapter'],
  adapter: bases, 'derived-model': bases };
const sourcedUse = { infer: 'consult', modify: 'transform', redistribute: 'publish-model' };

/** A policy can only add refusals and reviews. Permissions come from evidenced statements. */
export function loadPolicy(input) {
  object(input, ['id', 'version', 'rules', 'unknown'], 'policy');
  const rules = list(input.rules, 'policy.rules', 1000).map((rule) => {
    object(rule, ['id', 'uses', 'effect', 'match', 'conditions'], 'rule');
    const match = rule.match ?? {};
    object(match, ['licenseClaim', 'kind', 'tag', 'personalData'], 'rule.match');
    const limits = conditions(rule.conditions, 'rule.conditions');
    ensure(limits.requiresAttribution === undefined && limits.requiresConsent === undefined,
      'invalid-input', 'rule.conditions');
    return {
      id: text(rule.id, 'rule.id'),
      uses: uses(rule.uses, 'rule.uses'),
      effect: oneOf(rule.effect, ['deny', 'review'], 'rule.effect'),
      match: {
        licenseClaim: text(match.licenseClaim, 'match.licenseClaim', true),
        kind: match.kind === undefined ? undefined : oneOf(match.kind, SUBJECT_KINDS, 'match.kind'),
        tag: text(match.tag, 'match.tag', true),
        personalData: boolean(match.personalData, 'match.personalData', true),
      },
      conditions: limits,
    };
  }).sort((a, b) => compare(a.id, b.id));
  ensure(new Set(rules.map((r) => r.id)).size === rules.length, 'duplicate-id', 'policy.rules');
  const unknown = input.unknown ?? {};
  object(unknown, USES, 'policy.unknown');
  for (const value of Object.values(unknown)) oneOf(value, ['deny', 'review'], 'policy.unknown');
  const policy = {
    id: text(input.id, 'policy.id'),
    version: text(input.version, 'policy.version'),
    rules,
    unknown: { ...unknown },
  };
  return { ...policy, digest: digest(policy) };
}

function context(value) {
  object(value, ['commercial', 'remote', 'purpose', 'territory', 'attribution'], 'context');
  return {
    // Required, so that forgetting them can never skip the matching checks.
    commercial: boolean(value.commercial, 'context.commercial'),
    remote: boolean(value.remote, 'context.remote'),
    purpose: text(value.purpose, 'context.purpose', true)?.trim().toLowerCase(),
    territory: value.territory === undefined
      ? undefined : territory(value.territory, 'context.territory'),
    attribution: boolean(value.attribution, 'context.attribution', true) ?? false,
  };
}

// 'applies', 'no' (provably outside) or 'unsure' (the request lacks the information).
function scope(limits, request, now) {
  if (limits.notBefore && limits.notBefore > now) return { result: 'no', why: 'not-yet-valid' };
  if (limits.expiresAt && limits.expiresAt <= now) return { result: 'no', why: 'expired' };
  const missing = [];
  if (limits.purposes) {
    if (!request.purpose) missing.push('purpose');
    else if (!limits.purposes.includes(request.purpose)) return { result: 'no', why: 'outside-purpose' };
  }
  if (limits.territories || limits.excludedTerritories) {
    const where = request.territory;
    if (!where) missing.push('territory');
    else if (limits.territories && !limits.territories.includes(where))
      return { result: 'no', why: 'outside-territory' };
    else if (limits.excludedTerritories?.includes(where))
      return { result: 'no', why: 'outside-territory' };
  }
  return missing.length ? { result: 'unsure', missing } : { result: 'applies' };
}

const matches = (rule, subject) =>
  (rule.match.licenseClaim === undefined ||
    rule.match.licenseClaim.toLowerCase() === subject.licenseClaim?.toLowerCase()) &&
  (rule.match.kind === undefined || rule.match.kind === subject.kind) &&
  (rule.match.tag === undefined ||
    subject.tags.some((tag) => tag.toLowerCase() === rule.match.tag.toLowerCase())) &&
  (rule.match.personalData === undefined || rule.match.personalData === subject.personalData);

const rank = (outcome) => OUTCOMES.indexOf(outcome);

export function createRightsEngine({ policy, catalog, now }) {
  ensure(typeof now === 'function', 'invalid-input', 'now must be a function');
  const rules = loadPolicy(policy);
  const data = loadCatalog(catalog);

  function record(trace, outcome, code, use, subjectId, ruleId) {
    const entry = { code, use, subjectId, ...(ruleId ? { ruleId } : {}) };
    trace.reasons.set(digest(entry), entry);
    if (rank(outcome) > rank(trace.outcome)) trace.outcome = outcome;
  }
  function need(trace, what, use, subjectId) {
    const entry = { what, use, subjectId };
    trace.missing.set(digest(entry), entry);
    record(trace, 'review-required', `missing-${what}`, use, subjectId);
  }

  // What a subject's own statements say about one use, before looking at its ancestors.
  function statementsFor(trace, subject, state, use, request, date) {
    const own = subject.statements.filter((s) => s.uses.includes(use));
    let spoke = false; // a refusal or a declared unknown that applies to this request
    const granted = [];
    const refused = [];
    for (const item of own) {
      if (state.revokedStatements.has(item.id)) {
        if (item.effect === 'grant') refused.push('revoked-statement');
        continue;
      }
      const limits = item.conditions;
      const found = scope(limits, request, date);
      if (item.effect === 'deny') {
        // A refusal applies unless it is provably out of scope.
        if (found.result !== 'no') {
          spoke = true;
          record(trace, 'denied', 'explicit-refusal', use, subject.id, item.id);
          trace.rules.add(item.id);
        }
        continue;
      }
      if (item.effect === 'unknown') {
        if (found.result !== 'no') {
          spoke = true;
          record(trace, 'review-required', 'declared-unknown', use, subject.id, item.id);
        }
        continue;
      }
      if (found.result === 'no') {
        refused.push(found.why);
        continue;
      }
      const gaps = [...(found.missing ?? [])];
      const model = MODEL_KINDS.includes(subject.kind);
      const proofs = item.evidence
        .map((id) => subject.evidence.find((e) => e.id === id))
        .filter((e) => PROOF_KINDS.includes(e.kind) && e.recordedBy.type !== 'automated' &&
          e.recordedAt <= date && (!model || (
            (subject.kind === 'model' || fingerprint.test(subject.sha256 ?? '') && e.sha256 === subject.sha256) &&
            (e.kind !== 'license-verification' || subject.licenseStatus === 'verified' && subject.licenseClaim)
          )));
      const consented = proofs.filter((e) => e.kind === 'consent');
      if (consented.some((e) => state.withdrawnConsents.has(e.id))) {
        spoke = true;
        record(trace, 'denied', 'consent-withdrawn', use, subject.id, item.id);
        continue;
      }
      if (!proofs.length) gaps.push('evidence');
      if ((limits.requiresConsent || subject.personalData) && !consented.length) gaps.push('consent');
      if (limits.requiresAttribution && ['redistribute', 'publish-model'].includes(use) && !request.attribution)
        gaps.push('attribution');
      granted.push({ item, proofs, gaps });
    }
    return { granted, refused, spoke };
  }

  function evaluate(trace, subject, use, request, date, path, memo) {
    const key = JSON.stringify([subject.id, use]);
    if (memo.has(key)) return;
    ensure(!path.has(subject.id), 'lineage-cycle', subject.id);
    ensure(path.size < MAX_DEPTH, 'lineage-too-deep', subject.id);
    const model = MODEL_KINDS.includes(subject.kind);
    if (model) {
      if (subject.licenseStatus === 'conflicting') record(trace, 'denied', 'conflicting-license', use, subject.id);
      if (subject.kind !== 'model') {
        if (!fingerprint.test(subject.sha256 ?? '')) need(trace, 'artifact-fingerprint', use, subject.id);
        if (subject.kind !== 'artifact' && !subject.revision) need(trace, 'model-revision', use, subject.id);
        if (!subject.parents.some((id) => requiredParent[subject.kind].includes(data.byId.get(id)?.kind)))
          need(trace, 'model-lineage', use, subject.id);
      }
    }
    path.add(subject.id);
    const state = lifecycle(subject, data.events.get(subject.id), date);
    if (blocking.includes(state.state)) record(trace, 'denied', `state-${state.state}`, use, subject.id);
    if (state.blocked.has(use))
      record(trace, 'denied', `state-${state.blocked.get(use)}`, use, subject.id);
    for (const rule of rules.rules) {
      if (!rule.uses.includes(use) || !matches(rule, subject)) continue;
      if (scope(rule.conditions, request, date).result === 'no') continue;
      trace.rules.add(rule.id);
      record(trace, rule.effect === 'deny' ? 'denied' : 'review-required',
        rule.effect === 'deny' ? 'policy-refusal' : 'policy-review', use, subject.id, rule.id);
    }

    const { granted, refused, spoke } = statementsFor(trace, subject, state, use, request, date);
    const complete = granted.filter((g) => !g.gaps.length);
    const inherits = !model && !spoke && subject.parents.length > 0;
    if (complete.length) {
      for (const { item, proofs } of complete) {
        trace.rules.add(item.id);
        for (const proof of proofs) trace.evidence.set(JSON.stringify([subject.id, proof.id]),
          { subjectId: subject.id, id: proof.id, kind: proof.kind, reference: proof.reference });
        if (item.conditions.requiresAttribution) trace.obligations.add('attribution');
        record(trace, 'allowed', 'explicit-permission', use, subject.id, item.id);
      }
    } else if (granted.length) {
      for (const { item, gaps } of granted) {
        trace.rules.add(item.id);
        for (const what of gaps) need(trace, what, use, subject.id);
      }
    } else if (refused.length) {
      for (const why of refused) record(trace, 'denied', why, use, subject.id);
    } else if (!inherits) {
      const effect = rules.unknown[use] === 'deny' ? 'denied' : 'review-required';
      if (!spoke) record(trace, effect, 'no-permission-recorded', use, subject.id);
      trace.missing.set(digest({ what: 'permission', use, subjectId: subject.id }),
        { what: 'permission', use, subjectId: subject.id });
    }

    // Restrictions of every source carry over to what was derived from it.
    for (const parentId of subject.parents) {
      const parent = data.byId.get(parentId);
      if (!parent) {
        need(trace, 'lineage', use, parentId);
        continue;
      }
      const parentUse = model && !MODEL_KINDS.includes(parent.kind) ? sourcedUse[use] ?? use : use;
      evaluate(trace, parent, parentUse, request, date, path, memo);
      if (subject.kind === 'transformed')
        evaluate(trace, parent, 'transform', request, date, path, memo);
    }
    path.delete(subject.id);
    memo.add(key);
  }

  function decide(input) {
    object(input, ['subjectId', 'use', 'context', 'expectedSha256'], 'request');
    const use = oneOf(input.use, USES, 'request.use');
    const request = context(input.context);
    const date = instant(now(), 'now');
    const subjectId = text(input.subjectId, 'request.subjectId');
    const requiredUses = [...new Set([
      use,
      ...(request.commercial ? ['commercial'] : []),
      ...(request.remote ? ['remote-transfer'] : []),
    ])];
    const trace = {
      outcome: 'allowed', reasons: new Map(), missing: new Map(), evidence: new Map(),
      rules: new Set(), obligations: new Set(),
    };
    const subject = data.byId.get(subjectId);
    const model = MODEL_KINDS.includes(subject?.kind);
    if (subject && (model && ['transform', 'annotate'].includes(use) || !model && ['infer', 'modify'].includes(use)))
      record(trace, 'denied', 'use-not-applicable', use, subjectId);
    if (model && requiredUses.some((required) => !metadataOnly.has(required))) {
      if (subject.kind === 'model') need(trace, 'model-revision', use, subjectId);
      else if (!fingerprint.test(input.expectedSha256 ?? '')) need(trace, 'verified-artifact', use, subjectId);
      else if (input.expectedSha256 !== subject.sha256) record(trace, 'denied', 'artifact-fingerprint-mismatch', use, subjectId);
    }
    const memo = new Set();
    for (const required of requiredUses) {
      if (subject) evaluate(trace, subject, required, request, date, new Set(), memo);
      else need(trace, 'subject', required, subjectId);
    }
    const permitted = new Set([...trace.reasons.values()]
      .filter((r) => r.code === 'explicit-permission').map((r) => r.use));
    if (trace.outcome === 'allowed' && !requiredUses.every((required) => permitted.has(required)))
      trace.outcome = 'review-required';
    const sorted = (map) => [...map].sort(([a], [b]) => compare(a, b)).map(([, v]) => v);
    return {
      schemaVersion: 1,
      outcome: trace.outcome,
      subjectId,
      ...(model ? { subjectBinding: { kind: subject.kind,
        ...(subject.revision ? { revision: subject.revision } : {}),
        ...(subject.sha256 ? { sha256: subject.sha256 } : {}) } } : {}),
      use,
      requiredUses,
      context: request,
      policy: { id: rules.id, version: rules.version, digest: rules.digest },
      referenceDate: date,
      state: subject ? lifecycle(subject, data.events.get(subjectId), date).state : 'unknown',
      reasons: sorted(trace.reasons),
      appliedRules: [...trace.rules].sort(compare),
      evidence: sorted(trace.evidence),
      missing: sorted(trace.missing),
      obligations: [...trace.obligations].sort(compare),
    };
  }

  return { decide };
}
