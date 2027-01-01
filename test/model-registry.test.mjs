// Unit and failure tests. Files are real; authority, provenance, rights and benchmarks are SIMULATED.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { link, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { STATES, createModelRegistry, fileStore, memoryStore } from '../src/model-registry/index.mjs';
import { move } from '../src/model-registry/machines.mjs';
import { EVAL, alice, policy, setup, sha } from '../test-support/registry-fixtures.mjs';

const rejects = (promise, code, detail) => assert.rejects(promise,
  (error) => error.code === code && (!detail || detail.test(error.message)));
const to = (c, id, expected) => c.registry.promote('plants', 'production', id, { ...alice, expected });

test('registration keeps declared metadata, several artifacts and no invented fields', async () => {
  const c = await setup();
  await c.registry.addFamily({ id: 'vision', name: 'Vision' }, alice);
  await c.registry.addModel({ id: 'plants', name: 'Plants', familyId: 'vision' }, alice);
  const rev = await c.revision('plants', '1.0', { declared: { architecture: 'linear', format: 'custom',
    modalities: { input: ['image'], output: ['label'] }, license: 'Apache-2.0' } });
  const shown = await c.registry.show(rev.id);
  assert.equal(shown.state, 'unverified');
  assert.equal(shown.artifacts.length, 2);
  assert.equal(shown.declared.framework, undefined);
  assert.equal(shown.checks, null);
  const base = { modelId: 'plants', version: '2', artifacts: rev.artifacts, declared: { origin: { type: 'local-import' } } };
  await rejects(c.registry.register({ ...base, declared: { origin: { type: 'local-import' }, accuracy: 1 } }, alice), 'unknown-field');
  await rejects(c.registry.register({ ...base, declared: { origin: { type: 'local-import' },
    training: { api_key: 'x' } } }, alice), 'secret-in-metadata');
  await rejects(c.registry.register(base, { actor: 'mallory' }), 'not-authorised');
  await rejects(c.registry.register({ ...base, modelId: 'nothing' }, alice), 'unknown-model');
});

test('revisions are immutable and duplicates are detected', async () => {
  const c = await setup();
  await c.model();
  await c.model('copy', 'Copy');
  const rev = await c.revision('plants', '1.0');
  const input = { modelId: 'plants', version: '1.0', artifacts: rev.artifacts,
    declared: { origin: { type: 'local-import' }, tasks: ['classification'] } };
  await rejects(c.registry.register(input, alice), 'duplicate-revision');
  await rejects(c.registry.register({ ...input, declared: { origin: { type: 'pretrained' } } }, alice), 'version-taken');
  await rejects(c.registry.register({ ...input, version: '1.1' }, alice), 'duplicate-weights');
  const elsewhere = await c.registry.register({ ...input, modelId: 'copy' }, alice);
  assert.deepEqual(elsewhere.sameWeightsAs, [rev.id]);
  input.artifacts[0].path = 'changed';
  assert.equal((await c.registry.show(rev.id)).artifacts.some((a) => a.path === 'changed'), false);
});

test('integrity distinguishes verified, modified, absent, inaccessible and unverified files', async () => {
  const c = await setup();
  await c.model();
  const rev = await c.revision('plants', '1');
  const extra = { role: 'documentation', root: 'elsewhere', path: 'a.md', sha256: sha('a') };
  const noDigest = { role: 'other', root: 'models', path: rev.path.replace('weights.bin', 'config.json') };
  const other = await c.registry.register({ modelId: 'plants', version: 'x',
    declared: { origin: { type: 'local-import' } }, artifacts: [extra, noDigest] }, alice);
  const checked = await c.registry.verify(other.id, alice);
  assert.deepEqual(checked.integrity.map((a) => a.status), ['inaccessible', 'unverified']);
  assert.equal(checked.state, 'unverified');
  assert.equal((await c.registry.verify(rev.id, alice)).state, 'registered');
  await writeFile(join(c.root, rev.path), 'tampered');
  const altered = await c.registry.verify(rev.id, alice);
  assert.ok(altered.integrity.some((a) => a.status === 'modified'));
  assert.equal(altered.state, 'unverified');
  await rm(join(c.root, rev.path));
  assert.ok((await c.registry.verify(rev.id, alice)).integrity.some((a) => a.status === 'absent'));
});

