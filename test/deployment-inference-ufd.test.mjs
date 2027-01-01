// REAL: training, artifact bytes and their verification, CPU inference in the restricted process.
// SIMULATED: the model registry, the inference rights authority and the provenance check.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { budgetResourceAuthority, cpuPngEngine, localArtifacts } from '../src/deployment-inference/index.mjs';
import { admin, app, setup } from '../test-support/deployment-fixtures.mjs';
import { CLASSES, png, trainModel } from '../test-support/trained-model.mjs';

const image = (category, example = 9) => ({ type: 'image/png', data: png(category, example).toString('base64') });

test('a really trained model is loaded, asked, revoked and released', { timeout: 120_000 }, async (t) => {
  const trained = await trainModel();
  t.after(trained.close);
  const { run, root } = trained;
  const path = `${run.id}/${run.artifact.name ?? 'model.json'}`;
  const c = await setup({ engine: cpuPngEngine(), artifacts: localArtifacts({ training: root }),
    resources: budgetResourceAuthority({ budget: { ramBytes: 256 * 1024 ** 2 } }) });
  c.world.models.real = { revisionId: 'real', modelId: 'plants', approval: 'approved', restrictions: [],
    declared: { framework: run.engine, softwareVersion: String(run.engineVersion), format: 'ufd-json' },
    artifacts: [{ role: 'weights', root: 'training', path, sha256: run.artifact.sha256 }] };
  const original = await readFile(join(root, path));
  await c.manager.createDeployment({ id: 'vision', modelId: 'plants', revisionId: 'real' }, admin);
  const instance = await c.manager.start('vision', { ...admin, key: 'k' });
  assert.equal(instance.state, 'ready', instance.reason);

  const answer = await c.ask({ deploymentId: 'vision' }, { items: [image(0), image(1)] });
  assert.equal(answer.status, 'succeeded', JSON.stringify(answer));
  assert.deepEqual(answer.results, [{ kind: 'classification', label: CLASSES[0] },
    { kind: 'classification', label: CLASSES[1] }]);
  assert.equal(answer.trace.simulated, false);
  const observed = (await c.manager.inspect(admin)).metrics[instance.id];
  assert.ok(observed.sampledPeakRssBytes > 0 && observed.sampledPeakRssBytes < 128 * 1024 ** 2,
    'the reservation estimate covers what was sampled');
  await assert.rejects(c.ask({ deploymentId: 'vision' }, { items: [{ type: 'image/png', data: 'AAAA' }] }),
    { code: 'invalid-input' });

  const cancelled = await c.manager.submit({ requestId: 'stop-me', target: { deploymentId: 'vision' },
    items: Array(8).fill(image(0)) }, app);
  await c.manager.cancel('stop-me', app);
  assert.equal((await cancelled.done).status, 'cancelled');

  c.world.models.real.restrictions = ['revoked'];
  await c.manager.notifyRevocation();
  await assert.rejects(c.ask({ deploymentId: 'vision' }, { items: [image(0)] }), /revoked/);
  assert.deepEqual(await c.held(), {});
  assert.deepEqual(await readFile(join(root, path)), original, 'the artifact is left untouched');

  // Modified on disk: a new instance does not load it.
  c.world.models.real.restrictions = [];
  await writeFile(join(root, path), Buffer.concat([original, Buffer.from(' ')]));
  const again = await c.manager.start('vision', { ...admin, key: 'k2' });
  assert.equal(again.state, 'failed');
  assert.match(again.reason, /integrity/);
  await writeFile(join(root, path), original);
});

test('the existing engine refuses what it cannot run', () => {
  const engine = cpuPngEngine();
  const model = (declared) => ({ declared: { framework: 'ufd-cpu-png', softwareVersion: '1', format: 'ufd-json',
    ...declared } });
  assert.equal(engine.supports(model({})), true);
  for (const other of [{ framework: 'torch' }, { format: 'onnx' }, { softwareVersion: '2' }])
    assert.equal(engine.supports(model(other)), false);
});
