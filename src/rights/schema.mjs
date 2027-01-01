// Strict input validation. An unknown field is an error: a misspelled condition must never
// turn a limited permission into an unlimited one.
import { createHash } from 'node:crypto';

export const USES = Object.freeze([
  'consult', 'retain', 'transform', 'annotate', 'train', 'validate', 'evaluate', 'analyze-metrics',
  'commercial', 'redistribute', 'remote-transfer', 'publish-model', 'infer', 'modify',
]);
export const EFFECTS = Object.freeze(['grant', 'deny', 'unknown']);
export const PROOF_KINDS = Object.freeze([
  'contract', 'written-permission', 'consent', 'license-verification', 'owner-attestation',
]);
// Recorded for traceability, never sufficient to authorize anything.
export const CLAIM_KINDS = Object.freeze(['license-claim', 'source-metadata', 'model-output']);
export const MODEL_KINDS = Object.freeze(['model', 'model-revision', 'artifact', 'adapter', 'derived-model']);
export const SUBJECT_KINDS = Object.freeze(['original', 'transformed', 'temporary', 'dataset', ...MODEL_KINDS]);

export class RightsError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'RightsError';
    this.code = code;
  }
}

export function ensure(condition, code, detail) {
  if (!condition) throw new RightsError(code, detail);
}

export const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Deterministic JSON with sorted keys, for digests. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort(compare)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex');

export function object(value, allowed, where) {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'invalid-input', where);
  const proto = Object.getPrototypeOf(value);
  ensure(proto === Object.prototype || proto === null, 'invalid-input', where);
  for (const key of Object.keys(value))
    ensure(allowed.includes(key), 'unknown-field', `${where}.${key}`);
  return value;
}

export function text(value, where, optional = false) {
  if (optional && value === undefined) return undefined;
  ensure(typeof value === 'string' && value.trim() && value.length <= 2000, 'invalid-input', where);
  return value;
}

export function list(value, where, max = 100_000) {
  if (value === undefined) return [];
  ensure(Array.isArray(value) && value.length <= max, 'invalid-input', where);
  return value;
}

export function oneOf(value, values, where) {
  ensure(values.includes(value), 'invalid-input', where);
  return value;
}

export function boolean(value, where, optional = false) {
  if (optional && value === undefined) return undefined;
  ensure(typeof value === 'boolean', 'invalid-input', where);
  return value;
}

/** ISO 8601 with a zone, or a date meaning 00:00 UTC. Returns the canonical instant. */
export function instant(value, where, optional = false) {
  if (optional && value === undefined) return undefined;
  ensure(
    typeof value === 'string' &&
      /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d))?$/.test(value),
    'invalid-date', where,
  );
  const day = new Date(value.slice(0, 10) + 'T00:00:00Z');
  // Date.parse silently rolls 30 February into March.
  ensure(
    !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value.slice(0, 10)) &&
      !Number.isNaN(Date.parse(value)),
    'invalid-date', where,
  );
  return new Date(value).toISOString();
}

export const territory = (value, where) => {
  ensure(typeof value === 'string' && /^[A-Z]{2}$/.test(value), 'invalid-input', where);
  return value;
};

export function conditions(value, where) {
  if (value === undefined) return {};
  object(value, [
    'notBefore', 'expiresAt', 'purposes', 'territories', 'excludedTerritories',
    'requiresAttribution', 'requiresConsent',
  ], where);
  const names = (key, each) => {
    if (value[key] === undefined) return undefined;
    const items = list(value[key], `${where}.${key}`, 300).map((v) => each(v, `${where}.${key}`));
    ensure(items.length, 'invalid-input', `${where}.${key}`);
    return [...new Set(items)].sort(compare);
  };
  return {
    notBefore: instant(value.notBefore, `${where}.notBefore`, true),
    expiresAt: instant(value.expiresAt, `${where}.expiresAt`, true),
    purposes: names('purposes', (v, at) => text(v, at).trim().toLowerCase()),
    territories: names('territories', territory),
    excludedTerritories: names('excludedTerritories', territory),
    requiresAttribution: boolean(value.requiresAttribution, where, true),
    requiresConsent: boolean(value.requiresConsent, where, true),
  };
}

export function uses(value, where) {
  const items = list(value, where, USES.length).map((use) => oneOf(use, USES, where));
  ensure(items.length, 'invalid-input', where);
  return [...new Set(items)].sort(compare);
}

function unique(items, where) {
  ensure(new Set(items.map((i) => i.id)).size === items.length, 'duplicate-id', where);
  return items.sort((a, b) => compare(a.id, b.id));
}

function evidence(value) {
  object(value, ['id', 'kind', 'reference', 'recordedBy', 'recordedAt', 'sha256'], 'evidence');
  object(value.recordedBy, ['type', 'id'], 'evidence.recordedBy');
  return {
    id: text(value.id, 'evidence.id'),
    kind: oneOf(value.kind, [...PROOF_KINDS, ...CLAIM_KINDS], 'evidence.kind'),
    reference: text(value.reference, 'evidence.reference'),
    recordedBy: {
      type: oneOf(value.recordedBy.type, ['person', 'organization', 'automated'], 'recordedBy.type'),
      id: text(value.recordedBy.id, 'recordedBy.id'),
    },
    recordedAt: instant(value.recordedAt, 'evidence.recordedAt'),
    sha256: text(value.sha256, 'evidence.sha256', true),
  };
}

