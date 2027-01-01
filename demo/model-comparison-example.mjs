// Synthetic validation results for three configurations, three seeds each. No model is run.
import { compareModels } from '../src/model-comparison/index.mjs';

const set = 'c0'.repeat(32);
const protocol = {
  schemaVersion: 1, id: 'demo', version: '1', taskType: 'classification', stage: 'validation',
  dataset: { id: 'synthetic', version: '1' }, evaluationSha256: set,
  metrics: [{ id: 'accuracy', unit: 'ratio', required: true }, { id: 'latency_p50_ms', unit: 'ms' },
    { id: 'model_size_bytes', unit: 'bytes' }],
};
const configurations = [
  ['large', 'fp32', [0.924, 0.931, 0.918], 38, 44_000_000],
  ['large-int8', 'int8', [0.915, 0.909, 0.921], 19, 11_000_000],
  ['tiny', 'fp32', [0.861, 0.874, 0.852], 7, 3_000_000],
];
const results = configurations.flatMap(([id, quantization, scores, latency, size]) =>
  scores.map((accuracy, seed) => ({
    id: `${id}-${seed}`, model: { id, version: '1', quantization }, seed, stage: 'validation',
    protocol: { id: 'demo', version: '1' }, dataset: protocol.dataset, evaluationSha256: set,
    hardware: { cpu: 'synthetic' }, sampleCount: 1000,
    metrics: { accuracy: { value: accuracy, unit: 'ratio' },
      latency_p50_ms: { value: latency, unit: 'ms' },
      model_size_bytes: { value: size, unit: 'bytes' } },
  })));

const report = compareModels({ protocol, results, selection: {
  criteria: [{ metric: 'accuracy', weight: 3 }, { metric: 'latency_p50_ms', weight: 1 },
    { metric: 'model_size_bytes', weight: 1 }],
  thresholds: [{ metric: 'accuracy', min: 0.85 }],
} });
const short = (id) => id.split('@')[0];
for (const { id, score, values } of report.selection.ranking)
  console.log(short(id).padEnd(11), score.toFixed(3), JSON.stringify(values));
console.log('Pareto front:', report.selection.paretoFront.map(short).join(', '));
for (const pair of report.comparisons.filter((p) => p.metric === 'accuracy'))
  console.log(`accuracy ${short(pair.a)} vs ${short(pair.b)}: ${pair.verdict}`);
console.log('decision:', report.selection.decision);