test('paths cannot leave their root, and links or junctions are refused', async () => {
  const c = await setup();
  await c.model();
  for (const path of ['../x', 'a/../../x', 'C:/x', '/x', 'a\\b', 'nul'])
    await rejects(c.registry.register({ modelId: 'plants', version: 'p', declared: { origin: { type: 'local-import' } },
      artifacts: [{ role: 'weights', root: 'models', path }] }, alice), 'unsafe-path');
  const outside = await setup();
  await outside.file('secret/weights.bin', 'outside');
  await symlink(join(outside.root, 'secret'), join(c.root, 'jump'), 'junction');
  const { id } = await c.registry.register({ modelId: 'plants', version: 'j', declared: { origin: { type: 'local-import' } },
    artifacts: [{ role: 'weights', root: 'models', path: 'jump/weights.bin', sha256: sha('outside') }] }, alice);
  const result = await c.registry.verify(id, alice);
  assert.equal(result.integrity[0].status, 'refused');
  assert.equal(result.state, 'unverified');
});

test('lineage handles several parents, and refuses incoherent ones', async () => {
  const c = await setup();
  await c.model();
  const a = await c.revision('plants', 'a');
  const b = await c.revision('plants', 'b');
  const merged = await c.revision('plants', 'm', { parents: [{ revisionId: a.id, relation: 'merged-from' },
    { revisionId: b.id, relation: 'merged-from' }] });
  assert.deepEqual((await c.registry.show(a.id)).children, [merged.id]);
  assert.deepEqual((await c.registry.show(merged.id)).lineage.map((p) => p.verified), [false, false]);
  const bad = { modelId: 'plants', version: 'q', declared: { origin: { type: 'quantization' } } };
  await rejects(c.registry.register({ ...bad, artifacts: a.artifacts,
    parents: [{ revisionId: a.id, relation: 'quantized-from' }] }, alice), 'duplicate-weights');
  await c.model('other', 'Other');
  await rejects(c.registry.register({ ...bad, modelId: 'other', artifacts: a.artifacts,
    parents: [{ revisionId: a.id, relation: 'quantized-from' }] }, alice), 'incoherent-lineage');
  await rejects(c.registry.register({ ...bad, artifacts: a.artifacts,
    parents: [{ revisionId: 'rev-unknown', relation: 'derived-from' }] }, alice), 'duplicate-weights');
});

test('a cycle written into the store is detected', async () => {
  const store = memoryStore();
  const c = await setup({ store });
  await c.model();
  const a = await c.revision('plants', 'a');
  const b = await c.revision('plants', 'b', { parents: [{ revisionId: a.id, relation: 'derived-from' }] });
  await store.transaction((s) => { s.revisions[a.id].parents = [{ revisionId: b.id, relation: 'derived-from' }]; });
  await assert.rejects(c.registry.show(a.id), (e) => ['corrupt-revision', 'lineage-cycle'].includes(e.code));
});

test('only declared transitions exist and revocation has no way out', async () => {
  for (const [from, target] of [['unverified', 'approved'], ['registered', 'approved'], ['rejected', 'approved'],
    ['revoked', 'registered'], ['revoked', 'unverified'], ['archived', 'approved'], ['deprecated', 'approved']])
    assert.throws(() => move({ state: from }, target), { code: 'invalid-transition' });
  assert.deepEqual(STATES.revoked, []);
});

