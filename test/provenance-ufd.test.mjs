// The adapter is checked against records produced by a real UFD CPU training run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { verifyEnvelope } from '../src/provenance/ledger.mjs';
import { createUfdServer } from '../src/web-app.mjs';
import {
  datasetImpact, loadProvenance, manifestFromUfd, provenanceReport, verifyArtifacts,
} from '../src/provenance/index.mjs';

function png(shade) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), out.length - 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(16);
  header.writeUInt32BE(16, 4);
  header[8] = 8;
  header[9] = 2;
  const scan = Buffer.alloc(16 * 49);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 48; x++) scan[y * 49 + 1 + x] = (shade + x * y) % 256;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]);
}

test('authenticates a real UFD run and detects changes after restart', { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'ufd-prov-run-'));
    let server;
    let base;
    async function start() {
      server = createUfdServer({ dataDir: dir, provenanceTrustDir: join(dir, 'fixture-trust') });
      await new Promise((done) => server.listen(0, '127.0.0.1', done));
      base = 'http://127.0.0.1:' + server.address().port + '/api/';
    }
    await start();
    t.after(async () => {
      await new Promise((done) => server.close(done));
      await rm(dir, { recursive: true, force: true });
    });
    const call = async (path, body, headers = { 'content-type': 'application/json' }) => {
      const response = await fetch(base + path, body === undefined ? undefined
        : { method: 'POST', headers, body: Buffer.isBuffer(body) ? body : JSON.stringify(body) });
      const result = await response.json();
      assert.ok(response.ok, JSON.stringify(result));
      return result;
    };
    const folder = 'Set';
    const plan = [['a', 'train'], ['a', 'validation'], ['a', 'test'],
      ['b', 'train'], ['b', 'validation'], ['b', 'test']];
    for (const [i] of plan.entries())
      await call(`local/import?folder=${folder}&name=${i}.png&type=image`, png(i * 40 + 5),
        { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' });
    const { records } = await call('datasets/files?folder=' + folder);
    const assignments = {};
    for (const [i, [category, partition]] of plan.entries()) {
      const row = records.find((r) => r.title === `${i}.png`);
      await call('datasets/annotation', { folder, id: row.id, version: 0, author: 'fixture',
        status: 'verified', fields: { class: category }, labels: [] });
      assignments[row.id] = partition;
    }
    const split = await call('datasets/split', { folder, mode: 'manual', privateUse: true,
      ratios: { train: 34, validation: 33, test: 33 }, assignments });
    await call('datasets/split/lock', { folder, id: split.id, reviewed: true });
    await call('datasets/rights', { folder, all: true, confirmed: true, effect: 'grant',
      reference: 'Synthetic data owned by the test operator', uses: ['train', 'validate', 'evaluate'] });
    let run = await call('training/runs', { folder, splitId: split.id, engine: 'ufd-cpu-png',
      device: 'cpu', classes: ['a', 'b'],
      config: { epochs: 2, batchSize: 2, learningRate: 0.02, seed: 5 } });
    for (let i = 0; i < 2000 && !['complete', 'failed'].includes(run.status); i++) {
      await wait(10);
      run = await call('training/runs/' + run.id);
    }
    assert.equal(run.status, 'complete', run.error);

    let evaluation = await call('evaluation/runs',
      { folder, modelId: run.id, modelSha256: run.artifact.sha256 });
    for (let i = 0; i < 2000 && evaluation.status === 'running'; i++) {
      await wait(10);
      evaluation = await call('evaluation/runs/' + evaluation.id);
    }
    assert.equal(evaluation.status, 'complete', evaluation.error);

    const graph = loadProvenance(manifestFromUfd({ runs: [run], evaluations: [evaluation] }));
    const roots = { training: join(dir, '.ufd-training') };
    const report = provenanceReport(graph, {
      verification: await verifyArtifacts(graph, { roots }),
    });
    const model = report.models.find((m) => m.id === `ufd-model:${run.id}`);
    assert.equal(model.integrity.artifacts, 'intact', JSON.stringify(report.artifacts));
    assert.ok(report.artifacts.every((a) => a.status === 'intact'));
    assert.deepEqual(report.issues, []);
    // UFD records neither a protocol version, limitations nor a results file.
    assert.equal(model.evaluation, 'incomplete');
    assert.equal(report.facts.find((f) =>
      f.nodeId === `ufd-evaluation:${evaluation.id}` && f.field === 'metrics').status, 'declared');
    assert.equal(model.documentation.status, 'insufficient');
    assert.match(run.provenance.attempts[0].code.sourceSha256, /^[a-f0-9]{64}$/);
    assert.equal(model.documentation.missing.includes('ufd-run:' + run.id + ':code.commit'),
      !run.provenance.attempts[0].code.commit);
    assert.equal(model.reproducibility.status, 'not-assessable');
    const datasetId = graph.byId.get('ufd-run:' + run.id).datasets[0].id;
    const impact = datasetImpact(graph, [datasetId]);
    assert.deepEqual(impact.affectedModels.map((m) => m.id),
      [`ufd-checkpoint:${run.id}`, `ufd-model:${run.id}`]);
    const exported = await call('training/runs/' + run.id + '/provenance');
    assert.ok(verifyEnvelope(exported.manifest, exported.publicKey));
    const signed = exported.manifest.body.value;
    assert.equal(signed.currentDataset, 'matching-locked-manifest');
    assert.match(signed.trainingReceipt.sha256, /^[a-f0-9]{64}$/);
    assert.match(signed.lineage.attempts[0].rights.journalHead, /^[a-f0-9]{64}$/);
    assert.deepEqual(signed.lineage.dataset.partitions.map(({ partition }) => partition), ['train', 'validation']);
    for (const row of records.filter(({ id }) => assignments[id] === 'test')) {
      assert.ok(!JSON.stringify(signed).includes(row.sha256));
      assert.ok(!JSON.stringify(signed).includes(row.title));
    }
    const runDir = join(dir, '.ufd-training', run.id);
    const statePath = join(dir, '.ufd-datasets.json');
    await new Promise((done) => server.close(done));
    await start();
    assert.equal((await call('training/runs/' + run.id + '/provenance')).publicKey, exported.publicKey);
    const runPath = join(runDir, 'run.json');
    const original = await readFile(runPath, 'utf8');
    const forged = JSON.parse(original);
    forged.config.seed++;
    await writeFile(runPath, JSON.stringify(forged));
    assert.equal((await fetch(base + 'training/runs/' + run.id + '/provenance')).status, 400);
    await writeFile(runPath, original);
    const displaced = join(dir, 'displaced-run');
    await rename(runDir, displaced);
    assert.equal((await fetch(base + 'training/runs')).status, 400);
    await rename(displaced, runDir);
    const data = JSON.parse(await readFile(statePath, 'utf8'));
    data.splits['folder:set'].rows.find((row) => row.partition === 'train').sha256 = 'f'.repeat(64);
    await writeFile(statePath, JSON.stringify(data));
    assert.equal((await call('training/runs/' + run.id + '/provenance')).manifest.body.value.currentDataset, 'changed');
    const publish = await fetch(base + 'training/runs/' + run.id + '/publication');
    assert.equal(publish.status, 400);
    assert.match((await publish.json()).error, /dataset or partitions changed/);
    data.rights = { schemaVersion: 1, scopes: { forged: {} }, journal: [] };
    await writeFile(statePath, JSON.stringify(data));
    assert.equal((await fetch(base + 'datasets/rights?folder=' + folder)).status, 400);
    // Revoking the whole folder reaches the same models.
    const folderImpact = datasetImpact(graph, ['ufd-folder:' + folder]);
    assert.deepEqual(folderImpact.affectedModels, impact.affectedModels.map((m) =>
      ({ id: m.id, reasons: m.reasons })));
    assert.deepEqual(folderImpact.affectedEvaluations, [`ufd-evaluation:${evaluation.id}`]);
    assert.ok(!JSON.stringify(report).includes(dir.replaceAll('\\', '\\\\')));
  });

