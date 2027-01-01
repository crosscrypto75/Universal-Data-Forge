// Non-regression for DOT-UFD-001 D-012-01 to 03 and COR-003. Real files; SIMULATED authority, benchmarks,
// provenance and rights.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModelRegistry, memoryStore } from '../src/model-registry/index.mjs';
import { alice, policy, setup } from '../test-support/registry-fixtures.mjs';

const latency = (extra) => policy({ version: 't', criteria: [{ metric: 'latency', unit: 'ms', ...extra }] });
const regression = latency({ hardwareBound: true, maxRegression: 0, direction: 'lower' });
const ms = (value, unit = 'ms') => (value === undefined ? {} : { latency: { value, unit } });

async function pair(definition) {
  const c = await setup();
  await c.prepared();
  await c.registry.definePolicy(definition, alice);
  const base = await c.revision('plants', 'base');
  const next = await c.revision('plants', 'next');
  await c.registry.verify(next.id, alice);
  const add = (rev, value, hardware, unit) => c.registry.addEvidence(rev.id,
    c.benchmark(rev, 1, { metrics: ms(value, unit), ...(hardware ? { hardware: { id: hardware } } : {}) }), alice);
  const judge = async () => (await c.registry.qualify(next.id,
    { policy: 'release@t', baseline: base.id, ...alice }));
  return { c, base, next, add, judge };
}

test('D-012-01: every comparable result must carry a mandatory measure, in its unit', async () => {
  for (const [values, outcome] of [[[[50], [60]], 'satisfied'], [[[50], []], 'not-measured'],
    [[[50], [60, 's']], 'not-measured'], [[[], []], 'not-measured'], [[[150], []], 'not-satisfied']]) {
    const p = await pair(latency({ max: 100 }));
    for (const [value, unit] of values) await p.add(p.next, value, 'A', unit);
    const verdict = await p.judge();
    assert.equal(verdict.criteria[0].outcome, outcome, JSON.stringify(values));
    assert.equal(verdict.passed, outcome === 'satisfied');
  }
  const optional = await pair(policy({ version: 't', criteria: [{ metric: 'accuracy', unit: 'ratio', min: 0.5 },
    { metric: 'latency', unit: 'ms', max: 100, mandatory: false }] }));
  await optional.add(optional.next, 50, 'A');
  await optional.c.registry.addEvidence(optional.next.id, optional.c.benchmark(optional.next, 0.9), alice);
  const verdict = await optional.judge();
  assert.equal(verdict.criteria[1].outcome, 'not-measured');
});

test('D-012-02: a regression is judged on the same machine only, and a missing pair is not a success', async () => {
  for (const [base, next, outcome] of [
    [{ A: 100, B: 10 }, { A: 100, B: 10 }, 'satisfied'],
    [{ A: 100, B: 10 }, { A: 100, B: 11 }, 'not-satisfied'],
    [{ A: 100 }, { A: 100, B: 10 }, 'not-measured'],
    [{ A: 100 }, { A: 101, B: 10 }, 'not-satisfied'],
    [{ A: 100, C: 1 }, { A: 100 }, 'satisfied'],
  ]) {
    const p = await pair(regression);
    for (const [hardware, value] of Object.entries(base)) await p.add(p.base, value, hardware);
    for (const [hardware, value] of Object.entries(next)) await p.add(p.next, value, hardware);
    assert.equal((await p.judge()).criteria[0].outcome, outcome, JSON.stringify([base, next]));
  }
  const unknown = await pair(regression);
  await unknown.add(unknown.base, 5);
  await unknown.add(unknown.next, 5);
  assert.equal((await unknown.judge()).criteria[0].outcome, 'not-measured');
});

test('evidence which cannot be read blocks, for the candidate and for its baseline', async () => {
  for (const side of ['next', 'base']) {
    const p = await pair(regression);
    await p.add(p.base, 5, 'A');
    await p.add(p.next, 5, 'A');
    await p.c.registry.addEvidence(p[side].id, 'gone', alice);
    const verdict = await p.judge();
    assert.equal(verdict.passed, false);
    assert.ok(verdict.blockers.includes('evidence-unavailable'), side);
  }
});

test('D-012-03: after reopening, an unanchored head is reported until it is anchored again', async () => {
  const store = memoryStore();
  let head = null;
  let down = true;
  const anchor = { latest: async () => head,
    record: async (value) => { if (down) throw new Error('down'); head = value; } };
  const c = await setup({ store, anchor });
  await c.model();
  const reopened = createModelRegistry(c.deps);
  assert.equal(reopened.health().anchored, false);
  assert.equal(reopened.anchoring().state, 'unknown');
  await reopened.history();
  assert.equal(reopened.health().anchored, false);
  assert.equal(reopened.anchoring().state, 'pending');
  down = false;
  assert.equal((await reopened.reanchor(alice)).state, 'anchored');
  assert.equal(reopened.health().anchored, true);
  assert.equal((await reopened.history()).at(-1).type, 'anchor-resumed');
});

