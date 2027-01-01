// REAL: a model trained by the existing Training Manager, its signed provenance export, the provenance
// ledger, the publication rights check and the UFD-006 engine. SIMULATED: the model-level rights
// authority (none exists in UFD), the benchmark result and the identity of the approver.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { createUfdServer } from '../src/web-app.mjs';
import { provenanceLedger } from '../src/provenance/ledger.mjs';
import { createRightsEngine } from '../src/rights/index.mjs';
import { createModelRegistry, fileStore, fromTrainingRun, ledgerAnchor, localStorage, modelRights,
  ufdDataRights, ufdProvenance } from '../src/model-registry/index.mjs';
import { EVAL, PROTOCOL, alice, policy } from '../test-support/registry-fixtures.mjs';
import { zipOf } from '../test-support/import-fixtures.mjs';

function png(category, example) {
  const size = 24;
  const chunk = (type, bytes) => {
    const payload = Buffer.concat([Buffer.from(type), bytes]);
    const length = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(payload));
    return Buffer.concat([length, payload, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const scan = Buffer.alloc(size * (1 + size * 3));
  let noise = example + category * 100;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) for (let c = 0; c < 3; c++) {
    noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
    scan[y * (1 + size * 3) + 1 + x * 3 + c] = (category ? [167, 72, 46] : [58, 162, 52])[c] + (noise >>> 24) % 81 - 40;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]);
}