test('qualification succeeds, or is refused for a low or missing metric', async () => {
  const c = await setup();
  await c.prepared();
  const good = await c.qualified('plants', 'good', 0.9);
  assert.equal(good.assessment.passed, true);
  assert.equal(good.assessment.criteria[0].outcome, 'satisfied');
  const bad = await c.qualified('plants', 'bad', 0.5);
  assert.deepEqual(bad.assessment.blockers, ['not-satisfied:accuracy']);
  assert.equal((await c.registry.show(bad.id)).state, 'rejected');
  await rejects(c.registry.approve(bad.id, { policy: 'release@1', digest: bad.assessment.digest, ...alice }), 'not-qualified');
  await rejects(to(c, bad.id, null), 'not-approved');
  await c.registry.definePolicy(policy({ version: '2', criteria: [{ metric: 'latency', unit: 'ms', max: 10 },
    { metric: 'f1', min: 0.5, mandatory: false }, { metric: 'wer', max: 1, tasks: ['audio'] }] }), alice);
  const verdict = await c.registry.qualify(good.id, { policy: 'release@2', ...alice });
  assert.deepEqual(verdict.criteria.map((x) => x.outcome), ['not-measured', 'not-measured', 'not-applicable']);
  assert.deepEqual(verdict.blockers, ['not-measured:latency']);
});

test('results from other conditions, models or the final test are not used', async () => {
  const c = await setup();
  await c.prepared();
  const rev = await c.revision('plants', '1');
  await c.registry.verify(rev.id, alice);
  c.world.sealed.add(sha('sealed'));
  for (const extra of [{ dataset: { id: 'plants', version: 'v2' } }, { protocol: { id: 'accuracy', version: '2' } },
    { evaluationSha256: sha('other') }, { artifactSha256: sha('other') }, { stage: 'final-test' },
    { evaluationSha256: sha('sealed') }, { metrics: { accuracy: { value: 0.99, unit: 'percent' } } }])
    await c.registry.addEvidence(rev.id, c.benchmark(rev, 0.99, extra), alice);
  const verdict = await c.registry.qualify(rev.id, { policy: 'release@1', ...alice });
  assert.equal(verdict.passed, false);
  assert.equal(verdict.criteria[0].outcome, 'not-measured');
  assert.deepEqual([...new Set(verdict.refusedEvidence.map((r) => r.reason))].sort(),
    ['another-model', 'not-comparable', 'protected-evaluation']);
});

test('a regression is judged against a comparable baseline only', async () => {
  const c = await setup();
  await c.prepared();
  const base = await c.qualified('plants', 'base', 0.95);
  await c.registry.definePolicy(policy({ version: '2',
    criteria: [{ metric: 'accuracy', maxRegression: 0.02, direction: 'higher' }] }), alice);
  const worse = await c.qualified('plants', 'worse', 0.9);
  const run = (id, baseline) => c.registry.qualify(id, { policy: 'release@2', baseline, ...alice });
  assert.deepEqual((await run(worse.id, base.id)).blockers, ['not-satisfied:accuracy']);
  assert.deepEqual((await run(worse.id)).blockers, ['not-measured:accuracy']);
  const close = await c.qualified('plants', 'close', 0.94);
  assert.equal((await run(close.id, base.id)).passed, true);
});

test('absent or invalid provenance and incompatible rights block qualification', async () => {
  const c = await setup();
  await c.prepared();
  for (const status of ['absent', 'unverified', 'invalid-signature', 'truncated-history']) {
    const rev = await c.revision('plants', status);
    c.world.provenance[rev.id] = status;
    await c.registry.verify(rev.id, alice);
    await c.registry.addEvidence(rev.id, c.benchmark(rev, 0.9), alice);
    assert.deepEqual((await c.registry.qualify(rev.id, { policy: 'release@1', ...alice })).blockers,
      [`provenance-${status}`]);
  }
  for (const outcome of ['denied', 'review-required', 'unknown']) {
    c.world.rights.inference = outcome;
    assert.deepEqual((await c.qualified('plants', outcome, 0.9)).assessment.blockers, ['rights-inference']);
  }
});

