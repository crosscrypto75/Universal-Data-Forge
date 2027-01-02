import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { createUfdServer } from '../src/web-app.mjs';
import { zipOf } from '../test-support/import-fixtures.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('local compute deadline aborts execution and preserves the deadline reason', async () => {
  const { computeRegistry, wallBudgetExceeded } = await import('../src/compute-providers.mjs');
  const compute = computeRegistry();
  const budget = compute.select({ maxWallSeconds: 1 });
  const controller = new AbortController();
  const result = await compute.run(budget, controller, async (signal) => {
    await assert.rejects(wait(10_000, undefined, { signal }), { name: 'AbortError' });
    return signal.reason;
  });
  assert.equal(result, wallBudgetExceeded);
});

function samplePng(category, example) {
  const width = 24;
  const height = 24;
  function chunk(type, bytes) {
    const payload = Buffer.concat([Buffer.from(type), bytes]);
    const length = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(payload));
    return Buffer.concat([length, payload, checksum]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const scan = Buffer.alloc(height * (1 + width * 3));
  let noise = example + category * 100;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const start = y * (1 + width * 3) + 1 + x * 3;
      noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
      const variation = (noise >>> 24) % 81 - 40;
      const base = category === 0 ? [58, 162, 52] : [167, 72, 46];
      for (let c = 0; c < 3; c++) scan[start + c] = base[c] + variation;
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]);
}

