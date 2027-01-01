// Translates existing UFD training and evaluation records into a manifest. Read-only.
// What UFD does not record (code commit, dataset manifest digest) is left unknown.

const scalars = (value = {}) => Object.fromEntries(Object.entries(value).filter(([, v]) =>
  // Paths are dropped: they can reveal the local user name.
  ['number', 'boolean'].includes(typeof v) || (typeof v === 'string' && v && !/[\\/]/.test(v))));
const status = { complete: 'completed', failed: 'failed', cancelled: 'cancelled',
  interrupted: 'interrupted' };

/**
 * `runs` come from the training service, `evaluations` from blind evaluation. Artifact paths
 * are relative to the roots `training` (<dataDir>/.ufd-training), `bases` (language bases) and
 * `weights` (<dataDir>/.ufd-vision-weights).
 */
export function manifestFromUfd({ runs = [], evaluations = [], redacted = false }) {
  const nodes = new Map();
  const add = (node) => nodes.set(node.id, node);
  for (const run of runs) {
    const runId = `ufd-run:${run.id}`;
    const lineage = run.provenance;
    const datasetId = 'ufd-split:' + run.splitId + (lineage ? ':' + lineage.dataset.sha256 : '');
    const finalAttempt = lineage?.attempts.at(-1);
    const authorizations = lineage?.attempts.flatMap(({ rights, dispatchRights }) =>
      [rights?.sha256, dispatchRights?.sha256].filter(Boolean));
    // Revoking a folder must reach every split made from it.
    const folderId = redacted ? 'ufd-folder:withheld' : 'ufd-folder:' + run.folder;
    add({ id: folderId, type: 'dataset' });
    add({ id: datasetId, type: 'dataset', version: run.datasetVersion, parents: [folderId],
      splits: [{ id: run.splitId }],
      ...(lineage ? { manifestSha256: lineage.dataset.sha256, authorizationRefs: authorizations } : {}) });

    const parents = [];
    if (run.base) {
      const id = `ufd-base:${run.base.sha256}`;
      parents.push(id);
      add({
        id, type: 'pretrained', name: run.base.id, version: run.base.revision,
        architecture: run.base.architecture, license: run.base.license,
        ...(run.base.reference ? { origin: run.base.reference } : {}),
        artifacts: Object.entries(run.base.fingerprints ?? {}).map(([file, sha256]) => ({
          root: 'bases', path: `${run.base.id}/${file}`, sha256,
          role: file === 'model.safetensors' ? 'weights' : 'config',
        })),
      });
    }
    if (run.pretrained) {
      const id = `ufd-pretrained:${run.pretrained.sha256}`;
      parents.push(id);
      const { architecture, license, revision, repository, sha256, bytes } = run.pretrained;
      add({
        id, type: 'pretrained', name: run.pretrained.id, architecture, license, version: revision,
        ...(repository ? { origin: `https://huggingface.co/${repository}/tree/${revision}` } : {}),
        artifacts: [{ root: 'weights', path: `${sha256}.safetensors`, sha256, size: bytes,
          role: 'weights' }],
      });
    }

    const environment = scalars(run.runtime);
    const { seed, ...hyperparameters } = run.config ?? {};
    add({
      id: runId, type: 'run', parents,
      framework: { name: run.engine, version: String(run.engineVersion) },
      hyperparameters,
      ...(finalAttempt ? { code: finalAttempt.code, executor: finalAttempt.executor } : {}),
      ...(seed === undefined ? {} : { seeds: [seed] }),
      ...(Object.keys(environment).length ? { environment } : {}),
      // Remote authorization, bindings and host details are deliberately not copied.
      hardware: scalars({ device: run.device, provider: run.compute?.providerId,
        resource: run.compute?.resourceId }),
      startedAt: run.createdAt,
      ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
      ...(status[run.status] ? { status: status[run.status] } : { status: 'running' }),
      datasets: ['train', 'validation'].map((partition) =>
        ({ id: datasetId, splitId: run.splitId, partition })),
    });

    const file = (name, integrity, role) => ({
      root: 'training', path: `${run.id}/${name}`, sha256: integrity.sha256,
      ...(integrity.bytes === undefined ? {} : { size: integrity.bytes }), role,
    });
    if (run.checkpoint)
      add({
        id: `ufd-checkpoint:${run.id}`, type: 'checkpoint', producedBy: runId, parents,
        artifacts: (run.metrics?.filter(({ checkpointSha256 }) => checkpointSha256).length
          ? run.metrics.filter(({ checkpointSha256 }) => checkpointSha256).map(({ epoch, checkpointSha256 }) =>
            ({ epoch, sha256: checkpointSha256, ...(epoch === run.checkpoint.epoch ? { bytes: run.checkpoint.bytes } : {}) }))
          : [run.checkpoint]).map((checkpoint) => file('checkpoint-' + checkpoint.epoch +
            (run.base ? '.safetensors' : '.json'), checkpoint, 'weights')),
      });
    if (run.artifact)
      add({
        id: `ufd-model:${run.id}`, type: run.base ? 'adapter' : 'model', producedBy: runId, parents,
        name: run.engine, version: String(run.engineVersion),
        ...(run.base ? { architecture: `${run.base.architecture}+lora` }
          : { architecture: run.engine }),
        artifacts: [file(run.artifact.name ?? 'model.json', run.artifact, 'weights')],
      });
  }
  for (const record of evaluations) {
    if (record.status !== 'complete') continue;
    const metrics = scalars(record.metrics);
    add({
      id: `ufd-evaluation:${record.id}`, type: 'evaluation',
      model: `ufd-model:${record.model.id}`, modelSha256: record.model.sha256,
      dataset: (() => {
        const dataset = runs.find((run) => run.id === record.model.id)?.provenance?.dataset;
        return 'ufd-split:' + record.protocol.splitId + (dataset ? ':' + dataset.sha256 : '');
      })(), splitId: record.protocol.splitId,
      partition: 'test',
      protocol: { id: record.protocol.id },
      ...(Object.keys(metrics).length ? { metrics } : {}),
      conditions: scalars({ ...record.hardware, ...record.runtime }),
    });
  }
  return { schemaVersion: 1, nodes: [...nodes.values()] };
}