test('without a rights or provenance authority nothing qualifies', async () => {
  const c = await setup({ rights: undefined, provenance: undefined });
  await c.prepared();
  assert.deepEqual((await c.qualified('plants', '1', 0.9)).assessment.blockers,
    ['provenance-absent', 'rights-inference']);
});

test('approval is a human decision on exactly what was examined', async () => {
  const c = await setup();
  await c.prepared();
  const rev = await c.qualified('plants', '1', 0.9);
  const options = { policy: 'release@1', digest: rev.assessment.digest };
  await c.registry.recommend(rev.id, { by: 'bot', reason: 'best score' });
  assert.equal((await c.registry.show(rev.id)).state, 'qualified');
  await rejects(c.registry.approve(rev.id, { ...options, actor: 'bot' }), 'not-authorised', /person/);
  await rejects(c.registry.approve(rev.id, { ...options, digest: sha('x'), ...alice }), 'approval-stale');
  await c.registry.addEvidence(rev.id, c.benchmark(rev, 0.91), alice);
  await rejects(c.registry.approve(rev.id, { ...options, ...alice }), 'approval-stale');
});

test('new evidence, changed rights or altered files make an approval obsolete', async () => {
  const c = await setup();
  await c.prepared();
  const rev = await c.approved('plants', '1', 0.9);
  await to(c, rev.id, null);
  await c.registry.addEvidence(rev.id, c.benchmark(rev, 0.92), alice);
  assert.match((await c.registry.resolve('plants', 'production')).reasons[0], /approval-stale/);
  const again = await c.registry.qualify(rev.id, { policy: 'release@1', ...alice });
  await c.registry.approve(rev.id, { policy: 'release@1', digest: again.digest, ...alice });
  assert.equal((await c.registry.resolve('plants', 'production')).usable, true);
  c.world.rights.inference = 'denied';
  assert.match((await c.registry.resolve('plants', 'production')).reasons[0], /rights-inference/);
  delete c.world.rights.inference;
  await writeFile(join(c.root, rev.path), 'x');
  assert.match((await c.registry.resolve('plants', 'production')).reasons[0], /integrity/);
});

test('promotion, refused promotion, rollback and history', async () => {
  const c = await setup();
  await c.prepared();
  const one = await c.approved('plants', '1', 0.9);
  const two = await c.approved('plants', '2', 0.93);
  const three = await c.qualified('plants', '3', 0.95);
  await rejects(to(c, three.id, null), 'not-approved');
  assert.deepEqual(await to(c, one.id, null), { channel: 'production', current: one.id, previous: null, deployed: false });
  await to(c, two.id, one.id);
  await rejects(c.registry.rollback('plants', 'production', three.id, { ...alice, expected: two.id }), 'invalid-input');
  await c.registry.rollback('plants', 'production', one.id, { ...alice, expected: two.id });
  assert.deepEqual((await c.registry.channel('plants', 'production')).history.map((h) => h.action),
    ['promote', 'promote', 'rollback']);
  assert.equal((await c.registry.show(two.id)).state, 'approved');
});

test('a rollback cannot pass a restriction that appeared since the approval', async () => {
  const c = await setup();
  await c.prepared();
  const one = await c.approved('plants', '1', 0.9);
  const two = await c.approved('plants', '2', 0.93);
  await to(c, one.id, null);
  await to(c, two.id, one.id);
  const back = () => c.registry.rollback('plants', 'production', one.id, { ...alice, expected: two.id });
  c.world.rights[`${one.id}:inference`] = 'denied';
  await rejects(back(), 'not-qualified', /rights-inference/);
  delete c.world.rights[`${one.id}:inference`];
  await c.registry.revoke(one.id, { ...alice, reason: 'licence withdrawn' });
  await rejects(back(), 'restricted', /revoked/);
  assert.equal((await c.registry.channel('plants', 'production')).current, two.id);
});