test('a revocation that cannot be written still applies here, to descendants and same weights', async () => {
  const inner = memoryStore();
  let full = false;
  const store = { read: inner.read, transaction: async (work) => {
    if (full) throw Object.assign(new Error('store-full'), { code: 'store-full' });
    return inner.transaction(work);
  } };
  const c = await setup({ store });
  await c.prepared();
  const parent = await c.approved('plants', 'a');
  const child = await c.revision('plants', 'b', { parents: [{ revisionId: parent.id, relation: 'derived-from' }] });
  await c.registry.promote('plants', 'production', parent.id, { ...alice, expected: null });
  full = true;
  await assert.rejects(c.registry.revoke(parent.id, { actor: 'bot', reason: 'r' }), { code: 'not-authorised' });
  assert.equal((await c.registry.resolve('plants', 'production')).usable, true);
  await assert.rejects(c.registry.revoke(parent.id, { ...alice, reason: 'urgent' }), { code: 'store-full' });
  assert.equal((await c.registry.resolve('plants', 'production')).usable, false);
  assert.deepEqual((await c.registry.show(parent.id)).standing.revokedDirectly, true);
  const derived = await c.registry.show(child.id);
  assert.equal(derived.standing.revokedDirectly, false);
  assert.deepEqual(derived.standing.blockedByAncestors, [parent.id]);
  assert.deepEqual(derived.standing.reviewRequired, ['ancestor-revoked']);
  assert.deepEqual(c.registry.anchoring().unwrittenRevocations, [parent.id]);
  full = false;
  await c.registry.revoke(parent.id, { ...alice, reason: 'urgent' });
  assert.deepEqual(c.registry.anchoring().unwrittenRevocations, []);
});

test('review: revoked weights block the descendants of every revision holding them', async () => {
  const c = await setup();
  await c.prepared();
  const first = await c.approved('plants', 'a');
  await c.model('copies');
  const twin = await c.revision('copies', 'a', { content: 'plants a' });
  const child = await c.revision('plants', 'child', { parents: [{ revisionId: twin.id, relation: 'derived-from' }] });
  await c.registry.revoke(first.id, { ...alice, reason: 'r' });
  const shown = await c.registry.show(child.id);
  assert.ok(shown.restrictions.includes('ancestor-revoked'));
  assert.deepEqual(shown.standing.blockedByAncestors, [twin.id]);
});

test('review: a slow or older anchoring never vouches for a newer head', async () => {
  let head = null;
  const waiting = [];
  let hold = false;
  const anchor = { latest: async () => head, record: async (value) => {
    if (hold === 'fail') throw new Error('down');
    if (hold) await new Promise((resolve) => waiting.push(resolve));
    head = value;
  } };
  const c = await setup({ anchor });
  await c.model();
  hold = true;
  const first = c.registry.addFamily({ id: 'f1', name: 'one' }, alice);
  while (!waiting.length) await new Promise((resolve) => setTimeout(resolve, 5));
  hold = 'fail';
  await c.registry.addFamily({ id: 'f2', name: 'two' }, alice);
  waiting[0]();
  await first;
  assert.equal(c.registry.health().anchored, false);
  assert.equal(c.registry.anchoring().state, 'pending');
});

test('review: a revocation stays applied when the store or the history cannot be read', async () => {
  const inner = memoryStore();
  let broken = false;
  const store = { read: async () => {
    if (broken) throw new Error('unreadable');
    return inner.read();
  }, transaction: async (work) => {
    if (broken) throw new Error('unwritable');
    return inner.transaction(work);
  } };
  const c = await setup({ store });
  await c.prepared();
  const first = await c.approved('plants', 'a');
  await c.model('copies');
  const twin = await c.revision('copies', 'a', { content: 'plants a' });
  broken = true;
  await assert.rejects(c.registry.revoke(first.id, { ...alice, reason: 'r' }), /unreadable/);
  broken = false;
  assert.ok((await c.registry.show(twin.id)).restrictions.includes('revoked-weights'));
});