test('local CPU training and blind evaluation preserve the locked holdout, versions and history', { timeout: 75_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-training-'));
  let server, base;
  async function open() {
    server = createUfdServer({ dataDir: dir });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    base = 'http://127.0.0.1:' + server.address().port;
  }
  async function close() {
    if (server) await new Promise((ok) => server.close(ok));
    server = null;
  }
  async function call(path, payload, status = 200) {
    const response = await fetch(base + '/api/' + path, payload === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  async function until(id, predicate) {
    // Use the existing test deadline, independent of how quickly Windows serves polls.
    while (!t.signal.aborted) {
      const run = await call('training/runs/' + id);
      if (predicate(run)) return run;
      if (['failed', 'complete', 'cancelled'].includes(run.status)) throw new Error(JSON.stringify(run));
      await wait(5);
    }
    assert.fail('Training timed out');
  }
  await open();
  t.after(close);
  const folder = 'Classification';
  const categories = ['foliage', 'soil'];
  const sample = [];
  for (const [categoryIndex, category] of categories.entries()) {
    for (let i = 0; i < 4; i++) {
      const content = samplePng(categoryIndex, i + 1);
      const name = category + '-' + i + '.png';
      const partition = i < 2 ? 'train' : i === 2 ? 'validation' : 'test';
      sample.push({ name, partition, category, digest: digest(content), content });
    }
  }
  const batchImport = await fetch(base + '/api/local/import-zip?' + new URLSearchParams({ folder }), {
    method: 'POST', body: zipOf(sample.map(({ name, content: data }) => ({ name, data }))),
    headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' },
  });
  assert.equal(batchImport.status, 200);
  assert.equal((await batchImport.json()).counts.imported, sample.length);
  const quality = await call('datasets/quality?folder=' + folder);
  assert.equal(quality.summary.files, sample.length);
  assert.equal(quality.summary.errors, 0);
  const { records } = await call('datasets/files?folder=' + folder);
  const assignments = {};
  for (const { name, partition, category } of sample) {
    const row = records.find((item) => item.title === name);
    await call('datasets/annotation', {
      folder, id: row.id, version: 0, author: 'Fixture reviewer', status: 'verified',
      fields: { class: category, ...(partition === 'test' ? { identification: 'withheld-' + category } : {}) }, labels: [],
    });
    assignments[row.id] = partition;
  }
  const draft = await call('datasets/split', {
    folder, mode: 'manual', privateUse: true, ratios: { train: 50, validation: 25, test: 25 }, assignments,
  });
  const baseInput = { folder, splitId: draft.id, engine: 'ufd-cpu-png', device: 'cpu', classes: categories,
    config: { epochs: 24, batchSize: 2, learningRate: 0.025, seed: 77 } };
  await call('training/runs', baseInput, 400);
  await call('datasets/split/lock', { folder, id: draft.id, reviewed: true });
  const blind = await call('datasets/split/blind-index?folder=' + folder);
  for (const path of ['datasets/export', 'manifest']) {
    const exported = await call(path + '?folder=' + folder);
    assert.ok(!JSON.stringify(exported).includes('soil-3.png'));
    assert.equal(exported.records.length, 6);
  }
  for (const testFile of sample.filter((item) => item.partition === 'test')) {
    const row = records.find((item) => item.title === testFile.name);
    const download = await fetch(base + '/api/datasets/file?' + new URLSearchParams({ folder, id: row.id }));
    assert.equal(download.status, 400);
    const acquired = JSON.parse(await readFile(join(dir, folder, 'manifest.json'), 'utf8'));
    const original = acquired.records.find((item) => item.filename === testFile.name);
    const local = await fetch(base + '/api/local/download?' + new URLSearchParams({ folder, id: original.id }));
    assert.equal(local.status, 400);
  }

  for (const file of sample.filter((item) => item.partition === 'test'))
    await writeFile(join(dir, '.ufd-objects', file.digest), 'The held-out partition must never be read.');
  const planOptions = await call('experiments/options');
  assert.equal(planOptions.datasets[0].splitId, draft.id);
  const cpu = planOptions.models.find(({ id }) => id === 'ufd-cpu-png');
  const proposal = { folder, splitId: draft.id, datasetVersion: draft.version, modelId: cpu.id, engine: cpu.engine,
    revision: cpu.revision, providerId: 'local', device: 'cpu', protocol: 'validation/v1', objective: 'Fixture CPU plan',
    space: { epochs: { type: 'int', values: [2, 4] } }, strategy: { type: 'grid' }, seeds: [17, 31],
    hardware: { maxRamBytes: 2 ** 33, storageBytes: 2 ** 33 }, budgets: { maxExperiments: 4,
      maxExperimentSeconds: 120, maxCampaignSeconds: 480, maxConcurrent: 1, maxCost: { amount: 0, currency: 'EUR' } } };
  await call('experiments', { ...proposal, datasetVersion: 'unapproved' }, 400);
  await call('experiments', proposal, 400);
  const selection = await call('training/selection?folder=' + folder);
  assert.deepEqual(selection.classes, categories.map((name) => ({ name, train: 2, validation: 1 })));
  assert.ok(!JSON.stringify(selection).includes('withheld-'));
  const hardware = await call('training/engines');
  assert.equal(hardware.engines.find((item) => item.id === 'ufd-cpu-png').runnable, true);
  assert.ok(hardware.hardware.memory.totalBytes > 0);
  const { providers } = await call('compute/providers');
  const local = providers.find((provider) => provider.id === 'local');
  assert.ok(local.resources[0].engines.some((item) =>
    item.id === 'ufd-cpu-png' && item.artifactProtocols.includes('ufd-blind-cpu-v1')));
  assert.deepEqual(local.capabilities.partitions, ['train', 'validation']);
  assert.ok(providers.filter((provider) => provider.id !== 'local').every((provider) =>
    !provider.available && !provider.resources.length));
  await call('training/runs', { ...baseInput, engine: 'pytorch' }, 400);
  await call('training/runs', { ...baseInput, device: 'gpu' }, 400);
  await call('training/runs', { ...baseInput, compute: { providerId: 'private-server' } }, 400);
  await call('training/runs', { ...baseInput, compute: { maxWallSeconds: 3601 } }, 400);
  const compute = { providerId: 'local', resourceId: 'cpu', maxWallSeconds: 30 };
  assert.match((await call('training/runs', { ...baseInput, compute }, 400)).error, /rights require review/);
  const attest = { folder, all: true, confirmed: true, reference: 'Synthetic fixtures owned by test operator', effect: 'grant' };
  await call('datasets/rights', { ...attest, proof: 'license-claim', uses: ['train'] }, 400);
  const grant = await call('datasets/rights', { ...attest, uses: ['train', 'validate', 'publish-model'] });
  const planned = await call('experiments', proposal, 201);
  const experimentPath = 'experiments/' + planned.id;
  assert.equal(planned.plan.experiments.length, 4);
  assert.deepEqual(planned.plan.experiments.map(({ estimate }) => [estimate.device, estimate.inventoryId]),
    Array(4).fill(['cpu', planned.inventory.id]));
  assert.ok(!JSON.stringify(planned).includes('withheld-'));
  await call(experimentPath + '/approve', { confirmed: true, planFingerprint: 'wrong' }, 400);
  await call(experimentPath + '/prepare', { planFingerprint: planned.plan.planFingerprint }, 400);
  const approved = await call(experimentPath + '/approve', { confirmed: true, planFingerprint: planned.plan.planFingerprint,
    approves: planned.plan.approvalRequired });
  assert.equal(approved.frozen, planned.plan.planFingerprint);
  await close(); await open();
  assert.deepEqual(await call(experimentPath), approved);
  const prepared = await call(experimentPath + '/prepare', { planFingerprint: approved.frozen });
  assert.deepEqual([prepared.orchestration.status, prepared.orchestration.attempts, prepared.orchestration.checkpoints], ['inactive', [], []]);
  assert.deepEqual(await call(experimentPath + '/prepare', { planFingerprint: approved.frozen }), prepared);
  for (const action of ['start', 'tick', 'resume', 'retry', 'cancel']) {
    await call(experimentPath + '/' + action, {}, 404);
  }
  await close(); await open();
  assert.deepEqual(await call(experimentPath), prepared);
  assert.deepEqual(await call('training/runs'), []);
  assert.equal(grant.affected, sample.length);
  const scope = await call('datasets/rights?folder=' + folder);
  assert.equal(scope.counts.train.allowed, sample.length);
  assert.equal(scope.counts['remote-transfer']['review-required'], sample.length);
  assert.match((await call('datasets/split/export?folder=' + folder + '&partition=train&distribution=true', undefined, 400)).error, /redistribute/);
  const created = await call('training/runs', { ...baseInput, compute }, 202);
  assert.deepEqual(created.compute, { ...compute, providerVersion: '1' });
  await call('training/runs', baseInput, 400);
  const before = await until(created.id, (run) => run.completedEpoch >= 1 && run.status !== 'complete');
  await call('training/runs/' + created.id + '/cancel', {}, 202);
  const stopped = await until(created.id, (run) => run.status === 'cancelled');
  assert.ok(stopped.completedEpoch >= before.completedEpoch && stopped.completedEpoch < baseInput.config.epochs);
  assert.equal(stopped.metrics.length, stopped.completedEpoch);
  const checkpoint = await fetch(base + '/api/training/runs/' + created.id +
    '/artifact?type=checkpoint&epoch=' + stopped.completedEpoch);
  assert.equal(checkpoint.status, 200);
  assert.equal(digest(Buffer.from(await checkpoint.arrayBuffer())), stopped.checkpoint.sha256);
  await close();
  await open();
  assert.equal((await call('training/runs/' + created.id)).status, 'cancelled');
  await call('training/runs/' + created.id + '/resume', {}, 202);
  const complete = await until(created.id, (run) => run.status === 'complete');
  assert.deepEqual(complete.compute, created.compute);
  assert.equal(complete.metrics.length, 24);
  const last = complete.metrics.at(-1);
  assert.equal(last.validation.count, 2);
  assert.equal(last.validation.accuracy, 1);
  assert.ok(last.training.loss < complete.metrics[0].training.loss);
  assert.equal(complete.logs.filter((entry) => entry.message === 'resumed').length, 1);
  const response = await fetch(base + '/api/training/runs/' + created.id + '/artifact?type=model');
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(digest(bytes), complete.artifact.sha256);
  const weightFile = JSON.parse(bytes);
  assert.equal(weightFile.weights.length, 866);
  assert.ok(!bytes.toString().includes('withheld-'));
  assert.ok(!bytes.toString().includes(dir));
  await close();
  await open();
  assert.deepEqual((await call('training/runs'))[0].metrics, complete.metrics);
  assert.equal(digest(await readFile(join(dir, '.ufd-training', created.id, 'model.json'))), complete.artifact.sha256);
  assert.deepEqual(await call('datasets/split/blind-index?folder=' + folder), blind);
  const fresh = await call('training/runs', baseInput, 202);
  const freshComplete = await until(fresh.id, (run) => run.status === 'complete');
  assert.equal(freshComplete.artifact.sha256, complete.artifact.sha256);

  async function finishedEvaluation(id) {
    for (let i = 0; i < 400; i++) {
      const run = await call('evaluation/runs/' + id);
      if (run.status !== 'running') return run;
      await wait(10);
    }
    assert.fail('Evaluation timed out');
  }
  const request = { folder, modelId: created.id, modelSha256: complete.artifact.sha256 };
  const offered = await call('evaluation/models');
  assert.ok(offered.some((model) => model.sha256 === request.modelSha256));
  await call('evaluation/runs', { ...request, modelSha256: '0'.repeat(64) }, 400);
  await call('workspace', { action: 'dataset', folder: 'Other', name: 'Other' });
  await call('evaluation/runs', { ...request, folder: 'Other' }, 400);
  // A corrupted holdout was never read by training. The authorized evaluator must reject it.
  assert.match((await call('evaluation/runs', request, 400)).error, /rights require review.*evaluate/);
  await call('datasets/rights', { ...attest, uses: ['evaluate'] });
  const publication = await call('training/runs/' + created.id + '/publication');
  assert.equal(publication.modelSha256, complete.artifact.sha256);
  const badTest = await call('evaluation/runs', request, 202);
  const failedTest = await finishedEvaluation(badTest.id);
  assert.equal(failedTest.status, 'failed');
  assert.equal(failedTest.metrics, undefined);
  for (const item of sample.filter((row) => row.partition === 'test'))
    await writeFile(join(dir, '.ufd-objects', item.digest), item.content);
  const trainedFile = join(dir, '.ufd-training', created.id, 'model.json');
  const originalBytes = await readFile(trainedFile);
  await writeFile(trainedFile, Buffer.concat([originalBytes, Buffer.from(' ')]));
  await call('evaluation/runs', request, 400);
  await writeFile(trainedFile, originalBytes);

  const statePath = join(dir, '.ufd-datasets.json');
  await close();
  const legacy = JSON.parse(await readFile(statePath, 'utf8'));
  delete legacy.splits['folder:classification'].blindSeal;
  await writeFile(statePath, JSON.stringify(legacy));
  await open();
  const run = await call('evaluation/runs', request, 202);
  const evaluated = await finishedEvaluation(run.id);
  assert.equal(evaluated.status, 'complete', JSON.stringify(evaluated));
  assert.equal(evaluated.metrics.accuracy, 1);
  assert.equal(evaluated.metrics.count, 2);
  assert.deepEqual(evaluated.metrics.confusionMatrix.cells, [[1, 0], [0, 1]]);
  for (const row of evaluated.metrics.perClass)
    assert.deepEqual([row.precision, row.recall, row.f1], [1, 1, 1]);
  assert.ok(evaluated.metrics.inferenceMs.total > 0 && evaluated.metrics.limitations.smallSample);
  assert.equal(evaluated.metrics.abstentionRate, null);
  assert.ok(evaluated.metrics.accuracyInterval95.lower < 1);
  assert.equal(evaluated.protocol.splitId, draft.id);
  assert.ok(!JSON.stringify(evaluated).includes('withheld-'));
  assert.ok(!blind.inputs.some((item) => JSON.stringify(evaluated).includes(item.name)));
  assert.ok(!JSON.stringify(evaluated).includes('soil-3.png'));
  const repeated = await finishedEvaluation((await call('evaluation/runs', { ...request, modelId: fresh.id }, 202)).id);
  assert.equal(repeated.status, 'complete', JSON.stringify(repeated));
  assert.equal(repeated.comparisonId, evaluated.comparisonId);
  assert.equal(repeated.metrics.accuracy, evaluated.metrics.accuracy);
  await close();
  await open();
  assert.deepEqual(await call('evaluation/runs/' + evaluated.id), evaluated);
  assert.deepEqual(await call('datasets/split/blind-index?folder=' + folder), blind);
  assert.equal(digest(await readFile(trainedFile)), complete.artifact.sha256);

  const another = await call('training/runs', { ...baseInput,
    config: { ...baseInput.config, epochs: 6, seed: 112, learningRate: 0.012 } }, 202);
  const anotherModel = await until(another.id, (run) => run.status === 'complete');
  assert.notEqual(anotherModel.artifact.sha256, complete.artifact.sha256);
  const recipeInput = { ids: [created.id, another.id], acceptance: [{ metric: 'accuracy', min: 0.5 }],
    hardware: { maxModelBytes: 1 }, criteria: [{ metric: 'accuracy', weight: 1 }] };
  const registry = await call('benchmarks/registry');
  assert.deepEqual(registry.protocols.filter((item) => item.available).map((item) => item.id), ['image-classification/v1']);
  assert.deepEqual(registry.judges.filter((item) => item.available).map((item) => item.id), ['deterministic']);
  const batchSpec = {
    folder, protocolId: 'image-classification/v1', acknowledgeFinalTest: true,
    models: [{ modelId: created.id, modelSha256: complete.artifact.sha256 },
      { modelId: another.id, modelSha256: anotherModel.artifact.sha256 }],
  };
  await call('benchmarks/runs', { ...batchSpec, protocolId: 'document-recognition/v1' }, 400);
  await call('benchmarks/runs', { ...batchSpec, acknowledgeFinalTest: false }, 400);
  await call('benchmarks/runs', { ...batchSpec, folder: 'Other' }, 400);
  const batch = await call('benchmarks/runs', batchSpec, 202);
  async function finishedBenchmark(id) {
    for (let i = 0; i < 400; i++) {
      const run = (await call('benchmarks/runs')).find((item) => item.id === id);
      if (run && run.status !== 'running') return run;
      await wait(10);
    }
    assert.fail('Benchmark timed out');
  }
  const finished = await finishedBenchmark(batch.id);
  assert.equal(finished.status, 'complete', JSON.stringify(finished));
  assert.equal(finished.aggregation, 'withheld');
  assert.match(finished.aggregationReason, /analyze-metrics.*review-required/);
  assert.equal(finished.report, undefined);
  for (const id of finished.evaluations) assert.equal((await call('evaluation/runs/' + id)).metrics.count, 2);
  assert.match((await call('benchmarks/recipes', recipeInput, 400)).error, /analyze-metrics.*review-required/);
  await call('datasets/rights', { ...attest, uses: ['analyze-metrics'] });
  const recipes = await call('benchmarks/recipes', recipeInput);
  assert.equal(recipes.analysisRights.analysis.allowed, 6);
  assert.equal(recipes.report.protocol.stage, 'validation');
  assert.equal(recipes.report.candidates.length, 2);
  assert.ok(recipes.report.hardwareCompatibility.every((row) => row.status === 'incompatible'));
  assert.ok(recipes.report.acceptance.every((row) => row.status === 'met'));
  assert.equal(recipes.receipts.length, 2);
  await call('benchmarks/recipes', { ...recipeInput, stage: 'final-test' }, 400);
  const comparedBatch = await finishedBenchmark((await call('benchmarks/runs', batchSpec, 202)).id);
  assert.equal(comparedBatch.aggregation, 'complete');
  assert.equal(comparedBatch.report.results.length, 2);
  const report = await call('benchmarks/compare', { ids: finished.evaluations });
  assert.equal(report.dataset.count, 2);
  const descriptive = await call('benchmarks/describe-final', { ids: finished.evaluations });
  assert.equal(descriptive.protocol.stage, 'final-test');
  assert.equal(descriptive.selection, null);
  assert.equal(descriptive.promotion, null);
  assert.deepEqual(descriptive.comparisons, []);
  assert.ok(!JSON.stringify(descriptive).includes('withheld'));
  await call('benchmarks/describe-final', { ids: finished.evaluations, criteria: recipeInput.criteria }, 400);
  assert.equal(report.comparability.quality, 'matched');
  assert.equal(report.comparability.timing, 'matched-recorded-conditions');
  assert.deepEqual(report.results.map((row) => row.model.config.epochs), [24, 6]);
  assert.ok(report.results.every((row) => row.summary.samples.value === 2 &&
    (row.summary.inferenceCpuMs.value > 0 || row.summary.inferenceCpuMs.reason === 'below-timer-resolution') &&
    row.summary.sampledPeakRssBytes.value > 0 &&
    row.summary.gpuTimeMs.state === 'unavailable' && row.summary.accuracyLower95.state === 'estimated'));
  const jsonExport = await call('benchmarks/export', { ids: finished.evaluations, format: 'json' });
  assert.deepEqual(jsonExport, report);
  assert.ok(!JSON.stringify(jsonExport).includes('withheld'));
  assert.ok(!JSON.stringify(jsonExport).includes(folder));
  const csv = await fetch(base + '/api/benchmarks/export', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: finished.evaluations, format: 'csv' }),
  });
  assert.equal(csv.status, 200);
  assert.ok(csv.headers.get('content-type').startsWith('text/csv'));
  assert.match(await csv.text(), /"confusion"/);

  const damaged = sample.find((item) => item.partition === 'test');
  const damagedPath = join(dir, '.ufd-objects', damaged.digest);
  await writeFile(damagedPath, 'changed test bytes');
  const failedBatch = await finishedBenchmark((await call('benchmarks/runs', batchSpec, 202)).id);
  assert.equal(failedBatch.status, 'failed');
  assert.equal(failedBatch.completed, 0);
  await call('benchmarks/compare', { ids: [failedBatch.evaluations[0], finished.evaluations[1]] }, 400);
  await writeFile(damagedPath, damaged.content);

  await close();
  await open();
  assert.deepEqual((await call('benchmarks/runs')).find((item) => item.id === batch.id), finished);
  assert.deepEqual(await call('benchmarks/compare', { ids: finished.evaluations }), report);
  const history = 'benchmarks/recipes/' + recipes.id;
  const { currentRights, ...storedReport } = await call(history);
  assert.deepEqual(storedReport, recipes);
  assert.equal(currentRights.analysis.allowed, 6);
  const resultPath = join(dir, '.ufd-evaluation', finished.evaluations[0] + '.json');
  const saved = JSON.parse(await readFile(resultPath, 'utf8'));
  const originalEvaluation = JSON.stringify(saved);
  saved.metrics.accuracy = -1;
  await writeFile(resultPath, JSON.stringify(saved));
  const rejectedComparison = await call('benchmarks/compare', { ids: finished.evaluations }, 400);
  assert.match(rejectedComparison.error, /result fingerprint/);
  await writeFile(resultPath, originalEvaluation);
  await call('datasets/rights', { ...attest, uses: ['analyze-metrics'], effect: 'deny' });
  assert.match((await call('benchmarks/recipes', recipeInput, 400)).error, /analyze-metrics.*denied/);
  for (const action of ['compare', 'describe-final', 'export']) {
    const input = { ids: finished.evaluations, ...(action === 'export' ? { format: 'json' } : {}) };
    assert.match((await call('benchmarks/' + action, input, 400)).error, /analyze-metrics.*denied/);
  }
  const afterRevocation = await call(history);
  assert.deepEqual(afterRevocation.analysisRights, recipes.analysisRights);
  assert.deepEqual(afterRevocation.report, recipes.report);
  assert.equal(afterRevocation.currentRights.analysis.denied, 6);
  assert.equal(afterRevocation.currentRights.retained, 6);
  const historyPath = join(dir, '.ufd-benchmarks', 'recipes', recipes.id + '.json');
  const historyBefore = await readFile(historyPath);
  assert.deepEqual((await call('benchmarks/runs/' + comparedBatch.id)).report, comparedBatch.report);


  await close();
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const plan = state.splits['folder:classification'];
  assert.equal(plan.blindSeal, evaluated.protocol.referenceSha256);
  const reference = state.answerKeys[draft.id][0];
  const row = plan.rows.find((item) => item.id === reference.itemId);
  const revision = state.annotations[reference.itemId].find((item) => item.version === reference.expected.version);
  for (const item of [reference.expected, row.annotation, revision])
    item.fields.identification = 'tampered-reference';
  await writeFile(statePath, JSON.stringify(state));
  await open();
  const denied = await call('evaluation/runs', request, 400);
  assert.match(denied.error, /reference fingerprint/);
  assert.match((await call('evaluation/runs/' + evaluated.id, undefined, 400)).error, /locked test identity/);
  for (const item of [reference.expected, row.annotation, revision]) item.fields.identification = 'withheld-' + item.fields.class;
  await close(); await writeFile(statePath, JSON.stringify(state)); await open();
  await call('datasets/rights', { ...attest, uses: ['train', 'validate'], effect: 'deny' });
  const historicalPlan = await call(experimentPath);
  assert.equal(historicalPlan.orchestration.status, 'inactive');
  assert.equal(historicalPlan.authorizationStatus.training.denied, 6);
  assert.equal(historicalPlan.authorizationStatus.futureExecution, 'requalification-required');
  const trainIds = Object.entries(assignments).filter(([, part]) => part === 'train').map(([id]) => id);
  await call('datasets/rights', { ...attest, all: false, ids: trainIds, uses: ['retain'], effect: 'deny' });
  await call('datasets/rights', { ...attest, all: false, ids: trainIds, uses: ['retain'], effect: 'grant' });
  const partial = await call('datasets/rights?folder=' + folder);
  assert.equal(partial.counts.retain.denied, 4);
  await close(); await open();
  for (const id of [created.id, another.id]) await call('training/runs/' + id, undefined, 400);
  await call('evaluation/runs/' + evaluated.id, undefined, 400);
  await call('benchmarks/runs/' + comparedBatch.id, undefined, 400);
  assert.deepEqual(await call('training/runs'), []);
  assert.deepEqual(await call('evaluation/runs'), []);
  assert.deepEqual(await call('benchmarks/runs'), []);
  assert.deepEqual((await call('benchmarks/recipes')).reports, []);
  const proof = await call('training/runs/' + created.id + '/provenance');
  assert.equal(proof.manifest.body.value.access, 'minimal-proof-only');
  assert.equal(proof.manifest.body.value.graph, undefined);
  await call('training/runs/' + created.id + '/artifact?type=model', undefined, 400);
  assert.equal((await call('datasets/export?folder=' + folder)).records.length, 2);
  assert.equal((await fetch(base + '/api/datasets/file?' + new URLSearchParams({ folder, id: trainIds[0] }))).status, 400);
  const deletionPlan = await call('datasets/rights?folder=' + folder + '&deletion-plan=1');
  assert.equal(deletionPlan.executed, false);
  assert.equal(deletionPlan.items.length, 4);
  assert.ok(deletionPlan.models.some(({ subjectId }) => subjectId === 'artifact:' + created.id));
  await call('datasets/rights', { ...attest, uses: ['publish-model'], effect: 'deny' });
  assert.match((await call('training/runs/' + created.id + '/publication', undefined, 400)).error, /retain.*denied/);
  await call('datasets/rights', { ...attest, kind: 'mark-deletion' });
  assert.equal((await call('datasets/rights?folder=' + folder)).counts.retain.denied, sample.length);
  assert.match((await call(history, undefined, 400)).error, /retain.*denied/);
  assert.deepEqual(await readFile(historyPath), historyBefore);
  assert.deepEqual(await call('benchmarks/runs'), []);
  const finalDeletion = await call('datasets/rights?folder=' + folder + '&deletion-plan=1');
  for (const file of sample.filter(({ partition }) => partition === 'test'))
    assert.ok(!JSON.stringify(finalDeletion).includes(file.digest));
  assert.equal(digest(await readFile(trainedFile)), complete.artifact.sha256);
});