test('concurrent promotions cannot both succeed', async () => {
  const c = await setup();
  await c.prepared();
  const one = await c.approved('plants', '1', 0.9);
  const two = await c.approved('plants', '2', 0.93);
  const other = createModelRegistry(c.deps);
  const outcomes = await Promise.allSettled([to(c, one.id, null),
    other.promote('plants', 'production', two.id, { ...alice, expected: null })]);
  assert.deepEqual(outcomes.map((o) => o.status).sort(), ['fulfilled', 'rejected']);
  assert.equal((await c.registry.channel('plants', 'production')).history.length, 1);
});

test('a revision revoked while it is being promoted is not promoted', async () => {
  let during;
  const c = await setup();
  const registry = createModelRegistry({ ...c.deps, storage: { inspect: async (r) => {
    const result = await c.deps.storage.inspect(r);
    await during?.();
    return result;
  } } });
  await c.prepared();
  const rev = await c.approved('plants', '1', 0.9);
  during = async () => { during = null; await c.registry.revoke(rev.id, { ...alice, reason: 'incident' }); };
  await rejects(registry.promote('plants', 'production', rev.id, { ...alice, expected: null }), 'concurrent-change');
  assert.equal((await c.registry.channel('plants', 'production')).current, null);
});

test('one revision serves several channels; judging it for one does not remove it from another', async () => {
  const c = await setup();
  await c.prepared();
  const rev = await c.approved('plants', '1', 0.9);
  await to(c, rev.id, null);
  await c.registry.definePolicy(policy({ id: 'strict', criteria: [{ metric: 'accuracy', min: 0.99 }] }), alice);
  await c.registry.qualify(rev.id, { policy: 'strict@1', ...alice });
  assert.equal((await c.registry.show(rev.id)).state, 'approved');
  assert.equal((await c.registry.resolve('plants', 'production')).usable, true);
});

test('revocation reaches derived models and the same files registered again', async () => {
  const c = await setup();
  await c.prepared();
  const base = await c.approved('plants', 'base', 0.9);
  const child = await c.approved('plants', 'child', 0.92, { parents: [{ revisionId: base.id, relation: 'fine-tuned-from' }] });
  await to(c, child.id, null);
  const impact = await c.registry.revoke(base.id, { ...alice, reason: 'poisoned data' });
  assert.deepEqual(impact.dependents, [child.id]);
  assert.match((await c.registry.resolve('plants', 'production')).reasons[0], /ancestor-revoked/);
  await c.model('again', 'Again');
  const copy = await c.registry.register({ modelId: 'again', version: '1', artifacts: base.artifacts,
    declared: { origin: { type: 'local-import' } } }, alice);
  assert.deepEqual((await c.registry.show(copy.id)).restrictions, ['revoked-weights']);
  await rejects(c.registry.restore(base.id, { ...alice, reason: 'oops' }), 'invalid-transition');
  await rejects(c.registry.archive(base.id, { ...alice, reason: 'hide' }), 'invalid-transition');
});

test('archiving needs a reason, respects active references and restores nothing by itself', async () => {
  const c = await setup();
  await c.prepared();
  const rev = await c.approved('plants', '1', 0.9);
  await to(c, rev.id, null);
  await rejects(c.registry.archive(rev.id, alice), 'invalid-input');
  await rejects(c.registry.archive(rev.id, { ...alice, reason: 'old' }), 'in-use');
  await c.registry.archive(rev.id, { ...alice, reason: 'old', acknowledgeReferences: true });
  assert.equal((await c.registry.resolve('plants', 'production')).usable, false);
  assert.equal((await c.registry.orphans()).length, 2);
  await readFile(join(c.root, rev.path));
  await c.registry.restore(rev.id, { ...alice, reason: 'needed' });
  await c.registry.verify(rev.id, alice);
  await c.registry.qualify(rev.id, { policy: 'release@1', ...alice });
  assert.equal((await c.registry.show(rev.id)).state, 'qualified', 'the old approval is not revived');
});

