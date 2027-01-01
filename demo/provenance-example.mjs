// Synthetic example: verify two files, report lineage, then alter the base weights.
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  datasetImpact, loadProvenance, provenanceReport, verifyArtifacts,
} from '../src/provenance/index.mjs';

const dir = await mkdtemp(join(tmpdir(), 'ufd-provenance-demo-'));
try {
  const file = async (path, content) => {
    await writeFile(join(dir, path), content);
    return { path, sha256: createHash('sha256').update(content).digest('hex'), role: 'weights' };
  };
  const graph = loadProvenance({ schemaVersion: 1, nodes: [
    { id: 'corpus', type: 'dataset', version: '1' },
    { id: 'base', type: 'pretrained', origin: 'synthetic',
      artifacts: [await file('base.bin', 'base')] },
    { id: 'tune', type: 'run', parents: ['base'],
      datasets: [{ id: 'corpus', partition: 'train' }] },
    { id: 'adapter', type: 'adapter', parents: ['base'], producedBy: 'tune',
      artifacts: [await file('adapter.bin', 'adapter')] },
  ] });

  const show = async (title) => {
    const report = provenanceReport(graph, {
      verification: await verifyArtifacts(graph, { roots: { default: dir } }),
    });
    const model = report.models.find((m) => m.id === 'adapter');
    console.log(title, JSON.stringify({
      integrity: model.integrity,
      documentation: model.documentation.status,
      reproducibility: model.reproducibility.status,
    }));
    return model;
  };
  const model = await show('before:');
  console.log('missing:', model.documentation.missing.join(', '));
  await writeFile(join(dir, 'base.bin'), 'BASE');
  await show('after altering the base:');
  console.log('revoking corpus:', JSON.stringify(datasetImpact(graph, ['corpus'])));
} finally {
  await rm(dir, { recursive: true, force: true });
}
