// Deterministic report. "verified" means this module checked bytes; everything else that is
// present is only "declared".
import { datasetImpact, lineageIssues } from './graph.mjs';
import { isVerification } from './integrity.mjs';
import { canonical, compare, digest, ensure, kindOf, references } from './schema.mjs';

const severity = ['intact', 'unverifiable', 'missing', 'altered'];
const worst = (values) =>
  values.reduce((a, b) => (severity.indexOf(b) > severity.indexOf(a) ? b : a), 'intact');
const present = (value) =>
  value !== undefined && (typeof value !== 'object' || Object.keys(value).length > 0);

const at = (node, path) => path.split('.').reduce((value, key) => value?.[key], node);

// Fields of a single node that are needed to document how a model came to be.
function missingFields(graph, node) {
  const missing = [];
  const need = (target, ...paths) => {
    for (const path of paths)
      if (!present(at(target, path))) missing.push(`${target.id}:${path}`);
  };
  need(node, 'name', 'version', 'architecture', 'license');
  if (!node.artifacts?.some((a) => a.sha256)) missing.push(`${node.id}:artifacts.sha256`);
  if (node.type === 'pretrained' && !node.producedBy) {
    need(node, 'origin');
    return missing;
  }
  const run = graph.byId.get(node.producedBy);
  if (run?.type !== 'run') return [...missing, `${node.id}:producedBy`];
  need(run, 'framework.name', 'framework.version', 'hyperparameters', 'seeds', 'code.commit',
    'startedAt', 'finishedAt', 'status', 'datasets');
  if (run.code?.dirty !== false) missing.push(`${run.id}:code.dirty=false`);
  for (const { id } of run.datasets ?? []) {
    const dataset = graph.byId.get(id);
    if (dataset?.type !== 'dataset') missing.push(`${run.id}:dataset:${id}`);
    else need(dataset, 'version', 'manifestSha256');
  }
  return missing;
}

function environment(graph, node) {
  const run = graph.byId.get(node.producedBy);
  if (node.type === 'pretrained' && !run) return 'not-applicable';
  return present(run?.environment) && present(run?.hardware) && present(run?.framework?.version)
    ? 'complete' : 'incomplete';
}

function evaluationStatus(graph, node, flagged) {
  const found = graph.nodes.filter((n) => n.type === 'evaluation' && n.model === node.id);
  if (!found.length) return 'none';
  const documented = found.some((e) => !flagged.has(e.id) && e.protocol && e.splitId && present(e.metrics) &&
    present(e.conditions) && e.limitations && graph.byId.get(e.dataset)?.version);
  return documented ? 'documented' : 'incomplete';
}

// Everything that must be identical for two runs to be the same experiment.
function experiment(graph, model) {
  const run = graph.byId.get(model.producedBy);
  if (run?.type !== 'run') return null;
  return canonical({
    framework: run.framework, hyperparameters: run.hyperparameters, seeds: run.seeds,
    commit: run.code?.commit,
    datasets: (run.datasets ?? []).map((d) => [
      graph.byId.get(d.id)?.manifestSha256, d.splitId, d.partition,
    ]).sort(),
    parents: (run.parents ?? []).map((id) =>
      (graph.byId.get(id)?.artifacts ?? []).map((a) => a.sha256).sort()).sort(),
  });
}
const weightsOf = (node) => (node.artifacts ?? []).filter((a) => a.role === 'weights');

/**
 * `attestations` come from the host, never from the manifest: this module cannot know that
 * two executions were independent.
 */
