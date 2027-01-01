import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createUfdServer } from '../src/web-app.mjs';

const [, , directory, rawPort = '4204'] = process.argv;
if (!directory) throw new Error('Usage: node demo/language-v3.mjs PREPARED_DATA_DIR [PORT]');
const dataDir = resolve(directory);
const port = Number(rawPort);
const origin = 'http://127.0.0.1:' + port;
const folder = 'LoRA synthetic demo';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
let server;
async function boot() {
  server = createUfdServer({ dataDir });
  await new Promise((ok, no) => { server.once('error', no); server.listen(port, '127.0.0.1', ok); });
}
const stop = () => new Promise((ok) => server.close(ok));
async function api(path, data, status = 200) {
  const response = await fetch(origin + '/api/' + path, data === undefined ? { headers: { connection: 'close' } } : {
    method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(data),
  });
  const value = await response.json();
  assert.equal(response.status, status, JSON.stringify(value));
  return value;
}
async function until(id, predicate) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const job = await api('training/runs/' + id);
    if (predicate(job)) return job;
    if (['complete', 'failed', 'cancelled'].includes(job.status)) throw new Error(JSON.stringify(job));
    await wait(15);
  }
  throw new Error('Text training did not reach the expected state');
}

await boot();
try {
  const { engines } = await api('training/engines');
  assert.ok(engines.some((item) => item.id === 'transformers-peft-lora' && item.runnable));
  assert.ok((await api('training/language-models')).some((item) => item.id === 'demo-gpt2' && item.architecture === 'gpt2'));
  const fixtures = [
    ['plain.txt', 'text', 'train', 'A wooden crate is safe to label with chalk. Keep chalk dry.'],
    ['assistant.jsonl', 'structured', 'train', JSON.stringify({ instruction: 'Name a safe way to label a draft', response: 'Write a pencil label.' })],
    ['dialogue.jsonl', 'structured', 'train', JSON.stringify({ messages: [
      { role: 'system', content: 'Answer as a library assistant.' },
      { role: 'user', content: 'Where should I leave my book?' },
      { role: 'assistant', content: 'Use the return desk.' },
    ] })],
    ['fixture.py', 'code', 'train', 'def greet(name):\n    return "Welcome " + name\n'],
    ['evaluation.jsonl', 'structured', 'validation', JSON.stringify({ question: 'How should I sort notebooks?', answer: 'Sort them by date.' })],
    ['sealed.jsonl', 'structured', 'test', JSON.stringify({ question: 'What color is the fictional sign?', answer: 'SEALED_REVIEW_ANSWER' })],
  ];
  for (const [name, type, , content] of fixtures) {
    const response = await fetch(origin + '/api/local/import?' + new URLSearchParams({ folder, name, type }), {
      method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' }, body: content,
    });
    assert.equal(response.status, 201, await response.text());
  }
  const query = new URLSearchParams({ folder });
  const { records } = await api('datasets/files?' + query);
  const assignments = Object.fromEntries(fixtures.map(([name, , partition]) =>
    [records.find((row) => row.title === name).id, partition]));
  let split = await api('datasets/split', {
    folder, mode: 'manual', privateUse: true, seed: 'LoRA demo',
    ratios: { train: 60, validation: 20, test: 20 }, assignments,
  });
  split = await api('datasets/split/lock', { folder, id: split.id, reviewed: true });
  await api('datasets/split/export?' + query + '&partition=test', undefined, 400);
  const heldOut = records.find((row) => row.title === 'sealed.jsonl');
  // Only the disposable fixture is modified here, to prove the training worker never opens it.
  const heldOutPath = join(dataDir, '.ufd-objects', heldOut.sha256);
  const heldOutBytes = await readFile(heldOutPath);
  await writeFile(heldOutPath, 'The final test must not be read during training.');
  let run;
  try {
    const selection = await api('training/selection?' + query + '&engine=transformers-peft-lora');
    assert.deepEqual(selection.textCounts, { train: 4, validation: 1 });
    run = await api('training/runs', {
      folder, splitId: split.id, engine: 'transformers-peft-lora', baseId: 'demo-gpt2', device: 'cpu',
      compute: { providerId: 'local', resourceId: 'cpu', maxWallSeconds: 120 },
      config: { epochs: 12, batchSize: 1, accumulation: 2, context: 48, learningRate: 0.08,
        rank: 4, alpha: 8, dropout: 0.05, targetModules: ['c_attn'], seed: 51 },
    }, 202);
    const started = await until(run.id, (job) => job.completedEpoch > 0 && job.status === 'running');
    await api('training/runs/' + run.id + '/cancel', {}, 202);
    const paused = await until(run.id, (job) => job.status === 'cancelled');
    assert.ok(paused.completedEpoch >= started.completedEpoch && paused.completedEpoch < run.config.epochs);
    console.log(JSON.stringify({ run: run.id, cancelledAfter: paused.completedEpoch, counts: selection.textCounts }));
    await stop();
    await boot();
    await api('training/runs/' + run.id + '/resume', {}, 202);
    const completed = await until(run.id, (job) => job.status === 'complete');
    const metrics = completed.metrics.at(-1);
    assert.ok(metrics.adapterChanged && metrics.parameterSha256 !== metrics.initialParameterSha256);
    assert.ok(metrics.validation.tokens > 0);
    assert.equal(metrics.validation.exactMatch.count, 1);
    const artifact = await fetch(origin + '/api/training/runs/' + run.id + '/artifact?type=model',
      { headers: { connection: 'close' } });
    assert.equal(artifact.status, 200);
    const bytes = Buffer.from(await artifact.arrayBuffer());
    assert.equal(digest(bytes), completed.artifact.sha256);
    assert.equal(digest(await readFile(join(dataDir, '.ufd-training', run.id, 'adapter_model.safetensors'))),
      completed.artifact.sha256);
    const metadata = await api('training/runs/' + run.id + '/artifact?type=adapter-config');
    assert.equal(metadata.peft_type, 'LORA');
    await stop();
    await boot();
    const replay = await api('training/runs/' + run.id + '/preview', { prompt: 'A quiet garden' });
    assert.equal(replay.sha256, completed.artifact.sha256);
    assert.equal(typeof replay.output, 'string');
    assert.ok(replay.output.length > 0);
    assert.ok(!(await api('evaluation/models')).some((entry) => entry.id === run.id));
    console.log(JSON.stringify({ completedEpochs: completed.completedEpoch, parameters: completed.base.parameters,
      metrics, artifact: completed.artifact, preview: replay.output, url: origin + '/#training' }));
  } finally { await writeFile(heldOutPath, heldOutBytes); }
} catch (error) { await stop(); throw error; }
