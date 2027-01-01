import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  datasetImpact, lineageIssues, loadProvenance, provenanceReport, verifyArtifacts,
} from '../src/provenance/index.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Synthetic files and a fully documented base -> LoRA adapter -> quantized chain.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-provenance-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = async (path, content, role = 'weights') => {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), content);
    return { path, sha256: sha(content), size: Buffer.byteLength(content), role };
  };
  const dataset = await file('data/manifest.json', '{"synthetic":true}', 'manifest');
  const base = await file('base.bin', 'base weights');
  const adapter = await file('adapter.bin', 'adapter weights');
  const small = await file('small.bin', 'quantized weights');
  const results = await file('results.json', '{"accuracy":0.9}', 'results');
  const identity = { name: 'synthetic', version: '1', architecture: 'toy', license: 'CC0-1.0' };
  const run = (id, extra) => ({
    id, type: 'run', framework: { name: 'toy-trainer', version: '1.0' },
    hyperparameters: { epochs: 2, eos_token: '<end>', max_tokens: 8 }, seeds: [7],
    environment: { node: '24' }, hardware: { device: 'cpu' },
    code: { commit: 'a'.repeat(40), dirty: false },
    startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T01:00:00Z',
    status: 'completed', executor: 'machine-1',
    datasets: [{ id: 'ds', splitId: 's1', partition: 'train' }], ...extra,
  });
  const nodes = [
    { id: 'ds', type: 'dataset', version: 'v1', manifestSha256: dataset.sha256,
      artifacts: [dataset] },
    { id: 'base', type: 'pretrained', ...identity, origin: 'synthetic generator', artifacts: [base] },
    run('tune', { parents: ['base'] }),
    { id: 'lora', type: 'adapter', ...identity, parents: ['base'], producedBy: 'tune',
      artifacts: [adapter] },
    run('shrink', { parents: ['lora'] }),
    { id: 'q', type: 'quantized', ...identity, parents: ['lora'], producedBy: 'shrink',
      artifacts: [small] },
    { id: 'eval', type: 'evaluation', model: 'lora', dataset: 'ds', splitId: 's1', partition: 'test',
      protocol: { id: 'toy/v1' }, metrics: { accuracy: 0.9 }, conditions: { device: 'cpu' },
      limitations: ['synthetic'], artifacts: [results] },
  ];
  return { dir, nodes, run, file, identity };
}
const load = (nodes) => loadProvenance({ schemaVersion: 1, nodes });
const report = async (nodes, dir, extra = {}) => {
  const graph = load(nodes);
  const verification = await verifyArtifacts(graph, { roots: { default: dir } });
  return provenanceReport(graph, { verification, ...extra });
};
const model = (result, id) => result.models.find((m) => m.id === id);
const change = (nodes, id, patch) => nodes.map((n) => (n.id === id ? { ...n, ...patch } : n));

test('a documented and intact model is still not called reproducible', async (t) => {
  const { dir, nodes } = await fixture(t);
  const result = await report(nodes, dir);
  const lora = model(result, 'lora');
  assert.deepEqual(lora.integrity, { artifacts: 'intact', dependencies: 'intact' });
  assert.equal(lora.documentation.status, 'documented', JSON.stringify(lora.documentation));
  assert.equal(lora.environment, 'complete');
  assert.equal(lora.evaluation, 'documented');
  assert.equal(lora.lineage, 'coherent');
  assert.deepEqual(lora.reproducibility, { status: 'documented-not-reproduced' });
  assert.deepEqual(result.issues, []);
  assert.equal(result.facts.find((f) => f.nodeId === 'ds' && f.field === 'manifestSha256').status,
    'verified');
  assert.equal(result.facts.find((f) => f.nodeId === 'lora' && f.field === 'license').status,
    'declared');
  assert.equal(result.facts.find((f) => f.nodeId === 'base' && f.field === 'architecture').status,
    'declared');
});

test('is deterministic, and a digest alone is never reported as verified', async (t) => {
  const { dir, nodes } = await fixture(t);
  assert.deepEqual(await report(nodes, dir), await report([...nodes].reverse(), dir));
  const unchecked = provenanceReport(load(nodes));
  assert.equal(unchecked.verified, false);
  assert.equal(model(unchecked, 'lora').integrity.artifacts, 'unverifiable');
  assert.ok(unchecked.facts.every((f) => f.status !== 'verified'));
  const graph = load(nodes);
  const forged = { graphDigest: graph.digest, results: [] };
  assert.throws(() => provenanceReport(graph, { verification: forged }),
    { code: 'untrusted-verification' });
  const other = await verifyArtifacts(load(nodes.slice(0, 2)), { roots: { default: dir } });
  assert.throws(() => provenanceReport(graph, { verification: other }),
    { code: 'untrusted-verification' });
});

