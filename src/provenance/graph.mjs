// Lineage consistency and dataset impact over the recorded relations only.
import { compare, ensure, kindOf, references } from './schema.mjs';

export function lineageIssues(graph) {
  const issues = [];
  const add = (code, nodeId, ref) => issues.push({ code, nodeId, ...(ref ? { ref } : {}) });
  const artifacts = new Map();
  for (const node of graph.nodes) {
    for (const { id, kind, via } of references(node)) {
      const target = graph.byId.get(id);
      if (!target) add(via === 'parents' ? 'unknown-parent' : 'unknown-reference', node.id, id);
      else if (kindOf(target) !== kind) add('wrong-reference-type', node.id, id);
    }
    if (node.type === 'adapter' && !node.parents?.length) add('adapter-without-base', node.id);
    if (['quantized', 'export'].includes(node.type) && !node.parents?.length && !node.producedBy)
      add('derived-without-source', node.id);
    if (node.startedAt && node.finishedAt && node.finishedAt < node.startedAt)
      add('finished-before-start', node.id);

    const run = node.producedBy && graph.byId.get(node.producedBy);
    if (run?.type === 'run') {
      if (run.status && run.status !== 'completed' && node.type !== 'checkpoint')
        add('produced-by-unfinished-run', node.id, run.id);
      const inputs = run.parents ?? [];
      // A parent is either an input of the run or an output of the same run.
      for (const parent of node.parents ?? [])
        if (!inputs.includes(parent) && graph.byId.get(parent)?.producedBy !== run.id)
          add('parent-not-a-run-input', node.id, parent);
      if (inputs.length && !node.parents?.length) add('run-input-not-declared-as-parent', node.id);
    }
    if (node.manifestSha256 && (node.artifacts ?? []).some((a) =>
      a.role === 'manifest' && a.sha256 && a.sha256 !== node.manifestSha256))
      add('manifest-digest-differs', node.id);
    if (node.type === 'evaluation') {
      const model = graph.byId.get(node.model);
      const digests = (model?.artifacts ?? []).map((a) => a.sha256);
      if (model && node.modelSha256 && !digests.includes(node.modelSha256))
        add('evaluated-digest-differs', node.id, node.model);
      const training = graph.byId.get(model?.producedBy ?? '')?.datasets ?? [];
      if (training.some((d) => d.id === node.dataset && d.partition === node.partition &&
        (!d.splitId || d.splitId === node.splitId)))
        add('evaluated-on-training-data', node.id, node.model);
    }
    for (const artifact of node.artifacts ?? []) {
      const key = `${artifact.root}/${artifact.path}`.toLowerCase();
      const seen = artifacts.get(key);
      if (seen && seen.sha256 !== artifact.sha256) add('conflicting-artifact-digest', node.id, seen.nodeId);
      artifacts.set(key, { nodeId: node.id, sha256: artifact.sha256 });
    }
  }
  return issues.sort((a, b) => compare(a.nodeId, b.nodeId) || compare(a.code, b.code) ||
    compare(a.ref ?? '', b.ref ?? ''));
}

// Why the training data behind a node cannot be fully known, inherited along the lineage.
function gaps(graph) {
  const result = new Map();
  for (const id of graph.order) {
    const node = graph.byId.get(id);
    const own = new Set();
    for (const ref of references(node)) {
      const target = graph.byId.get(ref.id);
      if (!target || kindOf(target) !== ref.kind) own.add('unresolved-reference');
      else for (const why of result.get(ref.id)) own.add(why);
    }
    if (node.type === 'run' && !node.datasets?.length) own.add('run-datasets-unknown');
    if (node.type === 'pretrained' && !node.producedBy) own.add('pretraining-data-unknown');
    else if (kindOf(node) === 'model' && !node.producedBy) own.add('producing-run-unknown');
    result.set(id, own);
  }
  return result;
}

/** Models that may be concerned when these datasets change or are revoked. */
export function datasetImpact(graph, datasetIds) {
  const wanted = [...new Set(datasetIds)].sort(compare);
  const unknownDatasets = wanted.filter((id) => graph.byId.get(id)?.type !== 'dataset');
  const affected = new Map();
  const reach = (id, why) => {
    if (!affected.has(id)) affected.set(id, new Set());
    const before = affected.get(id).size;
    affected.get(id).add(why);
    return affected.get(id).size > before;
  };
  for (const id of wanted)
    if (!unknownDatasets.includes(id) || !graph.byId.has(id)) reach(id, 'source');
  // Topological order: every source of a node is settled before the node itself.
  for (const id of graph.order) {
    const node = graph.byId.get(id);
    for (const ref of references(node)) {
      if (!affected.has(ref.id) || node.type === 'evaluation') continue;
      if (ref.via === 'datasets')
        reach(id, node.datasets.find((d) => d.id === ref.id).partition === 'train'
          ? 'trained-on' : 'validated-on');
      else if (ref.via === 'producedBy') for (const why of affected.get(ref.id)) reach(id, why);
      else reach(id, node.type === 'dataset' ? 'derived-dataset' : 'derived-from-affected');
    }
  }
  const unresolved = gaps(graph);
  const models = graph.nodes.filter((n) => kindOf(n) === 'model');
  const cannotRuleOut = models.filter((n) => !affected.has(n.id) && unresolved.get(n.id).size)
    .map((n) => ({ id: n.id, reasons: [...unresolved.get(n.id)].sort(compare) }));
  return {
    datasets: wanted,
    unknownDatasets,
    affectedModels: models.filter((n) => affected.has(n.id))
      .map((n) => ({ id: n.id, reasons: [...affected.get(n.id)].sort(compare) })),
    affectedEvaluations: graph.nodes
      .filter((n) => n.type === 'evaluation' && (wanted.includes(n.dataset) || affected.has(n.model)))
      .map((n) => n.id),
    cannotRuleOut,
    // Never "complete": only recorded relations can be examined.
    completeness: cannotRuleOut.length || unknownDatasets.length || lineageIssues(graph).length
      ? 'incomplete' : 'no-gap-detected',
  };
}
