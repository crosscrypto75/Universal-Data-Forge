// Builds plans in the format published by the experiment planner, without its code.
import { createOrchestrator, memoryStore, simulatedEngine } from '../src/experiment-orchestrator/index.mjs';
import { digest } from '../src/experiment-orchestrator/core.mjs';

export const hash = (name) => digest([name]);
export const SPLITS = [
  { id: 'split-train', datasetId: 'plants', role: 'train', digest: hash('train') },
  { id: 'split-val', datasetId: 'plants', role: 'validation', digest: hash('validation') },
];
export const TEST_DIGEST = hash('test');

export function campaign({ id = 'campaign-a', seeds = [1, 2, 3], budgets = {}, estimate = {},
  hardware = {}, acceptance = [{ metric: 'accuracy', min: 0.5 }], configuration = { learningRate: 0.02 },
  planSplits = SPLITS, datasetVersion = 'v1' } = {}) {
  const manifest = {
    schemaVersion: 1, id, objective: 'test', protocolVersion: '1', taskType: 'image-classification',
    architectures: [{ id: 'linear' }], datasets: [{ id: 'plants', version: datasetVersion }],
    splits: planSplits.map(({ id: splitId, datasetId, role }) => ({ id: splitId, datasetId, role })),
    space: {}, strategy: { type: 'grid' }, seeds,
    metrics: [{ id: 'accuracy', unit: 'ratio', direction: 'higher', stage: 'validation' }],
    hardware: { devices: ['cpu'], maxRamBytes: 1000, storageBytes: 100_000, ...hardware },
    budgets: { maxExperiments: 10, maxExperimentSeconds: 100, maxCampaignSeconds: 10_000,
      maxConcurrent: 1, maxCost: { amount: 100, currency: 'EUR' }, safetyMargin: 0, ...budgets },
    acceptance, stopping: [],
  };
  const context = { taskType: manifest.taskType, protocolVersion: '1', datasets: manifest.datasets,
    splits: planSplits.map((s) => [s.role, s.digest]).sort() };
  const experiments = seeds.map((seed) => {
    const architecture = { id: 'linear' };
    const config = { ...configuration };
    const configFingerprint = digest({ ...context, architecture, config });
    const fingerprint = digest({ configFingerprint, seed });
    return { id: `exp-${fingerprint.slice(0, 16)}`, fingerprint, configFingerprint, architecture, config,
      seed, state: 'planned', reasons: [], uncertainties: [],
      estimate: { verdict: 'compatible-by-estimate', device: 'cpu', ramBytes: 100, vramBytes: 0,
        storageBytes: 10, seconds: { lower: 10, upper: 40 }, cost: { lower: 1, upper: 5, currency: 'EUR' },
        ...estimate } };
  });
  const body = { schemaVersion: 1, kind: 'ufd.experiment-plan', campaignId: id,
    manifestFingerprint: digest(manifest), strategy: { type: 'grid', operational: true }, splits: planSplits,
    experiments, budget: { planned: experiments.length }, approvalRequired: [] };
  return { manifest, plan: { planFingerprint: digest(body), ...body } };
}

export function hostAuthority(overrides = {}) {
  const splits = Object.fromEntries(SPLITS.map((s) => [s.id,
    { role: s.role, digest: s.digest, datasetVersion: 'v1', locked: true }]));
  return {
    splits,
    authorize: async (_action, actor) => actor === 'alice',
    split: async (id) => splits[id] ?? null,
    finalTest: async () => ({ role: 'test', locked: true, conditionsValidated: true, digest: TEST_DIGEST,
      datasetVersion: 'v1' }),
    ...overrides,
  };
}

export const alice = { actor: 'alice' };

export async function setup({ spec = {}, engineOptions = {}, options = {}, policy } = {}) {
  const engine = options.engine ?? simulatedEngine(engineOptions);
  const authority = options.authority ?? hostAuthority();
  const store = options.store ?? memoryStore();
  let now = Date.parse('2027-01-01T00:00:00Z');
  const time = { advance: (seconds) => { now += seconds * 1000; } };
  const deps = { store, engine, authority, clock: () => now,
    capacity: async () => ({ ramBytes: 1000, storageBytes: 100_000 }), ...options };
  const orchestrator = createOrchestrator(deps);
  const input = campaign(spec);
  const id = await orchestrator.register({ ...input, policy });
  const ids = input.plan.experiments.map((x) => x.id);
  return { orchestrator, engine, authority, store, time, deps, input, id, ids,
    restart: () => createOrchestrator(deps) };
}

export async function approve(o, id) {
  const need = await o.requirements(id);
  await o.approve(id, { ...alice, approvalDigest: need.approvalDigest, acknowledges: need.acknowledge });
}
export async function launch(context) {
  await approve(context.orchestrator, context.id);
  await context.orchestrator.start(context.id);
  await context.orchestrator.tick();
}
export async function drive(context, rounds = 30) {
  for (let i = 0; i < rounds; i++) {
    context.engine.advance();
    await context.orchestrator.tick();
  }
  return context.orchestrator.status(context.id);
}