test('reports altered, truncated, missing and undeclared artifacts, and their effect', async (t) => {
  const { dir, nodes } = await fixture(t);
  await writeFile(join(dir, 'base.bin'), 'base weightz');
  let result = await report(nodes, dir);
  assert.equal(result.artifacts.find((a) => a.nodeId === 'base').reason, 'digest-mismatch');
  assert.equal(model(result, 'lora').integrity.artifacts, 'intact');
  assert.equal(model(result, 'lora').integrity.dependencies, 'altered');
  assert.equal(model(result, 'q').integrity.dependencies, 'altered');
  assert.equal(model(result, 'lora').reproducibility.status, 'not-assessable');

  await writeFile(join(dir, 'base.bin'), 'short');
  result = await report(nodes, dir);
  assert.equal(result.artifacts.find((a) => a.nodeId === 'base').reason, 'size-mismatch');
  await rm(join(dir, 'base.bin'));
  assert.equal(model(await report(nodes, dir), 'lora').integrity.dependencies, 'missing');

  const bare = change(nodes, 'lora', { artifacts: [{ path: 'adapter.bin' }] });
  assert.equal(model(await report(bare, dir), 'lora').integrity.artifacts, 'unverifiable');
});

test('verifies a large file in bounded chunks and can be aborted', async (t) => {
  const { dir, file } = await fixture(t);
  const big = await file('big.bin', Buffer.alloc(9 * 1024 ** 2, 7));
  const graph = load([{ id: 'm', type: 'model', artifacts: [big] }]);
  const chunks = [];
  const verified = await verifyArtifacts(graph, {
    roots: { default: dir }, onChunk: (size) => chunks.push(size),
  });
  assert.equal(verified.results[0].status, 'intact');
  assert.ok(chunks.length >= 9 && Math.max(...chunks) <= 1024 ** 2);
  const controller = new AbortController();
  await assert.rejects(verifyArtifacts(graph, {
    roots: { default: dir }, signal: controller.signal, onChunk: () => controller.abort(),
  }), { name: 'AbortError' });
});

test('refuses unsafe paths and links', async (t) => {
  const { dir, file } = await fixture(t);
  for (const path of ['../x', '/etc/passwd', 'C:/x', 'a\\b', 'a/../b', 'nul'])
    assert.throws(() => load([{ id: 'm', type: 'model', artifacts: [{ path }] }]),
      { code: 'unsafe-path' }, path);
  await file('outside/secret.bin', 'secret');
  await mkdir(join(dir, 'inside'));
  await symlink(join(dir, 'outside'), join(dir, 'inside', 'link'), 'junction');
  const graph = load([{ id: 'm', type: 'model',
    artifacts: [{ path: 'link/secret.bin', sha256: sha('secret') }, { root: '__proto__', path: 'x' }] }]);
  const { results } = await verifyArtifacts(graph, { roots: { default: join(dir, 'inside') } });
  assert.deepEqual(results.map((r) => r.reason).sort(), ['linked-path', 'unknown-root']);
});

test('rejects malformed, oversized and secret-bearing manifests without echoing values', () => {
  const node = (extra) => [{ id: 'r', type: 'run', ...extra }];
  for (const [nodes, code] of [
    [[{ id: 'm', type: 'mystery' }], 'invalid-manifest'],
    [[{ id: 'm', type: 'model', surprise: 1 }], 'unknown-field'],
    [[{ id: 'm', type: 'model' }, { id: 'm', type: 'model' }], 'duplicate-id'],
    [[{ id: 'm', type: 'model', artifacts: [{ path: 'a', sha256: 'zz' }] }], 'invalid-digest'],
    [node({ environment: { HF_TOKEN: 'x' } }), 'secret-in-metadata'],
    [node({ environment: { apiKey: 'x' } }), 'secret-in-metadata'],
    [node({ hardware: { url: 'https://user:hunter2@host/x' } }), 'secret-in-metadata'],
    [node({ hyperparameters: { note: 'hf_' + 'a1'.repeat(15) } }), 'secret-in-metadata'],
    [node({ hyperparameters: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } }), 'invalid-manifest'],
    [Array.from({ length: 10_001 }, (_, i) => ({ id: `m${i}`, type: 'model' })), 'graph-too-large'],
  ])
    assert.throws(() => load(nodes), (error) =>
      error.code === code && !error.message.includes('hunter2'), code);
  assert.throws(() => loadProvenance('{'), { code: 'invalid-manifest' });
  assert.throws(() => loadProvenance(' '.repeat(6 * 1024 ** 2)), { code: 'manifest-too-large' });
});