test('channel hardware limits refuse a model whose needs are too large or unstated', async () => {
  const c = await setup();
  await c.prepared({ constraints: { maxRamBytes: 100 } });
  const unknown = await c.approved('plants', 'u', 0.9);
  await rejects(to(c, unknown.id, null), 'incompatible', /unknown-minRamBytes/);
  const big = await c.approved('plants', 'b', 0.9, { declared: { hardware: { minRamBytes: 200 } } });
  await rejects(to(c, big.id, null), 'incompatible');
});

test('search filters and pages in a stable order', async () => {
  const c = await setup();
  await c.prepared();
  await c.approved('plants', '1', 0.9, { declared: { architecture: 'linear' } });
  await c.revision('plants', '2', { declared: { origin: { type: 'campaign', campaignId: 'c1' } } });
  await c.revision('plants', '3');
  const first = await c.registry.search({ task: 'classification' }, { limit: 2 });
  const second = await c.registry.search({ task: 'classification' }, { limit: 2, after: first.next });
  assert.deepEqual([...first.items, ...second.items].map((i) => i.version), ['1', '2', '3']);
  assert.equal(second.next, null);
  for (const [filter, n] of [[{ state: 'approved' }, 1], [{ architecture: 'linear' }, 1], [{ campaign: 'c1' }, 1],
    [{ origin: 'local-import' }, 2], [{ qualifiedUnder: 'release@1' }, 1], [{ name: 'PLANT' }, 3], [{ channel: 'production' }, 0]])
    assert.equal((await c.registry.search(filter)).items.length, n, JSON.stringify(filter));
  await rejects(c.registry.search({ colour: 'red' }), 'unknown-field');
  const [a, b] = first.items;
  assert.ok((await c.registry.diff(a.id, b.id)).some((d) => d.field === 'architecture'));
});

test('an interruption at any commit leaves nothing approved or promoted', async () => {
  let saved = memoryStore();
  let failing = false;
  const store = { read: () => saved.read(), transaction: (work) => saved.transaction((s) => {
    const result = work(s);
    if (failing) throw new Error('crash');
    return result;
  }) };
  const c = await setup({ store });
  await c.prepared();
  const rev = await c.qualified('plants', '1', 0.9);
  const approval = { policy: 'release@1', digest: rev.assessment.digest, ...alice };
  failing = true;
  await assert.rejects(c.registry.approve(rev.id, approval), /crash/);
  failing = false;
  assert.equal((await c.registry.show(rev.id)).state, 'qualified');
  await c.registry.approve(rev.id, approval);
  failing = true;
  await assert.rejects(to(c, rev.id, null), /crash/);
  failing = false;
  assert.equal((await c.registry.channel('plants', 'production')).current, null);
  await assert.rejects(createModelRegistry({ ...c.deps, storage: { inspect: async () => { throw new Error('gone'); } } })
    .qualify(rev.id, { policy: 'release@1', ...alice }), /gone/);
  await rejects(to(c, rev.id, null), 'not-approved');
});

test('the file store survives a restart, concurrent writers and detects corruption', async () => {
  const c = await setup();
  const directory = join(c.root, '.registry');
  const registry = createModelRegistry({ ...c.deps, store: fileStore(directory) });
  await Promise.all(Array.from({ length: 6 }, (_, i) =>
    createModelRegistry({ ...c.deps, store: fileStore(directory) }).addModel({ id: `m${i}`, name: 'm' }, alice)));
  assert.equal((await registry.history()).length, 6);
  await writeFile(join(directory, 'registry.lock'), '999999999');
  await registry.addModel({ id: 'after', name: 'after' }, alice);
  const file = join(directory, 'registry.json');
  await writeFile(file, (await readFile(file, 'utf8')).replace('"after"', '"other"'));
  await rejects(registry.history(), 'corrupt-store');
});