export function provenanceReport(graph, { verification, attestations = [] } = {}) {
  ensure(verification === undefined ||
    (isVerification(verification) && verification.graphDigest === graph.digest),
  'untrusted-verification');
  const checks = new Map();
  for (const result of verification?.results ?? []) {
    if (!checks.has(result.nodeId)) checks.set(result.nodeId, []);
    checks.get(result.nodeId).push(result);
  }
  const known = new Map();
  const inspect = (node) => node.artifacts?.length
    ? worst(node.artifacts.map((artifact) => (checks.get(node.id) ?? [])
      .find((r) => r.root === artifact.root && r.path === artifact.path))
      .map((r) => (!r ? 'unverifiable' : r.status === 'refused' ? 'altered' : r.status)))
    : 'unverifiable';
  const own = (node) => {
    if (!known.has(node.id)) known.set(node.id, inspect(node));
    return known.get(node.id);
  };

  // Integrity of everything a node depends on, in one topological pass.
  const dependencies = new Map();
  for (const id of graph.order) {
    const node = graph.byId.get(id);
    dependencies.set(id, worst(references(node).map(({ id: ref }) => {
      const target = graph.byId.get(ref);
      if (!target) return 'missing';
      // A run produces no file of its own; only its inputs count.
      return worst([dependencies.get(ref), target.type === 'run' ? 'intact' : own(target)]);
    })));
  }
  const documented = new Map();
  const missingByModel = new Map();
  const issues = lineageIssues(graph);
  // A model is coherent only if neither it nor anything it depends on has a lineage issue.
  const flagged = new Set(issues.map((issue) => issue.nodeId));
  const coherent = new Map();
  for (const id of graph.order)
    coherent.set(id, !flagged.has(id) &&
      references(graph.byId.get(id)).every((r) => coherent.get(r.id) ?? false));
  for (const id of graph.order) {
    const node = graph.byId.get(id);
    if (kindOf(node) !== 'model') {
      documented.set(id, references(node).every((r) => documented.get(r.id) ?? false));
      continue;
    }
    const missing = missingFields(graph, node);
    const upstream = references(node).filter((r) => !(documented.get(r.id) ?? false))
      .map((r) => `${node.id}:lineage:${r.id}`);
    documented.set(id, missing.length + upstream.length === 0);
    missingByModel.set(id, [...missing, ...upstream].sort(compare));
  }

  const models = graph.nodes.filter((n) => kindOf(n) === 'model').map((node) => {
    const result = {
      id: node.id,
      type: node.type,
      integrity: { artifacts: own(node), dependencies: dependencies.get(node.id) },
      documentation: {
        status: documented.get(node.id) ? 'documented' : 'insufficient',
        missing: missingByModel.get(node.id),
      },
      lineage: coherent.get(node.id) ? 'coherent' : 'issues',
      environment: environment(graph, node),
      evaluation: evaluationStatus(graph, node, flagged),
    };
    const assessable = documented.get(node.id) && coherent.get(node.id) &&
      result.integrity.artifacts === 'intact' &&
      result.integrity.dependencies === 'intact' && result.environment === 'complete';
    result.reproducibility = { status: assessable ? 'documented-not-reproduced' : 'not-assessable' };
    return result;
  });
  const byModel = new Map(models.map((m) => [m.id, m]));

  const rejected = [];
  const ordered = [...attestations].sort((a, b) => compare(canonical(a), canonical(b)));
  for (const claim of ordered) {
    const { original, reproduction, attestedBy, tolerance } = claim;
    const first = byModel.get(original);
    const second = byModel.get(reproduction);
    const [a, b] = [graph.byId.get(original), graph.byId.get(reproduction)];
    const runs = [a, b].map((n) => graph.byId.get(n?.producedBy));
    const why =
      typeof attestedBy !== 'string' || !attestedBy.trim() ? 'no-attester'
        : !first || !second || original === reproduction ? 'unknown-model'
        : first.reproducibility.status === 'not-assessable' ||
          second.reproducibility.status === 'not-assessable' ? 'not-assessable'
        : runs[0].id === runs[1].id || !runs[0].executor || !runs[1].executor ||
          runs[0].executor === runs[1].executor ? 'not-a-separate-execution'
        : experiment(graph, a) !== experiment(graph, b) ? 'different-experiment'
        : !weightsOf(a).length || !weightsOf(b).length ? 'no-weights'
        // The same file listed twice proves nothing.
        : weightsOf(a).some((x) => weightsOf(b).some((y) =>
          `${x.root}/${x.path}`.toLowerCase() === `${y.root}/${y.path}`.toLowerCase())) ? 'same-file'
        : null;
    if (why) {
      rejected.push({ original, reproduction, reason: why });
      continue;
    }
    const identical = canonical(weightsOf(a).map((x) => x.sha256).sort()) ===
      canonical(weightsOf(b).map((x) => x.sha256).sort());
    const verdict = identical ? 'identical-weights'
      : withinTolerance(graph, own, original, reproduction, tolerance);
    // A failed reproduction is never hidden by a later successful one.
    if (first.reproducibility.status !== 'reproduction-failed')
      first.reproducibility = {
        status: verdict ? 'reproduction-confirmed' : 'reproduction-failed',
        ...(verdict ? { basis: verdict } : {}),
        reproduction, attestedBy,
      };
  }

  const altered = graph.nodes
    .filter((n) => n.type === 'dataset' && ['missing', 'altered'].includes(own(n))).map((n) => n.id);
  const report = {
    schemaVersion: 1,
    kind: 'ufd.provenance-report',
    graphDigest: graph.digest,
    verified: verification !== undefined,
    models,
    facts: facts(graph, checks),
    artifacts: verification?.results ?? [],
    issues,
    rejectedAttestations: rejected,
    alteredDatasetImpact: altered.length ? datasetImpact(graph, altered) : null,
  };
  return { reportId: digest(report), ...report };
}

