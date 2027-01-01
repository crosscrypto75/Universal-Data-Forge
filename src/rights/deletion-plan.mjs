// Lists what would have to be removed or reviewed. It has no file system access on purpose.
import { lifecycle } from './lifecycle.mjs';
import { compare, digest, ensure, instant, list, loadCatalog, MODEL_KINDS, object, text } from './schema.mjs';

export const MODEL_NOTICE =
  'Deleting source data does not remove its influence from a model already trained on it.';

// A declared deletion stays listed: copies derived from that source may still exist.
const due = ['expired', 'revoked', 'to-delete', 'deletion-declared'];

export function planDeletion(input) {
  object(input, ['catalog', 'now', 'subjectIds'], 'plan request');
  ensure(typeof input.now === 'function', 'invalid-input', 'now must be a function');
  const data = loadCatalog(input.catalog);
  const date = instant(input.now(), 'now');
  const states = new Map(data.subjects.map((s) =>
    [s.id, lifecycle(s, data.events.get(s.id), date)]));

  const requested = list(input.subjectIds, 'subjectIds').map((id) => {
    ensure(data.byId.has(text(id, 'subjectIds')), 'unknown-subject', id);
    return id;
  });
  const targets = new Map();
  for (const id of requested) targets.set(id, { reason: 'requested', origins: new Set([id]) });
  for (const [id, { state, expired }] of states) {
    const reason = due.includes(state) ? state : expired ? 'expired' : null;
    if (reason) targets.set(id, { reason, origins: new Set([id]) });
  }

  const children = new Map();
  for (const subject of data.subjects)
    for (const parent of subject.parents) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(subject.id);
    }
  const affected = new Map([...targets].map(([id, t]) => [id, new Set(t.origins)]));
  const queue = [...affected.keys()];
  // Revisit a node whenever a new origin reaches it; this also terminates on cycles.
  while (queue.length) {
    const id = queue.pop();
    for (const child of children.get(id) ?? []) {
      const origins = affected.get(child) ?? new Set();
      const before = origins.size;
      for (const origin of affected.get(id)) origins.add(origin);
      affected.set(child, origins);
      if (origins.size > before) queue.push(child);
    }
  }

  const dataKinds = ['original', 'transformed', 'temporary'];
  const kept = new Set(data.subjects
    .filter((s) => !affected.has(s.id) && s.sha256).map((s) => s.sha256));
  const items = [];
  const datasets = [];
  const models = [];
  for (const id of [...affected.keys()].sort(compare)) {
    const subject = data.byId.get(id);
    const base = {
      subjectId: id,
      origins: [...affected.get(id)].sort(compare),
      reason: targets.get(id)?.reason ?? 'derived-from-target',
      state: states.get(id).state,
    };
    if (MODEL_KINDS.includes(subject.kind))
      models.push({ ...base, action: 'human-review', influence: 'potential', removable: false });
    else if (subject.kind === 'dataset')
      datasets.push({ ...base, action: 'rebuild-without-targets' });
    else if (dataKinds.includes(subject.kind))
      items.push({
        ...base,
        kind: subject.kind,
        sha256: subject.sha256,
        location: subject.location,
        action: states.get(id).state === 'deletion-declared' ? 'already-declared'
          // The same bytes serve another record that is not affected.
          : subject.sha256 && kept.has(subject.sha256) ? 'keep-shared-content' : 'delete',
        otherSources: subject.parents.filter((p) => !affected.has(p)),
      });
  }
  const gaps = data.subjects.flatMap((s) =>
    s.parents.filter((p) => !data.byId.has(p)).map((p) => ({ subjectId: s.id, missingParent: p })));
  const plan = {
    schemaVersion: 1,
    referenceDate: date,
    executed: false,
    items,
    datasets,
    models,
    lineageGaps: gaps,
    // A model without recorded sources cannot be ruled out.
    untraceableModels: data.subjects
      .filter((s) => MODEL_KINDS.includes(s.kind) && !s.parents.length).map((s) => s.id),
    notice: MODEL_NOTICE,
  };
  return { planId: digest(plan), ...plan };
}