test('detects cycles, unknown parents and incoherent lineage', async (t) => {
  const { dir, nodes } = await fixture(t);
  assert.throws(() => load([
    { id: 'a', type: 'model', parents: ['b'] }, { id: 'b', type: 'export', parents: ['a'] },
  ]), { code: 'cycle' });
  assert.throws(() => load([{ id: 'a', type: 'model', parents: ['a'] }]), { code: 'cycle' });
  const chain = Array.from({ length: 5000 }, (_, i) =>
    ({ id: `m${i}`, type: 'export', parents: i ? [`m${i - 1}`] : [] }));
  assert.equal(load(chain).order.length, 5000);

  const codes = (list) => lineageIssues(load(list)).map((i) => i.code);
  assert.deepEqual(codes([{ id: 'a', type: 'adapter' }]), ['adapter-without-base']);
  assert.deepEqual(codes([{ id: 'a', type: 'model', parents: ['ghost'] }]), ['unknown-parent']);
  assert.deepEqual(codes([{ id: 'd', type: 'dataset' }, { id: 'a', type: 'model', parents: ['d'] }]),
    ['wrong-reference-type']);
  assert.ok(codes(change(nodes, 'eval', { partition: 'train' })).includes('evaluated-on-training-data'));
  assert.ok(codes(change(nodes, 'eval', { modelSha256: 'f'.repeat(64) }))
    .includes('evaluated-digest-differs'));

  // Documented and intact, but the run never received the declared parent.
  const incoherent = await report(change(nodes, 'tune', { parents: [] }), dir);
  assert.equal(model(incoherent, 'lora').lineage, 'issues');
  assert.equal(model(incoherent, 'q').reproducibility.status, 'not-assessable');
});

test('lists models concerned by a revoked dataset without claiming completeness', async (t) => {
  const { dir, nodes } = await fixture(t);
  const clean = datasetImpact(load(nodes), ['ds']);
  assert.deepEqual(clean.affectedModels.map((m) => m.id), ['lora', 'q']);
  assert.deepEqual(clean.affectedEvaluations, ['eval']);
  // The base model's own training data is unknown, so it cannot be cleared.
  assert.deepEqual(clean.cannotRuleOut, [{ id: 'base', reasons: ['pretraining-data-unknown'] }]);
  assert.equal(clean.completeness, 'incomplete');
  const opaque = datasetImpact(load([...nodes, { id: 'z', type: 'model' }]), ['ds', 'nope']);
  assert.deepEqual(opaque.unknownDatasets, ['nope']);
  assert.ok(opaque.cannotRuleOut.some((m) => m.id === 'z'));

  await writeFile(join(dir, 'data/manifest.json'), '{"synthetic":false}');
  const altered = await report(nodes, dir);
  assert.deepEqual(altered.alteredDatasetImpact.affectedModels.map((m) => m.id), ['lora', 'q']);
});

test('missing information is listed, never filled in', async (t) => {
  const { dir, nodes } = await fixture(t);
  const holes = change(change(nodes, 'tune', { code: null, seeds: undefined, environment: {} }),
    'ds', { manifestSha256: undefined });
  const lora = model(await report(holes, dir), 'lora');
  assert.equal(lora.documentation.status, 'insufficient');
  for (const field of ['tune:code.commit', 'tune:seeds', 'ds:manifestSha256'])
    assert.ok(lora.documentation.missing.includes(field), field);
  assert.equal(lora.environment, 'incomplete');
  assert.equal(lora.reproducibility.status, 'not-assessable');
});