test('review: unreadable answers and unnamed machines never give a pass', async () => {
  for (const garbled of [{}, 'oops', { error: 'timeout' }]) {
    const p = await pair(latency({ max: 100 }));
    await p.add(p.next, 50, 'A');
    p.c.world.results.set('garbled', garbled);
    await p.c.registry.addEvidence(p.next.id, 'garbled', alice);
    assert.equal((await p.judge()).passed, false, JSON.stringify(garbled));
  }
  for (const hardware of [{}, { cpu: null, gpu: null }, 'unknown']) {
    const p = await pair(regression);
    for (const rev of [p.base, p.next])
      await p.c.registry.addEvidence(rev.id, p.c.benchmark(rev, 1, { metrics: ms(5), hardware }), alice);
    assert.equal((await p.judge()).criteria[0].outcome, 'not-measured', JSON.stringify(hardware));
  }
});

test('cycle 3: a late older anchoring is never reported as anchored', async () => {
  const log = [];
  let hold = null;
  let release;
  const anchor = { latest: async () => log.at(-1) ?? null, record: async (value) => {
    if (hold) { const wait = hold; hold = null; await wait; }
    log.push(value);
  } };
  const c = await setup({ anchor });
  await c.model();
  assert.equal(c.registry.health().anchored, true);
  hold = new Promise((resolve) => { release = resolve; });
  const slow = c.registry.addModel({ id: 'a', name: 'a' }, alice);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await c.registry.addModel({ id: 'b', name: 'b' }, alice);
  // A write is still out: nothing is claimed, although the anchor holds the head for now.
  assert.equal(c.registry.health().anchored, false);
  release();
  await slow;
  await c.registry.history();
  assert.equal(c.registry.health().anchored, false);
  assert.equal(c.registry.anchoring().state, 'pending');
  assert.notEqual(c.registry.anchoring().anchoredHead, c.registry.anchoring().localHead);
  assert.equal((await c.registry.reanchor(alice)).state, 'anchored');
});

test('cycle 3: a result without a valid digest can be set aside by a person, and only that', async () => {
  const c = await setup();
  await c.prepared();
  const a = await c.approved('plants', 'a');
  await c.registry.promote('plants', 'production', a.id, { ...alice, expected: null });
  const bad = { metrics: { accuracy: { value: 0.1, unit: 'ratio' } } };
  c.world.results.set('no-digest', bad);
  await c.registry.addEvidence(a.id, 'no-digest', alice);
  assert.equal((await c.registry.resolve('plants', 'production')).usable, false);
  const why = { reason: 'produced without a file digest' };
  await assert.rejects(c.registry.excludeEvidence(a.id, 'no-digest', { actor: 'bot', ...why }),
    { code: 'not-authorised' });
  await assert.rejects(c.registry.excludeEvidence(a.id, a.assessment && 'result-1', { ...alice, ...why }),
    { code: 'invalid-input' });
  c.world.results.delete('no-digest');
  await assert.rejects(c.registry.excludeEvidence(a.id, 'no-digest', { ...alice, ...why }), { code: 'unavailable' });
  c.world.results.set('no-digest', bad);
  await c.registry.excludeEvidence(a.id, 'no-digest', { ...alice, ...why });
  assert.equal((await c.registry.resolve('plants', 'production')).usable, true);
  const shown = await c.registry.show(a.id);
  assert.ok(shown.evidence.includes('no-digest'));
  assert.equal(shown.excluded[0].actor, 'alice');
  assert.equal((await c.registry.history()).at(-1).type, 'evidence-excluded');
  // Once it names these weights it is evidence again, and an unfavourable one counts.
  c.world.results.set('no-digest', { ...c.world.results.get('result-1'), ...bad, artifactSha256: a.weights });
  assert.equal((await c.registry.resolve('plants', 'production')).usable, false);
});

test('cycle 3: an excluded result never satisfies a criterion, and the corrected one is judged again', async () => {
  const c = await setup();
  await c.prepared();
  const n = await c.revision('plants', 'n');
  await c.registry.verify(n.id, alice);
  c.world.results.set('no-digest', { metrics: { accuracy: { value: 0.99, unit: 'ratio' } } });
  await c.registry.addEvidence(n.id, 'no-digest', alice);
  const judge = () => c.registry.qualify(n.id, { policy: 'release@1', ...alice });
  assert.equal((await judge()).passed, false);
  await c.registry.excludeEvidence(n.id, 'no-digest', { ...alice, reason: 'names no file' });
  const alone = await judge();
  assert.equal(alone.passed, false);
  assert.equal(alone.criteria[0].outcome, 'not-measured');
  await c.registry.addEvidence(n.id, c.benchmark(n, 0.9), alice);
  assert.equal((await judge()).passed, true);
});

test('cycle 3: an exclusion which the journal does not record is refused', async () => {
  const c = await setup();
  await c.prepared();
  const a = await c.approved('plants', 'a');
  await c.deps.store.transaction((s) => {
    s.revisions[a.id].excluded = [{ reference: 'result-1', resultDigest: 'x' }];
  });
  await assert.rejects(c.registry.history(), { code: 'corrupt-revision' });
});