// The metrics are declared: their results file must be intact but is never parsed.
function withinTolerance(graph, own, original, reproduction, tolerance) {
  const metrics = Object.entries(tolerance ?? {});
  if (!metrics.length) return null;
  const results = (id) => graph.nodes.filter((n) => n.type === 'evaluation' && n.model === id &&
    own(n) === 'intact');
  const ok = results(original).some((a) => results(reproduction).some((b) =>
    a.protocol && canonical([a.protocol, a.dataset, a.splitId]) ===
      canonical([b.protocol, b.dataset, b.splitId]) &&
    metrics.every(([name, delta]) => Number.isFinite(a.metrics?.[name]) &&
      Number.isFinite(b.metrics?.[name]) && Number.isFinite(delta) && delta >= 0 &&
      Math.abs(a.metrics[name] - b.metrics[name]) <= delta)));
  return ok ? 'declared-metrics-within-tolerance' : null;
}

function facts(graph, checks) {
  const list = [];
  for (const node of graph.nodes) {
    const results = checks.get(node.id) ?? [];
    const add = (field, status) => list.push({ nodeId: node.id, field, status });
    for (const artifact of node.artifacts ?? []) {
      const intact = results.some((r) =>
        r.root === artifact.root && r.path === artifact.path && r.status === 'intact');
      add(`artifact:${artifact.root}/${artifact.path}`,
        intact ? 'verified' : artifact.sha256 ? 'declared' : 'unknown');
    }
    if (node.type === 'dataset')
      add('manifestSha256', !node.manifestSha256 ? 'unknown' : results.some((r) =>
        r.role === 'manifest' && r.status === 'intact' && r.sha256 === node.manifestSha256)
        ? 'verified' : 'declared');
    const fields = node.type === 'run' ? ['framework', 'hyperparameters', 'seeds', 'environment',
      'hardware', 'code', 'startedAt', 'finishedAt', 'status']
      : node.type === 'evaluation' ? ['protocol', 'metrics', 'conditions', 'limitations']
      : kindOf(node) === 'model' ? ['architecture', 'license', 'origin'] : ['version'];
    for (const field of fields) add(field, present(node[field]) ? 'declared' : 'unknown');
  }
  return list;
}