test('confirms reproduction only from a separate, attested, comparable execution', async (t) => {
  const { dir, nodes, run, file, identity } = await fixture(t);
  const second = async (content, extra = {}, accuracy = 0.9) => [
    ...nodes,
    run('tune-2', { parents: ['base'], executor: 'machine-2', ...extra }),
    { id: 'lora-2', type: 'adapter', ...identity, parents: ['base'], producedBy: 'tune-2',
      artifacts: [await file('again/adapter.bin', content)] },
    { id: 'eval-2', type: 'evaluation', model: 'lora-2', dataset: 'ds', splitId: 's1',
      partition: 'test', protocol: { id: 'toy/v1' }, metrics: { accuracy },
      artifacts: [await file('again/results.json', `{"accuracy":${accuracy}}`, 'results')] },
  ];
  const claim = { original: 'lora', reproduction: 'lora-2', attestedBy: 'reviewer' };
  const status = async (list, attestations = [claim]) => {
    const result = await report(list, dir, { attestations });
    return { ...model(result, 'lora').reproducibility, rejected: result.rejectedAttestations[0]?.reason };
  };
  assert.equal((await status(await second('adapter weights'), [])).status, 'documented-not-reproduced');
  const same = await status(await second('adapter weights'));
  assert.deepEqual([same.status, same.basis], ['reproduction-confirmed', 'identical-weights']);

  const different = await second('other weights', {}, 0.89);
  assert.equal((await status(different)).status, 'reproduction-failed');
  const tolerant = { ...claim, tolerance: { accuracy: 0.02 } };
  assert.equal((await status(different, [tolerant])).basis, 'declared-metrics-within-tolerance');
  // A failure stays visible whatever the order of the claims.
  for (const list of [[claim, tolerant], [tolerant, claim]])
    assert.equal((await status(different, list)).status, 'reproduction-failed');

  for (const [extra, reason] of [
    [{ executor: 'machine-1' }, 'not-a-separate-execution'],
    [{ seeds: [8] }, 'different-experiment'],
  ]) {
    const result = await status(await second('adapter weights', extra));
    assert.deepEqual([result.status, result.rejected], ['documented-not-reproduced', reason]);
  }
  const unsigned = await status(await second('adapter weights'), [{ ...claim, attestedBy: '' }]);
  assert.equal(unsigned.rejected, 'no-attester');
});

test('does not accept contradictory or unusable evidence', async (t) => {
  const { dir, nodes } = await fixture(t);
  // The declared manifest digest differs from the manifest file that is listed and intact.
  const split = await report(change(nodes, 'ds', { manifestSha256: 'e'.repeat(64) }), dir);
  assert.ok(split.issues.some((i) => i.code === 'manifest-digest-differs' && i.nodeId === 'ds'));
  assert.equal(model(split, 'lora').lineage, 'issues');
  assert.equal(model(split, 'lora').reproducibility.status, 'not-assessable');

  // An evaluation of other weights, or on training data, documents nothing about this model.
  for (const patch of [{ modelSha256: 'f'.repeat(64) }, { partition: 'train' }])
    assert.equal(model(await report(change(nodes, 'eval', patch), dir), 'lora').evaluation,
      'incomplete');

  await rm(join(dir, 'data/manifest.json'));
  const gone = await report(nodes, dir);
  assert.deepEqual(gone.alteredDatasetImpact.affectedModels.map((m) => m.id), ['lora', 'q']);
});

test('bounds the number of artifacts', () => {
  const artifacts = Array.from({ length: 1000 }, (_, i) => ({ path: `f${i}` }));
  const nodes = Array.from({ length: 11 }, (_, i) => ({ id: `m${i}`, type: 'model', artifacts }));
  assert.throws(() => load(nodes), { code: 'graph-too-large' });
});

test('A007-01 keeps all lineage reasons for a source used in different partitions', () => {
  const datasets = [{ id: 'source', splitId: 'split-1', partition: 'train' },
    { id: 'source', splitId: 'split-2', partition: 'validation' }];
  const impact = (ordered) => datasetImpact(loadProvenance({ schemaVersion: 1, nodes: [
    { id: 'source', type: 'dataset' }, { id: 'run', type: 'run', datasets: ordered },
    { id: 'model', type: 'model', producedBy: 'run' },
  ] }), ['source']);
  assert.deepEqual(impact(datasets).affectedModels, [{ id: 'model', reasons: ['trained-on', 'validated-on'] }]);
  assert.deepEqual(impact([...datasets].reverse()), impact(datasets));
});