test('a consistently rewritten document is still caught by the journal and the anchor', async () => {
  const store = memoryStore();
  let head = null;
  const anchor = { latest: async () => head, record: async (h) => { head = h; } };
  const c = await setup({ store, anchor });
  await c.prepared();
  const rev = await c.approved('plants', '1', 0.9);
  await c.registry.revoke(rev.id, { ...alice, reason: 'incident' });
  const good = await store.read();
  const restore = () => store.transaction((s) => Object.assign(s, structuredClone(good)));
  await store.transaction((s) => { s.revisions[rev.id].state = 'approved'; s.revokedDigests = {}; });
  await rejects(c.registry.history(), 'corrupt-revision');
  await restore();
  await store.transaction((s) => { s.channels['plants/production'].current = rev.id; });
  await rejects(c.registry.history(), 'corrupt-history');
  await restore();
  await store.transaction((s) => { s.journal.pop(); s.revisions[rev.id].state = 'approved'; s.revisions[rev.id].approvals.forEach((a) => delete a.void); });
  await rejects(c.registry.history(), 'history-truncated');
});

test('a failing anchor is reported and does not undo a committed change', async () => {
  const c = await setup({ anchor: { latest: async () => null, record: async () => { throw new Error('down'); } } });
  await c.model();
  assert.equal((await c.registry.search()).items.length, 0);
  assert.deepEqual(c.registry.health(), { anchored: false, anchorError: 'down' });
});

test('requalifying identical evidence keeps the approval, new evidence asks for another', async () => {
  const c = await setup();
  await c.prepared();
  const rev = await c.approved('plants', '1', 0.9);
  const run = () => c.registry.qualify(rev.id, { policy: 'release@1', ...alice });
  await run();
  assert.equal((await c.registry.show(rev.id)).state, 'approved');
  await c.registry.addEvidence(rev.id, c.benchmark(rev, 0.93), alice);
  await run();
  assert.equal((await c.registry.show(rev.id)).state, 'qualified');
  await rejects(to(c, rev.id, null), 'not-approved');
});

test('revoked weights cannot come back under another role', async () => {
  const c = await setup();
  await c.prepared();
  const old = await c.approved('plants', 'old', 0.9);
  await c.registry.revoke(old.id, { ...alice, reason: 'incident' });
  const weights = old.artifacts[0];
  const { id } = await c.registry.register({ modelId: 'plants', version: 'disguised',
    declared: { origin: { type: 'local-import' } }, artifacts: [
      { ...weights, role: 'checkpoint' },
      { role: 'weights', ...await c.file('plants/disguised/w.bin', 'harmless') }] }, alice);
  assert.deepEqual((await c.registry.show(id)).restrictions, ['revoked-weights']);
});

test('nothing qualifies without at least one required measurement', async () => {
  const c = await setup();
  await c.prepared();
  await c.registry.definePolicy(policy({ id: 'audio', criteria: [{ metric: 'wer', max: 1, tasks: ['audio'] }] }), alice);
  const rev = await c.qualified('plants', '1', 0.9);
  const run = (id) => c.registry.qualify(id, { policy: 'audio@1', ...alice });
  assert.deepEqual((await run(rev.id)).blockers, ['nothing-required']);
  const silent = await c.qualified('plants', '2', 0.9, { declared: { tasks: [] } });
  assert.deepEqual((await run(silent.id)).blockers, ['not-measured:wer']);
});

test('a misspelled channel limit is refused, and an oversized store is never written', async () => {
  const c = await setup();
  await c.prepared();
  await rejects(c.registry.defineChannel({ modelId: 'plants', name: 'edge', policy: 'release@1',
    constraints: { maxRAMBytes: 1 } }, alice), 'invalid-input');
  const directory = join(c.root, '.small');
  const store = fileStore(directory, { maxBytes: 400 });
  await store.transaction((s) => { s.families.a = { name: 'a' }; });
  await rejects(store.transaction((s) => { s.families.b = { name: 'b'.repeat(500) }; }), 'store-full');
  assert.deepEqual(Object.keys((await store.read()).families), ['a']);
});