// No Python runtime is required: these records are synthetic and follow the shapes UFD writes.
test('maps language LoRA and vision records, dropping paths and remote details', () => {
  const digest = (letter) => letter.repeat(64);
  const run = (id, extra) => ({
    id, splitId: 's-' + id, folder: 'Text', datasetVersion: 'v1', engine: 'ufd-' + id,
    engineVersion: '1', device: 'cpu', status: 'complete', createdAt: '2026-01-01T00:00:00.000Z',
    config: { seed: 3, epochs: 1 }, checkpoint: { epoch: 1, sha256: digest('a'), bytes: 10 },
    ...extra,
  });
  const graph = loadProvenance(manifestFromUfd({ runs: [
    run('lora', {
      base: { id: 'tiny', revision: 'r1', license: 'MIT', architecture: 'gpt2', sha256: digest('b'),
        fingerprints: { 'model.safetensors': digest('c'), 'config.json': digest('d') } },
      artifact: { name: 'adapter_model.safetensors', sha256: digest('a'), bytes: 10 },
      runtime: { torch: '2.0', executable: 'C:\\Users\\someone\\python.exe' },
      remote: { authorization: { providerBinding: 'private-host' } },
    }),
    run('vision', {
      pretrained: { id: 'resnet', architecture: 'resnet18', repository: 'org/model',
        revision: 'e'.repeat(40), license: 'BSD-3-Clause', sha256: digest('f'), bytes: 20 },
    }),
  ] }));
  const adapter = graph.byId.get('ufd-model:lora');
  assert.equal(adapter.type, 'adapter');
  assert.deepEqual(adapter.parents, ['ufd-base:' + digest('b')]);
  assert.equal(graph.byId.get('ufd-pretrained:' + digest('f')).artifacts[0].root, 'weights');
  assert.ok(!/someone|private-host/.test(JSON.stringify(graph.nodes)));
  assert.deepEqual(provenanceReport(graph).issues, []);
});
