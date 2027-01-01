// node demo/deployment-inference.mjs [directory of the UFD worktrees, to use the real UFD-012 registry]
// Synthetic data, temporary folder, loopback only for training. Nothing is deployed anywhere.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { budgetResourceAuthority, cpuPngEngine, createDeploymentManager, localArtifacts, memoryStore,
  ufdRegistryPort } from '../src/deployment-inference/index.mjs';
import { png, trainModel } from '../test-support/trained-model.mjs';

const siblings = process.argv[2] ?? process.env.UFD_SIBLINGS;
const admin = { client: 'admin' };
const app = { client: 'app' };
const say = (kind, message) => console.log(`[${kind}] ${message}`);
const image = (category) => ({ type: 'image/png', data: png(category, 9).toString('base64') });

const first = await trainModel();
const second = await trainModel();
try {
  say('REAL', 'two CPU models trained by the existing Training Manager on synthetic pictures');
  const roots = { first: first.root, second: second.root };
  const ids = [];
  let port, revoke;
  const described = (id, root, { run }) => ({ revisionId: id, modelId: 'plants', approval: 'approved',
    restrictions: [], declared: { framework: run.engine, softwareVersion: String(run.engineVersion), format: 'ufd-json' },
    artifacts: [{ role: 'weights', root, path: `${run.id}/${run.artifact.name ?? 'model.json'}`,
      sha256: run.artifact.sha256, size: run.artifact.bytes }] });

  if (siblings) {
    const load = (path) => import(pathToFileURL(join(siblings, 'ufd-012', path)).href);
    const registryModule = await load('src/model-registry/index.mjs');
    const alice = { actor: 'alice' };
    const evaluation = 'a'.repeat(64);
    const protocol = { id: 'accuracy', version: '1', dataset: { id: 'plants', version: 'v1' },
      evaluationSha256: evaluation };
    const results = new Map();
    const registry = registryModule.createModelRegistry({ store: registryModule.memoryStore(),
      authority: { authorize: async () => true, isPerson: async () => true },
      storage: registryModule.localStorage(roots),
      provenance: { check: async () => ({ status: 'verified', reference: 'simulated' }) },
      rights: { decide: async () => ({ outcome: 'allowed', reference: 'simulated' }) },
      benchmarks: { fetch: async (id) => results.get(id), isSealed: async () => false } });
    await registry.addModel({ id: 'plants', name: 'Plants' }, alice);
    await registry.definePolicy({ id: 'release', version: '1', protocol,
      criteria: [{ metric: 'accuracy', unit: 'ratio', min: 0 }], requiredUses: ['inference'] }, alice);
    for (const [n, trained] of [first, second].entries()) {
      const input = registryModule.fromTrainingRun(trained.run, { modelId: 'plants', version: String(n + 1),
        root: n ? 'second' : 'first' });
      const { id } = await registry.register(input, alice);
      await registry.verify(id, alice);
      results.set(`r${n}`, { id: `r${n}`, stage: 'validation', artifactSha256: trained.run.artifact.sha256,
        protocol: { id: 'accuracy', version: '1' }, dataset: protocol.dataset, evaluationSha256: evaluation,
        metrics: { accuracy: { value: trained.run.metrics.at(-1).validation.accuracy, unit: 'ratio' } } });
      await registry.addEvidence(id, `r${n}`, alice);
      const verdict = await registry.qualify(id, { policy: 'release@1', ...alice });
      await registry.approve(id, { policy: 'release@1', digest: verdict.digest, ...alice });
      await registry.defineChannel({ modelId: 'plants', name: `slot-${n + 1}`, policy: 'release@1' }, alice);
      await registry.promote('plants', `slot-${n + 1}`, id, { ...alice, expected: null });
      ids.push(id);
    }
    port = ufdRegistryPort(registry);
    revoke = (id) => registry.revoke(id, { ...alice, reason: 'demonstration' });
    say('REAL', 'UFD-012 registry from its worktree: registration, verification, approval, promotion');
  } else {
    const models = { first: described('first', 'first', first), second: described('second', 'second', second) };
    ids.push('first', 'second');
    port = { describe: async (id) => models[id] };
    revoke = async (id) => { models[id].restrictions = ['revoked']; };
    say('SIMULATED', 'model registry (pass the worktrees directory to use UFD-012)');
  }
  say('SIMULATED', 'inference rights authority, provenance check, client access control');

  const resources = budgetResourceAuthority({ budget: { ramBytes: 512 * 1024 ** 2 } });
  const manager = createDeploymentManager({ store: memoryStore(), engines: [cpuPngEngine()], registry: port,
    rights: { decide: async () => ({ outcome: 'allowed', reference: 'SIMULATED' }) },
    provenance: { check: async () => ({ status: 'verified', reference: 'SIMULATED' }) },
    artifacts: localArtifacts(roots), resources,
    access: { authorize: async (client, permission) => client === 'admin' || permission === 'use' } });

  for (const [n, id] of ids.entries()) {
    const d = await manager.createDeployment({ id: `v${n + 1}`, modelId: 'plants', revisionId: id,
      ...(siblings ? { channel: `slot-${n + 1}` } : {}) }, admin);
    say('REAL', `${d.id}: revision resolved, authorised, engine ${d.engine}, isolation ${d.isolation}`);
  }
  const instance = await manager.start('v1', { ...admin, key: 'start' });
  say('REAL', `reserved (estimate) and loaded: ${instance.state}`);
  await manager.setRoute('live', 'v1', { ...admin, expected: null });
  const ask = async (requestId, items) => (await manager.submit({ requestId, target: { route: 'live' }, items }, app)).done;
  const one = await ask('single', [image(0)]);
  say('REAL', `one request: ${one.results[0].label} in ${Math.round(one.durationMs)} ms`);
  const batch = await ask('batch', [image(0), image(1)]);
  say('REAL', `batch: ${batch.results.map((r) => r.label).join(', ')}`);
  const m = (await manager.inspect(admin)).metrics[instance.id];
  say('REAL', `metrics: ${m.items} items, sampled peak ${m.sampledPeakRssBytes} bytes, GPU ${m.gpu}`);
  await manager.replace('live', 'v2', { ...admin, key: 'swap' });
  const after = await ask('after', [image(1)]);
  say('REAL', `route replaced; revision used is now ${after.revisionId === ids[1] ? 'the second' : 'WRONG'}`);
  await revoke(ids[1]);
  await manager.notifyRevocation();
  say(siblings ? 'REAL' : 'SIMULATED', 'second model revoked');
  await ask('refused', [image(1)]).then(() => say('ERROR', 'served'),
    (error) => say('REAL', `new request refused: ${error.message}`));
  const state = await manager.inspect(admin);
  say('REAL', `instances: ${Object.values(state.instances).map((i) => i.state).join(', ')}; ` +
    `reservations left: ${Object.keys(await resources.held()).length}`);
  say('PREPARED', 'other engines, GPU, remote workers, HTTP API: contracts only, nothing runs');
} finally {
  await first.close();
  await second.close();
}
