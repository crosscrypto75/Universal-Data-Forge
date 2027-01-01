// The registry keeps references and decisions. Files, provenance, rights and benchmarks stay where they are.
import { canonical, clean, compare, digest, ensure, hex, token, words } from './core.mjs';
import { revisionContent, weightDigests } from './schema.mjs';
import { move } from './machines.mjs';
import { assess, assertPassed, checkPolicy } from './qualification.mjs';

const key = (modelId, channel) => `${modelId}/${channel}`;
const get = (map, id, code) => {
  ensure(typeof id === 'string' && Object.hasOwn(map, id), code, String(id));
  return map[id];
};

export function createModelRegistry({ store, authority, storage, provenance, rights, benchmarks, anchor,
  clock = Date.now }) {
  const ports = { storage, provenance, rights, benchmarks };
  ensure(store && storage?.inspect, 'invalid-input', 'store and storage are required');
  let anchorError = null;
  // The newest head seen here, and what the anchor answered when last asked. A new instance knows neither.
  // Nothing this instance wrote counts as anchored until the anchor has been read back and says so.
  let seen;
  let observed;
  let asked = 0;
  let writing = 0;
  // Revocations asked for and not yet written: they apply here, and are lost with this process.
  const unwritten = new Set();
  const newer = (head, than) => !than || head.sequence > than.sequence;
  const see = (head) => { if (newer(head, seen)) seen = head; };
  /** An answer to a question asked earlier never replaces the answer to a later one. */
  async function look() {
    const ticket = ++asked;
    const hash = (await anchor?.latest()) ?? null;
    if (!observed || ticket > observed.ticket) observed = { ticket, hash, at: now() };
    return hash;
  }
  const headOf = (journal) => ({ sequence: journal.length, hash: journal.at(-1)?.hash ?? null });
  const now = () => new Date(clock()).toISOString();

  /** Detects a damaged or rewritten registry before anything is decided from it. */
  async function load() {
    // The anchor is read first: the state read after it is never older than what it holds.
    let anchored;
    try { anchored = await look(); } catch (error) {
      anchorError = error.message;
      throw error;
    }
    const state = await store.read();
    await audit(state, anchored);
    return state;
  }

  async function audit(state, anchored) {
    let previous = null;
    const heads = new Set();
    for (const [index, entry] of state.journal.entries()) {
      const { hash, ...body } = entry;
      ensure(body.seq === index + 1 && body.previous === previous && hash === digest(body), 'corrupt-history');
      previous = hash;
      heads.add(hash);
    }
    ensure(!anchored || heads.has(anchored), 'history-truncated', 'the anchored entry is missing');
    see(headOf(state.journal));
    if (held()) anchorError = null;
    for (const r of Object.values(state.revisions)) {
      ensure(r.id === revisionId(r), 'corrupt-revision', r.id);
      // Parents exist before their children, which excludes cycles.
      ensure(r.parents.every((p) => state.revisions[p.revisionId]?.sequence < r.sequence), 'lineage-cycle', r.id);
    }
    consistent(state);
  }

  // Decisions in the document must be those the journal recorded: editing only the former is detected.
  function consistent(state) {
    const current = {};
    const approved = new Set();
    const excluded = new Set();
    for (const entry of state.journal) {
      if (entry.type === 'approved') approved.add(`${entry.revision} ${entry.digest}`);
      if (entry.type === 'evidence-excluded') excluded.add(`${entry.revision} ${entry.reference} ${entry.resultDigest}`);
      if (['promoted', 'rolled-back'].includes(entry.type)) current[entry.channel] = entry.revision;
      if (entry.type === 'revoke') {
        const r = state.revisions[entry.revision];
        ensure(r?.state === 'revoked' && weightDigests(r).every((d) => state.revokedDigests[d]),
          'corrupt-revision', 'a revocation was removed');
      }
    }
    for (const r of Object.values(state.revisions))
      ensure((r.excluded ?? []).every((e) => excluded.has(`${r.id} ${e.reference} ${e.resultDigest}`)),
        'corrupt-revision', 'unrecorded exclusion');
    for (const r of Object.values(state.revisions))
      ensure(r.approvals.every((a) => approved.has(`${r.id} ${a.digest}`)) &&
        (r.state !== 'approved' || r.approvals.some((a) => !a.void)), 'corrupt-revision', 'unrecorded approval');
    for (const [name, channel] of Object.entries(state.channels))
      ensure(channel.current === (current[name] ?? null), 'corrupt-history', 'unrecorded promotion');
  }

  const revisionId = (r) => `rev-${digest({ modelId: r.modelId, version: r.version, declared: r.declared,
    artifacts: r.artifacts, parents: r.parents })}`;

  function record(state, type, actor, detail) {
    const body = { seq: state.journal.length + 1, at: now(), type, actor, ...detail,
      previous: state.journal.at(-1)?.hash ?? null };
    state.journal.push(JSON.parse(canonical({ ...body, hash: digest(JSON.parse(canonical(body))) })));
  }

  /** Every change is one atomic transaction: an interrupted operation leaves nothing behind. */
  async function commit(work) {
    await load();
    const result = await store.transaction(work);
    // The change is committed: a failing anchor must not make it look refused.
    try {
      const head = headOf((await store.read()).journal);
      see(head);
      writing++;
      try { await anchor?.record(head.hash); } finally { writing--; }
      // An older write may have landed last: only what the anchor answers now is believed.
      await look();
      if (held()) anchorError = null;
    } catch (error) { anchorError = error.message; }
    return result;
  }
  // While a write of ours is still out, it may yet replace what the anchor holds.
  const held = () => !writing && seen !== undefined && Boolean(observed) && observed.hash === seen.hash;
  const health = () => ({ anchored: Boolean(anchor) && !anchorError && held(), anchorError });
  /** Local history, and how far the anchor is known to vouch for it. */
  const anchoring = () => ({ state: !anchor ? 'unconfigured' : seen === undefined ? 'unknown'
    : held() && !anchorError ? 'anchored' : 'pending', localHead: seen?.hash ?? null,
    anchoredHead: observed?.hash ?? null, observedAt: observed?.at ?? null, unwrittenRevocations: [...unwritten].sort(compare) });
  /** Anchors the present history again after a failure, and records that it was done. */
  async function reanchor({ actor }) {
    await permit('register', actor);
    await commit((s) => record(s, 'anchor-resumed', actor, { head: s.journal.at(-1)?.hash ?? null }));
    return anchoring();
  }

  async function permit(action, actor) {
    ensure(typeof actor === 'string' && actor.length > 0 && actor.length <= 120, 'not-authorised', 'actor');
    ensure(await authority?.authorize?.(action, actor) === true, 'not-authorised', action);
  }
  // Approval and everything after it is reserved to people: a program can only recommend.
  async function permitPerson(action, actor) {
    await permit(action, actor);
    ensure(await authority.isPerson?.(actor) === true, 'not-authorised', `${action} needs a person`);
  }

  async function addFamily({ id, name, description }, { actor }) {
    await permit('register', actor);
    token(id, 'family.id');
    words(name, 'family.name', 200);
    return commit((s) => {
      ensure(!Object.hasOwn(s.families, id), 'already-exists', id);
      s.families[id] = { id, name, ...(description ? { description: clean(description, 'description') } : {}) };
      record(s, 'family-added', actor, { family: id });
      return id;
    });
  }

  async function addModel({ id, familyId, name, description }, { actor }) {
    await permit('register', actor);
    token(id, 'model.id');
    words(name, 'model.name', 200);
    return commit((s) => {
      ensure(!Object.hasOwn(s.models, id), 'already-exists', id);
      if (familyId !== undefined) get(s.families, familyId, 'unknown-family');
      s.models[id] = { id, name, ...(familyId ? { familyId } : {}), createdAt: now(),
        ...(description ? { description: clean(description, 'description') } : {}) };
      record(s, 'model-added', actor, { model: id });
      return id;
    });
  }

  async function register(input, { actor }) {
    await permit('register', actor);
    const content = revisionContent(input);
    const id = revisionId(content);
    return commit((s) => {
      get(s.models, content.modelId, 'unknown-model');
      ensure(!Object.hasOwn(s.revisions, id), 'duplicate-revision', 'this revision is already registered');
      const siblings = Object.values(s.revisions).filter((r) => r.modelId === content.modelId);
      ensure(!siblings.some((r) => r.version === content.version), 'version-taken',
        'a version label is never reused: choose another one');
      const weights = weightDigests(content);
      const same = (r) => weights.length && canonical(weightDigests(r)) === canonical(weights);
      ensure(!siblings.some(same), 'duplicate-weights', 'this model already has these weights');
      for (const p of content.parents) {
        const parent = get(s.revisions, p.revisionId, 'unknown-parent');
        ensure(!same(parent), 'incoherent-lineage', 'a derived model cannot have the weights of its parent');
      }
      s.revisions[id] = { id, ...content, sequence: s.journal.length + 1, createdAt: now(), registeredBy: actor,
        state: 'unverified', stamp: 0, evidence: [], qualifications: [], approvals: [], recommendations: [],
        checks: null, archive: null, revocation: null };
      record(s, 'revision-registered', actor, { revision: id });
      return { id, sameWeightsAs: Object.values(s.revisions).filter((r) => r.id !== id && same(r)).map((r) => r.id) };
    });
  }

  /** `stamp` changes with everything that matters to a decision about the revision. */
  const touch = (r) => { r.stamp++; };

  const linked = (state, r) => ({ parents: r.parents.map((p) => ({ revisionId: p.revisionId,
    digests: weightDigests(state.revisions[p.revisionId]) })) });

  async function verify(id, { actor }) {
    await permit('verify', actor);
    const before = await load();
    const revision = get(before.revisions, id, 'unknown-revision');
    const integrity = await storage.inspect(revision);
    const origin = provenance
      ? await provenance.check(revision, linked(before, revision)).catch(() => ({ status: 'unverified' }))
      : { status: 'absent' };
    return commit((s) => {
      const r = get(s.revisions, id, 'unknown-revision');
      const intact = integrity.every((a) => a.status === 'verified');
      r.checks = { at: now(), integrity, provenance: origin };
      if (intact && r.state === 'unverified') move(r, 'registered');
      else if (!intact && !['unverified', 'archived', 'revoked', 'deprecated'].includes(r.state)) move(r, 'unverified');
      touch(r);
      record(s, 'revision-checked', actor, { revision: id, intact, provenance: origin.status });
      return { state: r.state, integrity, provenance: origin };
    });
  }

  async function addEvidence(id, reference, { actor }) {
    await permit('add-evidence', actor);
    words(reference, 'reference', 200);
    return commit((s) => {
      const r = get(s.revisions, id, 'unknown-revision');
      ensure(r.state !== 'revoked', 'revoked');
      ensure(!r.evidence.includes(reference), 'already-exists', reference);
      r.evidence.push(reference);
      touch(r);
      record(s, 'evidence-added', actor, { revision: id, reference });
    });
  }

  /**
   * Sets aside an attached result which names no valid digest. The reference stays, the decision is a
   * person's and is journalled, and it holds only for the content which was examined.
   */
  async function excludeEvidence(id, reference, { actor, reason }) {
    await permitPerson('exclude-evidence', actor);
    words(reason, 'reason');
    const revision = get((await load()).revisions, id, 'unknown-revision');
    ensure(revision.evidence.includes(reference), 'unknown-evidence', String(reference));
    let result;
    try { result = await benchmarks?.fetch(reference); } catch { result = null; }
    // A result which cannot be read now might be a good or a bad one: it is not set aside.
    ensure(result && typeof result === 'object', 'unavailable', 'the result cannot be examined');
    ensure(!hex(result.artifactSha256), 'invalid-input', 'only a result without a valid digest can be excluded');
    const examined = digest(result);
    return commit((s) => {
      const r = get(s.revisions, id, 'unknown-revision');
      ensure(!r.excluded?.some((e) => e.reference === reference && e.resultDigest === examined),
        'already-exists', reference);
      (r.excluded ??= []).push({ reference, resultDigest: examined, reason, actor, at: now() });
      touch(r);
      record(s, 'evidence-excluded', actor, { revision: id, reference, resultDigest: examined, reason });
    });
  }

  async function definePolicy(input, { actor }) {
    await permitPerson('define-policy', actor);
    const policy = checkPolicy(input);
    const name = `${policy.id}@${policy.version}`;
    return commit((s) => {
      ensure(!Object.hasOwn(s.policies, name) || digest(s.policies[name]) === digest(policy),
        'already-exists', 'a policy version cannot be rewritten');
      s.policies[name] = policy;
      record(s, 'policy-defined', actor, { policy: name, digest: digest(policy) });
      return name;
    });
  }

  /** Everything that forbids using a revision, whatever its own record says. */
  function restrictions(state, r) {
    const found = [];
    // Weights are revoked by a written revocation or by one still waiting to be written.
    const pending = [...unwritten].flatMap((id) => (state.revisions[id] ? weightDigests(state.revisions[id]) : []));
    const revokedWeights = (x) => x.artifacts.some((a) => a.sha256 &&
      (Object.hasOwn(state.revokedDigests, a.sha256) || pending.includes(a.sha256)));
    if (r.state === 'revoked') found.push('revoked');
    if (r.state === 'archived') found.push('archived');
    // Under any role: renaming revoked weights must not bring them back.
    if (unwritten.has(r.id)) found.push('revoked');
    if (revokedWeights(r)) found.push('revoked-weights');
    if (blockedBy(state, r).length) found.push('ancestor-revoked');
    return [...new Set(found)];
  }

  /** Ancestors which are revoked, or whose weights are, whatever name they were revoked under. */
  function blockedBy(state, r) {
    const digests = new Set([...Object.keys(state.revokedDigests),
      ...[...unwritten].flatMap((id) => (state.revisions[id] ? weightDigests(state.revisions[id]) : []))]);
    return ancestorsOf(state, r).filter((a) => a.state === 'revoked' || unwritten.has(a.id) ||
      a.artifacts.some((x) => x.sha256 && digests.has(x.sha256))).map((a) => a.id).sort(compare);
  }

  function ancestorsOf(state, r) {
    const found = new Map();
    const pending = r.parents.map((p) => p.revisionId);
    while (pending.length) {
      const parent = state.revisions[pending.pop()];
      if (!parent || found.has(parent.id)) continue;
      found.set(parent.id, parent);
      pending.push(...parent.parents.map((p) => p.revisionId));
    }
    return [...found.values()];
  }

  const evaluate = (state, revision, policy, baselineId) => assess({ revision, policy, ports,
    baseline: baselineId ? get(state.revisions, baselineId, 'unknown-revision') : undefined });

  /** Refuses to write a decision if anything relevant changed while it was being taken. */
  const unchanged = (s, before) => {
    const r = get(s.revisions, before.id, 'unknown-revision');
    ensure(r.stamp === before.stamp && r.state === before.state, 'concurrent-change', before.id);
    ensure(!restrictions(s, r).length, 'restricted', restrictions(s, r).join(', '));
    return r;
  };

  /** What the other policies already establish: judging under one must not undo another. */
  function standing(r, except) {
    const latest = new Map(r.qualifications.map((q) => [q.policy, q]));
    latest.delete(except);
    // An approval counts only for exactly what the last qualification examined.
    if (r.approvals.some((a) => !a.void && latest.get(a.policy)?.passed && latest.get(a.policy).digest === a.digest))
      return 'approved';
    return [...latest.values()].some((q) => q.passed) ? 'qualified' : null;
  }

  async function qualify(id, { policy: name, baseline, actor }) {
    await permit('qualify', actor);
    const state = await load();
    const revision = get(state.revisions, id, 'unknown-revision');
    const policy = get(state.policies, name, 'unknown-policy');
    ensure(!restrictions(state, revision).length, 'restricted', restrictions(state, revision).join(', '));
    ensure(!['unverified', 'archived', 'revoked'].includes(revision.state), 'invalid-transition',
      `${revision.state} -> qualifying`);
    const started = await commit((s) => {
      const r = unchanged(s, revision);
      if (r.state !== 'qualifying' && !(['qualified', 'approved'].includes(r.state) && standing(r, name)))
        move(r, 'qualifying');
      touch(r);
      record(s, 'qualification-started', actor, { revision: id, policy: name });
      return structuredClone(r);
    });
    const assessment = await evaluate(state, started, policy, baseline);
    return commit((s) => {
      const r = unchanged(s, started);
      r.qualifications.push({ policy: name, baseline: baseline ?? null, at: now(), actor,
        passed: assessment.passed, blockers: assessment.blockers, criteria: assessment.criteria,
        digest: assessment.digest });
      // A failure voids the approvals of this policy only, unless nothing else stands.
      if (!assessment.passed) for (const a of r.approvals) if (a.policy === name) a.void = true;
      const next = standing(r) ?? 'rejected';
      if (next !== r.state) move(r, next);
      touch(r);
      record(s, 'qualification-ended', actor, { revision: id, policy: name, passed: assessment.passed });
      return assessment;
    });
  }

  async function recommend(id, { by, reason }) {
    await permit('recommend', by);
    words(reason, 'reason');
    return commit((s) => {
      const r = get(s.revisions, id, 'unknown-revision');
      r.recommendations.push({ by, reason, at: now() });
      record(s, 'recommended', by, { revision: id });
    });
  }

  async function approve(id, { policy: name, actor, digest: reviewed }) {
    await permitPerson('approve', actor);
    const state = await load();
    const revision = get(state.revisions, id, 'unknown-revision');
    const policy = get(state.policies, name, 'unknown-policy');
    const qualification = revision.qualifications.findLast((q) => q.policy === name);
    ensure(['qualified', 'approved'].includes(revision.state) && qualification?.passed, 'not-qualified',
      'a passed qualification under this policy is required');
    const assessment = await evaluate(state, revision, policy, qualification.baseline);
    assertPassed(assessment);
    // The person approves what was examined, not whatever is there now.
    ensure(reviewed === assessment.digest && qualification.digest === assessment.digest, 'approval-stale',
      'the evidence changed since it was qualified: qualify again');
    return commit((s) => {
      const r = unchanged(s, revision);
      if (r.state !== 'approved') move(r, 'approved');
      r.approvals.push({ policy: name, actor, at: now(), digest: assessment.digest,
        baseline: qualification.baseline });
      touch(r);
      record(s, 'approved', actor, { revision: id, policy: name, digest: assessment.digest });
    });
  }

  async function defineChannel({ modelId, name, policy, constraints = {} }, { actor }) {
    await permitPerson('define-channel', actor);
    token(name, 'channel');
    // A misspelled limit must not silently remove it.
    ensure(Object.entries(constraints).every(([k, v]) => ['maxRamBytes', 'maxVramBytes'].includes(k) &&
      Number.isSafeInteger(v) && v >= 0), 'invalid-input', 'constraints');
    return commit((s) => {
      get(s.models, modelId, 'unknown-model');
      get(s.policies, policy, 'unknown-policy');
      const old = s.channels[key(modelId, name)];
      s.channels[key(modelId, name)] = { modelId, name, policy, constraints: clean(constraints, 'constraints'),
        current: old?.current ?? null, sequence: (old?.sequence ?? 0) + 1, history: old?.history ?? [] };
      record(s, 'channel-defined', actor, { channel: key(modelId, name), policy });
    });
  }

  function compatibility(revision, constraints) {
    const needs = revision.declared.hardware ?? {};
    return [['minRamBytes', 'maxRamBytes'], ['minVramBytes', 'maxVramBytes']].flatMap(([need, have]) =>
      constraints[have] === undefined ? []
        // An unstated requirement cannot be shown to fit.
        : needs[need] === undefined ? [`unknown-${need}`] : needs[need] > constraints[have] ? [need] : []);
  }

  /** Every condition of using `revision` in `channel`, checked now. */
  async function gate(state, channel, revision) {
    const blocked = restrictions(state, revision);
    ensure(!blocked.length, 'restricted', blocked.join(', '));
    ensure(revision.modelId === channel.modelId, 'invalid-input', 'the revision belongs to another model');
    ensure(revision.state === 'approved', 'not-approved', revision.state);
    const approval = revision.approvals.findLast((a) => a.policy === channel.policy && !a.void);
    ensure(approval, 'not-approved', `no approval under ${channel.policy}`);
    const assessment = await evaluate(state, revision, state.policies[channel.policy], approval.baseline);
    // A revocation asked for while the evidence was being examined applies to this answer.
    const since = restrictions(state, revision);
    ensure(!since.length, 'restricted', since.join(', '));
    assertPassed(assessment);
    ensure(assessment.digest === approval.digest, 'approval-stale', 'what was approved has changed');
    const unfit = compatibility(revision, channel.constraints);
    ensure(!unfit.length, 'incompatible', unfit.join(', '));
    return assessment;
  }

  async function repoint(action, modelId, name, id, { actor, expected }) {
    await permitPerson(action, actor);
    const state = await load();
    const channel = get(state.channels, key(modelId, name), 'unknown-channel');
    const revision = get(state.revisions, id, 'unknown-revision');
    // The caller states what it believes is current, so two promotions cannot silently overwrite.
    ensure(expected !== undefined && channel.current === expected, 'concurrent-change', 'the reference moved');
    ensure(channel.current !== id, 'already-exists', 'already current');
    if (action === 'rollback')
      ensure(channel.history.some((h) => h.revisionId === id), 'invalid-input', 'never promoted here');
    const assessment = await gate(state, channel, revision);
    return commit((s) => {
      const c = s.channels[key(modelId, name)];
      ensure(c.current === expected && c.sequence === channel.sequence, 'concurrent-change', 'the reference moved');
      unchanged(s, revision);
      c.current = id;
      c.sequence++;
      c.history.push({ action, revisionId: id, previous: expected, actor, at: now(), digest: assessment.digest });
      record(s, action === 'promote' ? 'promoted' : 'rolled-back', actor, { channel: key(modelId, name), revision: id });
      return { channel: name, current: id, previous: expected, deployed: false };
    });
  }
  const promote = (modelId, channel, id, options) => repoint('promote', modelId, channel, id, options);
  const rollback = (modelId, channel, id, options) => repoint('rollback', modelId, channel, id, options);

  /** What a channel points to, and whether it may be used now. */
  async function resolve(modelId, name) {
    const state = await load();
    const channel = get(state.channels, key(modelId, name), 'unknown-channel');
    if (!channel.current) return { revisionId: null, usable: false, reasons: ['empty'] };
    try {
      await gate(state, channel, state.revisions[channel.current]);
      return { revisionId: channel.current, usable: true, reasons: [] };
    } catch (error) {
      if (error.name !== 'RegistryError') throw error;
      return { revisionId: channel.current, usable: false, reasons: [error.message] };
    }
  }

  const references = (state, id) => Object.entries(state.channels)
    .filter(([, c]) => c.current === id).map(([name]) => name).sort(compare);
  const children = (state, id) => Object.values(state.revisions)
    .filter((r) => r.parents.some((p) => p.revisionId === id)).map((r) => r.id).sort(compare);

  function transition(action, to, apply) {
    return async (id, { actor, reason, ...options }) => {
      await permitPerson(action, actor);
      words(reason, 'reason');
      return commit((s) => {
        const r = get(s.revisions, id, 'unknown-revision');
        const impact = { activeReferences: references(s, id), dependents: children(s, id) };
        apply(s, r, { actor, reason, ...options }, impact);
        move(r, to);
        touch(r);
        record(s, action, actor, { revision: id, reason });
        return impact;
      });
    };
  }

  const archive = transition('archive', 'archived', (s, r, o, impact) => {
    ensure(!impact.activeReferences.length || o.acknowledgeReferences === true, 'in-use',
      impact.activeReferences.join(', '));
    r.archive = { actor: o.actor, reason: o.reason, at: now(), restorable: o.restorable !== false, ...impact };
  });
  const restore = transition('restore', 'unverified', (s, r) => {
    ensure(r.state === 'archived' && r.archive.restorable, 'invalid-transition', 'not restorable');
  });
  const deprecate = transition('deprecate', 'deprecated', () => {});
  const recordRevocation = transition('revoke', 'revoked', (s, r, o, impact) => {
    r.revocation = { actor: o.actor, reason: o.reason, at: now(), ...impact };
    // Registering the same files again must not bring them back.
    for (const d of weightDigests(r)) s.revokedDigests[d] = r.id;
  });

  /** Taking a model out of use must not depend on being able to write that it was. */
  async function revoke(id, options) {
    await permitPerson('revoke', options.actor);
    words(options.reason, 'reason');
    // Applied here from now on, so that nothing is served while the record waits to be written.
    const already = unwritten.has(id);
    unwritten.add(id);
    try {
      const impact = await recordRevocation(id, options);
      unwritten.delete(id);
      return impact;
    } catch (error) {
      // Only a refusal of the request itself takes it back: any failure to write leaves it applied.
      if (!already && ['not-authorised', 'invalid-input', 'unknown-revision', 'invalid-transition'].includes(error.code))
        unwritten.delete(id);
      throw error;
    }
  }

  /** Files that only archived or revoked revisions still name. Listed, never deleted. */
  async function orphans() {
    const state = await load();
    const live = new Set();
    const retired = new Map();
    for (const r of Object.values(state.revisions))
      for (const a of r.artifacts) {
        const name = `${a.root}/${a.path}`;
        if (['archived', 'revoked'].includes(r.state)) retired.set(name, { root: a.root, path: a.path });
        else live.add(name);
      }
    return [...retired].filter(([name]) => !live.has(name)).map(([, v]) => v);
  }

  async function show(id) {
    const state = await load();
    const r = get(state.revisions, id, 'unknown-revision');
    const ancestors = ancestorsOf(state, r);
    const revokedAncestors = blockedBy(state, r);
    // Four separate facts. None of them authorises a use: only resolve() answers that, at the time.
    const standingView = {
      revokedDirectly: r.state === 'revoked' || unwritten.has(r.id),
      blockedByAncestors: revokedAncestors,
      reviewRequired: [...new Set([...revokedAncestors.map(() => 'ancestor-revoked'), ...ancestors
        .filter((a) => ['deprecated', 'archived', 'unverified'].includes(a.state)).map((a) => `ancestor-${a.state}`)])]
        .sort(compare),
    };
    return { ...r, standing: standingView, restrictions: restrictions(state, r), children: children(state, id),
      references: references(state, id),
      previousVersions: Object.values(state.revisions)
        .filter((o) => o.modelId === r.modelId && o.sequence < r.sequence)
        .sort((a, b) => a.sequence - b.sequence).map((o) => ({ id: o.id, version: o.version })),
      // A link is verified only if the provenance check of the child names the parent.
      lineage: r.parents.map((p) => ({ ...p,
        verified: r.checks?.provenance.verifiedParents?.includes(p.revisionId) === true })) };
  }

  async function diff(a, b) {
    const state = await load();
    const [x, y] = [a, b].map((id) => get(state.revisions, id, 'unknown-revision'));
    const fields = (r) => ({ ...r.declared, artifacts: r.artifacts, parents: r.parents, version: r.version });
    const [l, m] = [fields(x), fields(y)];
    return [...new Set([...Object.keys(l), ...Object.keys(m)])].sort(compare)
      .filter((k) => canonical(l[k] ?? null) !== canonical(m[k] ?? null))
      .map((field) => ({ field, from: l[field] ?? null, to: m[field] ?? null }));
  }

  async function search(filter = {}, { limit = 50, after } = {}) {
    ensure(Number.isInteger(limit) && limit >= 1 && limit <= 500, 'invalid-input', 'limit');
    const state = await load();
    const accepted = {
      name: (r, m, v) => m.name.toLowerCase().includes(String(v).toLowerCase()),
      family: (r, m, v) => m.familyId === v,
      model: (r, m, v) => m.id === v,
      architecture: (r, m, v) => r.declared.architecture === v,
      framework: (r, m, v) => r.declared.framework === v,
      format: (r, m, v) => r.declared.format === v || r.artifacts.some((a) => a.format === v),
      task: (r, m, v) => r.declared.tasks?.includes(v) === true,
      modality: (r, m, v) => Object.values(r.declared.modalities ?? {}).some((list) => list.includes(v)),
      version: (r, m, v) => r.version === v,
      state: (r, m, v) => r.state === v,
      origin: (r, m, v) => r.declared.origin.type === v,
      license: (r, m, v) => r.declared.license === v,
      campaign: (r, m, v) => r.declared.origin.campaignId === v,
      parent: (r, m, v) => r.parents.some((p) => p.revisionId === v),
      qualifiedUnder: (r, m, v) => r.qualifications.findLast((q) => q.policy === v)?.passed === true,
      channel: (r, m, v) => state.channels[key(m.id, v)]?.current === r.id,
    };
    for (const name of Object.keys(filter)) ensure(Object.hasOwn(accepted, name), 'unknown-field', name);
    const order = (r) => [state.models[r.modelId].name, r.modelId, String(r.sequence).padStart(12, '0')].join('\u0000');
    const matches = Object.values(state.revisions)
      .filter((r) => Object.entries(filter).every(([name, v]) => accepted[name](r, state.models[r.modelId], v)))
      .sort((a, b) => compare(order(a), order(b)))
      .filter((r) => after === undefined || compare(order(r), after) > 0);
    const page = matches.slice(0, limit);
    return { items: page.map((r) => ({ id: r.id, modelId: r.modelId, name: state.models[r.modelId].name,
      version: r.version, state: r.state })), next: matches.length > limit ? order(page.at(-1)) : null };
  }

  const history = async () => (await load()).journal;
  const channel = async (modelId, name) => get((await load()).channels, key(modelId, name), 'unknown-channel');

  return { addFamily, addModel, register, verify, addEvidence, definePolicy, qualify, recommend, approve,
    excludeEvidence, defineChannel, promote, rollback, resolve, deprecate, archive, restore, revoke, orphans, show, diff,
    search, history, channel, health, anchoring, reanchor };
}
