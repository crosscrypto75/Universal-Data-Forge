import { createUfdServer } from '../src/web-app.mjs';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

const folder = 'Vision Scale Flowers';
const classes = ['daisy', 'dandelion', 'roses', 'sunflowers', 'tulips'];
const [, , directory, rawPort = '4201'] = process.argv;
if (!directory) throw new Error('Usage: node demo/vision-scale.mjs PREPARED_DATA_DIR [PORT]');
const dataDir = resolve(directory);
const port = Number(rawPort);
const base = 'http://127.0.0.1:' + port;
const server = createUfdServer({ dataDir });
await new Promise((ok, fail) => {
  server.once('error', fail);
  server.listen(port, '127.0.0.1', ok);
});

async function api(path, value, expected = 200) {
  const response = await fetch(base + '/api/' + path, value === undefined ? {} : {
    method: 'POST', body: JSON.stringify(value), headers: { 'content-type': 'application/json' },
  });
  const body = await response.json();
  assert.equal(response.status, expected, JSON.stringify(body));
  return body;
}

try {
  const engines = await api('training/engines');
  assert.ok(engines.engines.some((item) => item.id === 'pytorch-resnet18' && item.runnable));
  let split = await api('datasets/split?' + new URLSearchParams({ folder }));
  if (!split?.lockedAt) {
    split = await api('datasets/split', {
      folder, privateUse: true, seed: 'ufd-tf-flowers-v1', mode: 'automatic',
      ratios: { train: 80, validation: 10, test: 10 },
    });
    split = await api('datasets/split/lock', { folder, id: split.id, reviewed: true });
  }
  const options = {
    engine: 'pytorch-resnet18', device: 'cpu', folder, splitId: split.id,
    classes, weightsId: 'resnet18-imagenet1k-tv',
    config: {
      epochs: 1, batchSize: 16, learningRate: 0.025, seed: 112,
      inputSize: 32, augmentation: 'none', classBalance: 'inverse-frequency',
      abstentionTarget: 0.8, criticalConfusion: ['roses', 'tulips'],
    },
  };
  const budget = await api('training/estimate', options);
  assert.ok(budget.inputs >= 3000);
  assert.ok(budget.scratchBytes <= 16 * 1024 ** 2);
  console.log(JSON.stringify({ split: split.counts, budget, url: base + '/#training' }));
  const started = performance.now();
  const run = await api('training/runs', options, 202);
  let measured;
  let previous;
  while (performance.now() - started < 15 * 60 * 1000) {
    measured = await api('training/runs/' + run.id);
    if (measured.progress && measured.progress.completed % 256 === 0 &&
      measured.progress.completed !== previous) {
      previous = measured.progress.completed;
      console.log(JSON.stringify(measured.progress));
    }
    if (!['preparing', 'running'].includes(measured.status)) break;
    await new Promise((done) => setTimeout(done, 1500));
  }
  if (['preparing', 'running'].includes(measured?.status)) {
    await api('training/runs/' + run.id + '/cancel', {}, 202);
    throw new Error('CPU validation budget of 15 minutes exceeded');
  }
  assert.equal(measured?.status, 'complete', JSON.stringify(measured));
  const recorded = JSON.parse(await readFile(join(dataDir, '.ufd-training', run.id, 'run.json'), 'utf8'));
  assert.equal(recorded.status, 'complete');
  const artifact = await readFile(join(dataDir, '.ufd-training', run.id, 'model.safetensors'));
  assert.equal(createHash('sha256').update(artifact).digest('hex'), recorded.artifact.sha256);
  assert.equal((await readdir(join(dataDir, '.ufd-training', run.id))).some((name) => name.startsWith('features-')), false);
  const metrics = recorded.metrics.at(-1);
  assert.equal(metrics.training.count, split.counts.train);
  assert.equal(metrics.validation.count, split.counts.validation);
  assert.equal(metrics.resources.scratchBytesWritten, budget.scratchBytes);
  assert.ok(metrics.resources.peakRssBytes > 0 && metrics.resources.peakRssBytes <= 1280 * 1024 ** 2);
  console.log(JSON.stringify({ run: run.id, sha256: recorded.artifact.sha256, elapsedSeconds: (performance.now() - started) / 1000,
    resources: metrics.resources, accuracy: metrics.validation.accuracy, classes: metrics.validation.byClass,
    criticalConfusion: metrics.validation.criticalConfusion, policy: metrics.validation.confidencePolicy }));
} catch (error) {
  await new Promise((done) => server.close(done));
  throw error;
}