function statement(value) {
  object(value, ['id', 'uses', 'effect', 'evidence', 'conditions'], 'statement');
  return {
    id: text(value.id, 'statement.id'),
    uses: uses(value.uses, 'statement.uses'),
    effect: oneOf(value.effect, EFFECTS, 'statement.effect'),
    evidence: [...new Set(list(value.evidence, 'statement.evidence', 100)
      .map((id) => text(id, 'statement.evidence')))].sort(compare),
    conditions: conditions(value.conditions, 'statement.conditions'),
  };
}

function subject(value) {
  object(value, [
    'id', 'kind', 'sha256', 'parents', 'personalData', 'licenseClaim', 'statements', 'evidence',
    'retention', 'tags', 'location', 'revision', 'licenseStatus',
  ], 'subject');
  if (value.retention !== undefined) object(value.retention, ['expiresAt'], 'subject.retention');
  const result = {
    id: text(value.id, 'subject.id'),
    kind: oneOf(value.kind, SUBJECT_KINDS, 'subject.kind'),
    sha256: text(value.sha256, 'subject.sha256', true),
    parents: [...new Set(list(value.parents, 'subject.parents')
      .map((id) => text(id, 'subject.parents')))].sort(compare),
    personalData: boolean(value.personalData, 'subject.personalData', true) ?? false,
    licenseClaim: text(value.licenseClaim, 'subject.licenseClaim', true),
    revision: text(value.revision, 'subject.revision', true),
    licenseStatus: value.licenseStatus === undefined ? undefined :
      oneOf(value.licenseStatus, ['unknown', 'declared', 'verified', 'conflicting'], 'subject.licenseStatus'),
    statements: unique(list(value.statements, 'subject.statements', 1000).map(statement), 'statements'),
    evidence: unique(list(value.evidence, 'subject.evidence', 1000).map(evidence), 'evidence'),
    retention: { expiresAt: instant(value.retention?.expiresAt, 'retention.expiresAt', true) },
    tags: list(value.tags, 'subject.tags', 100).map((t) => text(t, 'subject.tags')).sort(compare),
    location: text(value.location, 'subject.location', true),
  };
  const known = new Set(result.evidence.map((e) => e.id));
  for (const item of result.statements)
    ensure(item.evidence.every((id) => known.has(id)), 'unknown-evidence', item.id);
  return result;
}

const EVENTS = [
  'restrict', 'quarantine', 'release', 'revoke', 'revoke-statement', 'withdraw-consent',
  'mark-deletion', 'declare-deleted',
];

function event(value) {
  object(value, [
    'id', 'subjectId', 'type', 'at', 'by', 'reason', 'uses', 'statementId', 'evidenceId',
  ], 'event');
  const type = oneOf(value.type, EVENTS, 'event.type');
  ensure((value.uses !== undefined) ? ['restrict', 'revoke'].includes(type) : type !== 'restrict',
    'invalid-input', 'event.uses');
  ensure((value.statementId !== undefined) === (type === 'revoke-statement'),
    'invalid-input', 'event.statementId');
  ensure((value.evidenceId !== undefined) === (type === 'withdraw-consent'),
    'invalid-input', 'event.evidenceId');
  return {
    id: text(value.id, 'event.id'),
    subjectId: text(value.subjectId, 'event.subjectId'),
    type,
    at: instant(value.at, 'event.at'),
    by: text(value.by, 'event.by'),
    reason: text(value.reason, 'event.reason'),
    uses: value.uses === undefined ? undefined : uses(value.uses, 'event.uses'),
    statementId: text(value.statementId, 'event.statementId', true),
    evidenceId: text(value.evidenceId, 'event.evidenceId', true),
  };
}

/** Validates and copies a catalog of subjects and lifecycle events. */
export function loadCatalog(input) {
  object(input, ['subjects', 'events'], 'catalog');
  const subjects = unique(list(input.subjects, 'subjects').map(subject), 'subjects');
  const byId = new Map(subjects.map((s) => [s.id, s]));
  const events = list(input.events, 'events').map(event);
  ensure(new Set(events.map((e) => e.id)).size === events.length, 'duplicate-id', 'events');
  const eventsById = new Map();
  for (const item of events) {
    const target = byId.get(item.subjectId);
    // An event that hits nothing is usually a typo that would leave data usable.
    ensure(target, 'unknown-subject', item.id);
    ensure(!item.statementId || target.statements.some((s) => s.id === item.statementId && s.effect === 'grant'),
      'unknown-statement', item.id);
    ensure(!item.evidenceId || target.evidence.some((e) => e.id === item.evidenceId),
      'unknown-evidence', item.id);
    if (!eventsById.has(item.subjectId)) eventsById.set(item.subjectId, []);
    eventsById.get(item.subjectId).push(item);
  }
  for (const items of eventsById.values())
    items.sort((a, b) => compare(a.at, b.at) || compare(a.id, b.id));
  return { subjects, byId, events: eventsById };
}
