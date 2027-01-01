// SIMULATED registry, rights, provenance, access control and engine. Artifact files are real.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { budgetResourceAuthority, createDeploymentManager, localArtifacts, memoryStore,
  simulatedEngine } from '../src/deployment-inference/index.mjs';

export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const admin = { client: 'admin' };
export const app = { client: 'app' };
export const text = (data = 'leaf') => ({ type: 'text/plain', data });
export const gate = () => {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
};
const GRANTS = { admin: ['use', 'inspect', 'administer', 'load', 'stop', 'policy'], app: ['use'], other: ['use'] };

export async function setup({ behaviour, capabilities, budget = { ramBytes: 100 }, engine, ...options } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ufd-deploy-'));
  const world = { models: {}, rights: 'allowed', provenance: 'verified', down: {}, current: {} };
  const deps = {
    store: memoryStore(), engines: [engine ?? simulatedEngine({ behaviour, capabilities })],
    registry: {
      async describe(id) {
        if (world.down.registry) throw Error('down');
        return structuredClone(world.models[id]) ?? null;
      },
      resolve: async (modelId, channel) => world.current[`${modelId}/${channel}`],
    },
    rights: { decide: async ({ revisionId }) => {
      if (world.down.rights) throw Error('down');
      return { outcome: world.models[revisionId].rights ?? world.rights, reference: 'simulated-rights' };
    } },
    provenance: { check: async () => {
      if (world.down.provenance) throw Error('down');
      return { status: world.provenance, reference: 'simulated-provenance' };
    } },
    artifacts: localArtifacts({ models: root }),
    resources: budgetResourceAuthority({ budget }),
    access: { authorize: async (client, permission) => GRANTS[client]?.includes(permission) === true },
    // The simulated engine runs nothing; only a test host accepts it in process.
    minimumIsolation: 'in-process',
    ...options,
  };
  const manager = createDeploymentManager(deps);

  async function model(id, { declared = {}, bytes = `weights of ${id}`, ...extra } = {}) {
    await mkdir(join(root, id), { recursive: true });
    await writeFile(join(root, id, 'weights.bin'), bytes);
    world.models[id] = { revisionId: id, modelId: 'plants', approval: 'approved', restrictions: [],
      declared: { format: 'custom', ...declared },
      artifacts: [{ role: 'weights', root: 'models', path: `${id}/weights.bin`, sha256: sha(bytes) }], ...extra };
    return id;
  }
  async function deployment(id, { revisionId = `rev-${id}`, ...config } = {}) {
    if (!world.models[revisionId]) await model(revisionId);
    return manager.createDeployment({ id, modelId: 'plants', revisionId, isolation: 'in-process', ...config }, admin);
  }
  /** A deployment with one ready instance. */
  async function ready(id = 'one', config = {}) {
    await deployment(id, config);
    return manager.start(id, { ...admin, key: 'k1' });
  }
  const ask = async (target, extra = {}, who = app) => (await manager.submit(
    { requestId: extra.requestId ?? sha(String(Math.random())).slice(0, 12), target, items: [text()], ...extra }, who)).done;
  return { root, world, deps, manager, model, deployment, ready, ask, held: () => deps.resources.held() };
}
