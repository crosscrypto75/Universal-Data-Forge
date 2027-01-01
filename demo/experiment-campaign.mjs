// A synthetic LoRA campaign: plan, approval, stopping advice and resumption. Nothing is executed.
import {
  createCampaign, evaluateStopping, mocks, planCampaign, resumePlan, transition, transitionExperiment,
} from '../src/experiment-planner/index.mjs';

const GiB = 1024 ** 3;
const validation = 'b0'.repeat(32);
const manifest = {
  schemaVersion: 1, id: 'demo-lora', objective: 'Find a small LoRA setting on synthetic data',
  protocolVersion: '1', taskType: 'text-generation', architectures: [{ id: 'tiny-gpt2' }],
  datasets: [{ id: 'synthetic', version: '1' }],
  splits: [{ id: 'split-1', datasetId: 'synthetic', role: 'train' },
    { id: 'split-1', datasetId: 'synthetic', role: 'validation' }],
  space: {
    learningRate: { type: 'float', range: { min: 0.001, max: 0.1, scale: 'log', steps: 3 } },
    loraRank: { type: 'int', values: [4, 8] },
  },
  strategy: { type: 'grid' }, seeds: [11, 12, 13],
  metrics: [{ id: 'accuracy', unit: 'ratio', direction: 'higher', stage: 'validation' }],
  hardware: { devices: ['cpu'], maxRamBytes: 8 * GiB, storageBytes: 20 * GiB },
  budgets: { maxExperiments: 12, maxExperimentSeconds: 900, maxCampaignSeconds: 7200, maxConcurrent: 1,
    maxCost: { amount: 0, currency: 'EUR' } },
  stopping: [{ type: 'no-improvement', metric: 'accuracy', patience: 2 }],
};
const plan = planCampaign({
  manifest,
  splitAuthority: mocks.splitAuthority({
    'split-1/train': { role: 'train', digest: 'a0'.repeat(32), datasetVersion: '1' },
    'split-1/validation': { role: 'validation', digest: validation, datasetVersion: '1' },
  }),
  ports: {
    rights: mocks.rights(), quality: mocks.quality(),
    // Cost is left unknown on purpose: it must not be read as free.
    estimate: ({ config }) => ({ verdict: 'compatible-with-conditions', device: 'cpu', ramBytes: 2 * GiB,
      vramBytes: 0, storageBytes: GiB, seconds: { lower: 200, upper: 300 + config.loraRank * 20 } }),
  },
});
console.log('experiments:', plan.experiments.length, JSON.stringify(plan.budget));
console.log('approval needed:', plan.approvalRequired.join(', '));

const event = { at: '2026-01-01T00:00:00Z', actor: 'demo' };
let record = transition(createCampaign(plan), 'planned', event);
record = transition(record, 'ready', { ...event, approves: plan.approvalRequired });
record = transition(record, 'running', event);
const first = plan.experiments[0].id;
record = transitionExperiment(record, first, 'ready', event);
record = transitionExperiment(record, first, 'running', event);

const advice = evaluateStopping({ manifest, plan, results: [{ experimentId: first, stage: 'validation',
  evaluationSha256: validation, status: 'running',
  epochs: [0.4, 0.5, 0.5, 0.49].map((accuracy, i) => ({ epoch: i + 1, metrics: { accuracy } })) }] });
console.log('advice:', advice.experiments[0].recommendation, '-', advice.reasons[0].reason);

record = transitionExperiment(record, first, 'interrupted', event);
record = transition(record, 'interrupted', event);
const resume = resumePlan({ record, plan, results: [{ experimentId: first, checkpointSha256: 'c0'.repeat(32) }] });
console.log('resume:', resume.items[0].action, '| automatic start:', resume.autoStart);