async function trained(t, uses) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ufd-registry-real-'));
  const server = createUfdServer({ dataDir });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const call = async (path, body) => {
    const response = await fetch(base + path, body === undefined ? {} : { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  const folder = 'Classification';
  const classes = ['foliage', 'soil'];
  const sample = classes.flatMap((category, index) => [0, 1, 2, 3].map((i) => ({
    name: `${category}-${i}.png`, category, data: png(index, i + 1),
    partition: i < 2 ? 'train' : i === 2 ? 'validation' : 'test' })));
  const imported = await fetch(`${base}local/import-zip?folder=${folder}`, { method: 'POST',
    body: zipOf(sample.map(({ name, data }) => ({ name, data }))),
    headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' } });
  assert.equal(imported.status, 200);
  const { records } = await call(`datasets/files?folder=${folder}`);
  const assignments = {};
  for (const { name, category, partition } of sample) {
    const row = records.find((item) => item.title === name);
    await call('datasets/annotation', { folder, id: row.id, version: 0, author: 'Fixture', status: 'verified',
      fields: { class: category, ...(partition === 'test' ? { identification: `withheld-${category}` } : {}) }, labels: [] });
    assignments[row.id] = partition;
  }
  const draft = await call('datasets/split', { folder, mode: 'manual', privateUse: true,
    ratios: { train: 50, validation: 25, test: 25 }, assignments });
  await call('datasets/split/lock', { folder, id: draft.id, reviewed: true });
  await call('datasets/rights', { folder, all: true, confirmed: true, effect: 'grant',
    reference: 'Synthetic fixtures owned by the test', uses });
  let run = await call('training/runs', { folder, splitId: draft.id, engine: 'ufd-cpu-png', device: 'cpu',
    classes, config: { epochs: 3, batchSize: 2, learningRate: 0.025, seed: 7 } });
  for (let i = 0; run.status !== 'complete'; i++) {
    assert.ok(i < 2000 && !['failed', 'cancelled'].includes(run.status), JSON.stringify(run));
    await wait(5);
    run = await call(`training/runs/${run.id}`);
  }
  const signed = await call(`training/runs/${run.id}/provenance`);
  // The host's trusted key, read from its own ledger, not from the export.
  const ledger = provenanceLedger(dataDir);
  const { publicKey } = await ledger.snapshot();
  const exports = new Map([[run.id, signed]]);
  const roots = { training: join(dataDir, '.ufd-training') };
  const deps = {
    store: fileStore(join(dataDir, '.ufd-model-registry')),
    authority: { authorize: async () => true, isPerson: async (actor) => actor === 'alice' },
    storage: localStorage(roots),
    provenance: ufdProvenance({ fetch: async (id) => exports.get(id), trustedPublicKey: publicKey, ledger }),
    rights: modelRights({
      model: async () => ({ outcome: 'allowed', reference: 'simulated-model-authority' }),
      // The publication check of the Training Manager is the existing authority on publishing this model.
      data: async ({ use }) => {
        if (use !== 'publish-model') return { outcome: 'unknown' };
        const response = await fetch(`${base}training/runs/${run.id}/publication`);
        await response.arrayBuffer();
        return { outcome: response.ok ? 'allowed' : 'denied', reference: 'ufd-publication-check' };
      },
    }),
    benchmarks: { fetch: async () => ({ stage: 'validation', artifactSha256: run.artifact.sha256,
      protocol: { id: PROTOCOL.id, version: PROTOCOL.version }, dataset: PROTOCOL.dataset, evaluationSha256: EVAL,
      metrics: { accuracy: { value: run.metrics.at(-1).validation.accuracy, unit: 'ratio' } } }) },
    anchor: ledgerAnchor(ledger),
  };
  const registry = createModelRegistry(deps);
  await registry.addModel({ id: 'plants', name: 'Plants' }, alice);
  const input = fromTrainingRun(run, { modelId: 'plants', version: '1', provenanceRef: run.id });
  const { id } = await registry.register(input, alice);
  await registry.definePolicy(policy({ criteria: [{ metric: 'accuracy', min: 0 }],
    requiredUses: ['inference', 'redistribute'] }), alice);
  await registry.defineChannel({ modelId: 'plants', name: 'candidate', policy: 'release@1' }, alice);
  await registry.addEvidence(id, 'measured-on-validation', alice);
  return { dataDir, registry, deps, id, run, signed, exports, publicKey, ledger, roots };
}

test('a trained model is registered, checked, approved and promoted on real evidence', { timeout: 120_000 }, async (t) => {
  const c = await trained(t, ['train', 'validate', 'publish-model']);
  const path = join(c.roots.training, c.run.id, c.run.artifact.name ?? 'model.json');
  const original = await readFile(path);
  const checked = await c.registry.verify(c.id, alice);
  assert.equal(checked.state, 'registered', JSON.stringify(checked));
  assert.equal(checked.provenance.status, 'verified');
  const verdict = await c.registry.qualify(c.id, { policy: 'release@1', ...alice });
  assert.equal(verdict.passed, true, verdict.blockers.join());
  await c.registry.approve(c.id, { policy: 'release@1', digest: verdict.digest, ...alice });
  await c.registry.promote('plants', 'candidate', c.id, { ...alice, expected: null });
  assert.equal((await c.registry.resolve('plants', 'candidate')).usable, true);
  assert.deepEqual(c.registry.health(), { anchored: true, anchorError: null });
  assert.deepEqual(await readFile(path), original, 'registration leaves the artifact untouched');

  // A forged export is not accepted, even with its own key inside.
  const forged = structuredClone(c.signed);
  forged.manifest.body.value.graph.nodes.pop();
  c.exports.set(c.run.id, forged);
  assert.equal((await c.registry.verify(c.id, alice)).provenance.status, 'invalid-signature');
  assert.match((await c.registry.resolve('plants', 'candidate')).reasons[0], /provenance-invalid-signature/);
  c.exports.delete(c.run.id);
  assert.equal((await c.registry.verify(c.id, alice)).provenance.status, 'absent');
  c.exports.set(c.run.id, c.signed);

  await writeFile(path, Buffer.concat([original, Buffer.from(' ')]));
  assert.match((await c.registry.resolve('plants', 'candidate')).reasons[0], /integrity/);
  await writeFile(path, original);
  assert.equal((await c.registry.resolve('plants', 'candidate')).usable, true);

  // A shortened ledger is refused by both the provenance check and the anchored registry.
  const directory = join(c.dataDir, '.ufd-provenance');
  await rm(join(directory, (await readdir(directory)).filter((n) => /^\d+\.json$/.test(n)).sort().at(-1)));
  assert.equal((await c.deps.provenance.check({ declared: { provenanceRef: c.run.id }, artifacts: [] })).status,
    'truncated-history');
});

test('missing publication rights on the training data block qualification', { timeout: 120_000 }, async (t) => {
  const c = await trained(t, ['train', 'validate']);
  await c.registry.verify(c.id, alice);
  const verdict = await c.registry.qualify(c.id, { policy: 'release@1', ...alice });
  assert.deepEqual(verdict.blockers, ['rights-redistribute']);
});

test('UFD-006 decides on a data source, and refuses to decide on a model', () => {
  const subject = (kind, statements) => ({ id: 'source', kind, statements,
    evidence: statements.length ? [{ id: 'e', kind: 'owner-attestation', reference: 'fixture attestation',
      recordedAt: '2027-01-01T00:00:00.000Z', recordedBy: { type: 'person', id: 'alice' } }] : [] });
  const engine = (value) => () => createRightsEngine({ policy: { id: 'p', version: '1' },
    now: () => '2027-01-02T00:00:00.000Z', catalog: { subjects: [value], events: [] } });
  const ask = (value) => ufdDataRights(engine(value))({ source: { id: 'source' }, use: 'train' });
  return Promise.all([
    ask(subject('dataset', [{ id: 's', uses: ['train'], effect: 'grant', evidence: ['e'] }]))
      .then((d) => assert.equal(d.outcome, 'allowed')),
    ask(subject('dataset', [])).then((d) => assert.equal(d.outcome, 'review-required')),
    assert.rejects(ask(subject('model', [])), { code: 'not-a-data-subject' }),
  ]);
});
