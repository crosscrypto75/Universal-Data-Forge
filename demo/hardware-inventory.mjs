// Read-only inventory of this machine, then an example plan. Nothing is installed or configured.
// Pass --frameworks to also run UFD's existing Python/PyTorch probes.
import { engineRegistry } from '../src/training-engines.mjs';
import { defaultProviders, discover, planResources } from '../src/resource-planner/index.mjs';

const engines = process.argv.includes('--frameworks') ? engineRegistry() : null;
const inventory = await discover(defaultProviders({
  storagePath: process.cwd(), engineStatus: engines && (() => engines.status()),
}), { timeoutMs: 45_000 });
const plan = planResources({ inventory, workload: {
  mode: 'lora', modality: 'text', parameters: 125_000_000, weightPrecision: 'fp32',
  hiddenSize: 768, layers: 12, heads: 12, loraRank: 8, batchSize: 4, contextLength: 512,
  datasetBytes: 50_000_000,
} });
for (const device of inventory.accelerators) delete device.stableId;
console.log(JSON.stringify({ inventory, plan }, null, 2));
