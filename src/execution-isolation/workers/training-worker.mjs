// SIMULATED training: nothing is learnt. The process, its files and its confinement are real.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const request = JSON.parse(await readFile(join(process.env.UFD_INPUT, 'request.json'), 'utf8'));
const validation = request.splits.find((s) => s.role === 'validation').digest;
const delay = Number(process.env.UFD_EPOCH_MS ?? 20);
const result = { epochs: [], evaluationSha256: validation };
for (let epoch = 1; epoch <= 3; epoch += 1) {
  await new Promise((res) => setTimeout(res, delay));
  result.epochs.push({ epoch, metrics: { accuracy: 0.6 + epoch / 100 } });
}
await writeFile(join(process.env.UFD_OUTPUT, 'artifact.bin'), JSON.stringify([request.config, request.seed]));
result.executed = { config: request.config, engineVersion: '1' };
await writeFile(join(process.env.UFD_OUTPUT, 'result.json'), JSON.stringify(result));
