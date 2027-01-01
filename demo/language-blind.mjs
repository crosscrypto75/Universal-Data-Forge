import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createUfdServer } from '../src/web-app.mjs';
import { languageProtocol } from '../src/language-blind.mjs';

const [, , directory, rawPort = '4205', phase = 'both'] = process.argv;
if (!directory || !['both', 'train', 'evaluate'].includes(phase))
  throw Error('Usage: node demo/language-blind.mjs PREPARED_DATA_DIR [PORT] [both|train|evaluate]');
const dataDir = resolve(directory);
const port = Number(rawPort);
const origin = 'http://127.0.0.1:' + port;
const folder = 'Blind language demo';
const benchmark = 'text-exact-match/v1';
let server;
async function open() {
  server = createUfdServer({ dataDir });
  await new Promise((ok, no) => { server.once('error', no); server.listen(port, '127.0.0.1', ok); });
}
const close = () => new Promise((ok) => server.close(ok));
async function request(path, data, code = 200) {
  const response = await fetch(origin + '/api/' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const body = await response.text();
  assert.equal(response.status, code, body);
  return response.headers.get('content-type').includes('json') ? JSON.parse(body) : body;
}
async function completed(path) {
  const until = Date.now() + 5 * 60_000;
  while (Date.now() < until) {
    const job = await request(path);
    if (job.status === 'complete') return job;
    assert.ok(['preparing', 'running'].includes(job.status), JSON.stringify(job));
    await wait(600);
  }
  throw Error('Demo did not reach a terminal state');
}
const encode = (...records) => records.map((row) => JSON.stringify(row)).join('\n') + '\n';
const finalPrompts = ['Name a flower that grows beside streams.', 'How do I mark the spines of books?'];
const reference = ['Marsh marigold', 'Use a paper label'];
const fixtures = [
  ['manual.txt', 'text', 'train', 'A wooden crate is labelled with chalk. Store the chalk in a dry place.'],
  ['tasks.jsonl', 'structured', 'train', encode({ instruction: 'Where can I return my book?', response: 'Use the return desk.' })],
  ['dev.jsonl', 'structured', 'validation', encode({ question: 'What order suits notebooks?', answer: 'By date.' })],
  ['sealed.jsonl', 'structured', 'test', encode(...finalPrompts.map((question, i) => ({ question, answer: reference[i] })))],
];

async function train() {
  const { engines } = await request('training/engines');
  const adapter = engines.find(({ id }) => id === languageProtocol.engine);
  assert.ok(adapter?.runnable, JSON.stringify(adapter));
  for (const [name, type, , body] of fixtures) {
    const result = await fetch(origin + '/api/local/import?' + new URLSearchParams({ name, type, folder }), {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' }, body,
    });
    assert.equal(result.status, 201, await result.text());
  }
  const q = new URLSearchParams({ folder });
  const { records } = await request('datasets/files?' + q);
  const assignments = Object.fromEntries(fixtures.map(([name, , partition]) =>
    [records.find((item) => item.title === name).id, partition]));
  let plan = await request('datasets/split', {
    folder, mode: 'manual', privateUse: true, seed: 'blind-language-v1',
    ratios: { train: 50, validation: 25, test: 25 }, assignments,
  });
  plan = await request('datasets/split/lock', { folder, id: plan.id, reviewed: true });
  const heldOut = records.find((item) => item.title === 'sealed.jsonl');
  await request('datasets/file?' + q + '&id=' + heldOut.id, undefined, 400);
  const heldOutPath = join(dataDir, '.ufd-objects', heldOut.sha256);
  const original = await readFile(heldOutPath);
  await writeFile(heldOutPath, 'Deliberately invalid final-test bytes during training.');
  try {
    for (const [epochs, rank] of [[1, 2], [2, 4]]) {
      const trained = await request('training/runs', {
        folder, splitId: plan.id, engine: languageProtocol.engine, baseId: 'demo-gpt2', device: 'cpu',
        compute: { providerId: 'local', resourceId: 'cpu', maxWallSeconds: 120 },
        config: { epochs, rank, batchSize: 1, context: 48, learningRate: 0.08, seed: 31 },
      }, 202);
      const saved = await completed('training/runs/' + trained.id);
      assert.equal(saved.metrics.at(-1).adapterChanged, true);
      console.log('Trained LoRA ' + saved.id);
    }
  } finally { await writeFile(heldOutPath, original); }
}

async function evaluate() {
  const registry = await request('benchmarks/registry');
  assert.ok(registry.protocols.find(({ id }) => id === benchmark)?.available, 'Text isolation probe must pass');
  console.log('Text isolation probe passed');
  const models = (await request('training/runs')).filter((run) => run.folder === folder && run.status === 'complete')
    .map((run) => ({ modelId: run.id, modelSha256: run.artifact.sha256 }));
  assert.equal(models.length, 2);
  const sealed = fixtures.find(([, , partition]) => partition === 'test');
  const heldOutPath = join(dataDir, '.ufd-objects', createHash('sha256').update(sealed[3]).digest('hex'));
  const original = await readFile(heldOutPath);
  try {
    await writeFile(heldOutPath, 'Deliberately invalid final-test bytes during evaluation preflight.');
    await request('evaluation/runs', { folder, ...models[0] }, 400);
  } finally { await writeFile(heldOutPath, original); }
  await request('evaluation/runs', { folder, ...models[0], modelSha256: '0'.repeat(64) }, 400);
  const firstArtifact = join(dataDir, '.ufd-training', models[0].modelId, 'adapter_model.safetensors');
  const safeAdapter = await readFile(firstArtifact);
  try {
    await writeFile(firstArtifact, Buffer.alloc(safeAdapter.length, 1));
    await request('evaluation/runs', { folder, ...models[0] }, 400);
  } finally { await writeFile(firstArtifact, safeAdapter); }

  const batch = await request('benchmarks/runs', { folder, protocolId: benchmark,
    models, acknowledgeFinalTest: true }, 202);
  const job = await completed('benchmarks/runs/' + batch.id);
  assert.equal(job.completed, 2);
  const report = await request('benchmarks/compare', { ids: job.evaluations });
  assert.deepEqual(job.report, report);
  assert.match(job.reportSha256, /^[a-f0-9]{64}$/);
  const jsonExport = await request('benchmarks/export', { ids: job.evaluations, format: 'json' });
  const csv = await request('benchmarks/export', { ids: job.evaluations, format: 'csv' });
  assert.deepEqual(jsonExport, report);
  assert.ok(report.results.every(({ summary }) => summary.samples.value === 2 && summary.latencyMeanMs.value > 0 &&
    summary.peakRssBytes.value > 0));
  for (const secret of [...finalPrompts, ...reference, sealed[0]]) {
    assert.ok(!JSON.stringify(report).includes(secret));
    assert.ok(!csv.includes(secret));
  }
  assert.match(csv, /peakRssBytes/);
  await close();
  await open();
  assert.deepEqual((await request('benchmarks/runs/' + batch.id)).report, report);
  assert.deepEqual(await request('benchmarks/compare', { ids: job.evaluations }), report);
  console.log(JSON.stringify({ batch: job.id, evaluations: job.evaluations, models,
    metrics: report.results.map(({ summary }) => Object.fromEntries(Object.entries(summary)
      .filter(([, item]) => item.state === 'measured').map(([key, value]) => [key, value.value]))),
    url: origin + '/#comparison' }));
}

await open();
try {
  if (phase !== 'evaluate') await train();
  if (phase !== 'train') await evaluate();
  else await close();
} catch (error) { await close(); throw error; }
