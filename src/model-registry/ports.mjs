// Bridges to what UFD already has. Nothing here is a second implementation of it.
import { join } from 'node:path';
import { compare, digest, ensure, hex } from './core.mjs';
import { loadProvenance, verifyArtifacts } from '../provenance/index.mjs';
import { verifyEnvelope } from '../provenance/ledger.mjs';

const statuses = { intact: 'verified', altered: 'modified', missing: 'absent', unverifiable: 'unverified',
  refused: 'refused' };

/** Storage port over local directories, using the provenance integrity check (streams, never parses). */
export function localStorage(roots) {
  return {
    async inspect(revision) {
      const graph = { digest: revision.id, nodes: [{ id: revision.id,
        artifacts: revision.artifacts.map(({ root, path, sha256, size }) => ({ root, path, sha256, size })) }] };
      const { results } = await verifyArtifacts(graph, { roots });
      return results.map((r) => ({ root: r.root, path: r.path, ...(r.sha256 ? { sha256: r.sha256 } : {}),
        status: r.reason === 'unreadable' || r.reason === 'unknown-root' ? 'inaccessible' : statuses[r.status],
        ...(r.reason ? { reason: r.reason } : {}) }))
        .sort((a, b) => compare(a.root + '/' + a.path, b.root + '/' + b.path));
    },
  };
}

/** True if the graph leads from a node holding the child's files back to one holding the parent's. */
function descends(graph, weights, parentDigests) {
  const holds = (node, digests) => (node.artifacts ?? []).some((a) => digests.includes(a.sha256));
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const up = (n) => [...(n.parents ?? []), ...(n.producedBy ? [n.producedBy] : [])].map((id) => byId.get(id)).filter(Boolean);
  const pending = graph.nodes.filter((n) => holds(n, weights.map((a) => a.sha256))).flatMap(up);
  const seen = new Set();
  while (pending.length) {
    const node = pending.pop();
    if (seen.has(node)) continue;
    seen.add(node);
    if (holds(node, parentDigests)) return true;
    pending.push(...up(node));
  }
  return false;
}

/**
 * Provenance port over UFD-007 signed exports. `fetch(reference)` returns the export; the public key
 * is the one the host trusts, never the one carried by the export.
 */
export function ufdProvenance({ fetch, trustedPublicKey, ledger }) {
  return {
    async check(revision, { parents = [] } = {}) {
      const reference = revision.declared.provenanceRef;
      const signed = reference ? await fetch(reference) : null;
      if (!signed) return { status: 'absent' };
      const envelope = signed.manifest;
      if (!envelope || !verifyEnvelope(envelope, trustedPublicKey)) return { status: 'invalid-signature' };
      const { kind, anchor, value } = envelope.body;
      if (kind !== 'model-provenance') return { status: 'unverified' };
      let snapshot;
      try { snapshot = await ledger.snapshot({ full: true }); } catch { return { status: 'truncated-history' }; }
      if (snapshot.publicKey !== trustedPublicKey || snapshot.anchor.ledgerId !== anchor.ledgerId)
        return { status: 'unverified' };
      // The history the export was made from must still be a prefix of the present one.
      const entry = snapshot.entries[anchor.sequence - 1];
      if (anchor.sequence > snapshot.anchor.sequence || (anchor.sequence && digest(entry) !== anchor.hash))
        return { status: 'truncated-history' };
      const graph = loadProvenance(value.graph);
      const named = new Set(graph.nodes.flatMap((n) => (n.artifacts ?? []).map((a) => a.sha256)));
      const weights = revision.artifacts.filter((a) => ['weights', 'adapter'].includes(a.role));
      if (!weights.length || !weights.every((a) => hex(a.sha256) && named.has(a.sha256)))
        return { status: 'unverified' };
      return { status: 'verified', reference: digest(value.graph),
        verifiedParents: parents.filter((p) => descends(graph, weights, p.digests)).map((p) => p.revisionId) };
    },
  };
}

/**
 * Rights port. Data sources are decided by the UFD-006 engine. It refuses to decide about models
 * ("not-a-data-subject"), so the rights of the model itself come from `model`, which the host must
 * provide: without it the answer stays unknown.
 */
export function modelRights({ data, model }) {
  const dataUse = { train: 'train', redistribute: 'publish-model', commercial: 'commercial' };
  return {
    async decide({ revision, use }) {
      const own = model ? await model({ revision, use }) : { outcome: 'unknown' };
      if (own?.outcome !== 'allowed') return { outcome: own?.outcome ?? 'unknown', reference: own?.reference };
      const references = [own.reference ?? null];
      // A parent's permission is never inherited: the sources of this revision are asked again.
      for (const source of dataUse[use] ? revision.declared.dataSources ?? [] : []) {
        const decision = data ? await data({ source, use: dataUse[use] }) : { outcome: 'unknown' };
        if (decision?.outcome !== 'allowed') return { outcome: decision?.outcome ?? 'unknown' };
        references.push(decision.reference ?? `${source.id}:${dataUse[use]}`);
      }
      return { outcome: 'allowed', reference: digest(references) };
    },
  };
}

/** `decide` function of a UFD-006 engine, adapted to the `data` argument above. */
export const ufdDataRights = (engine, context = {}) => async ({ source, use }) => {
  const decision = engine().decide({ subjectId: source.id, use,
    context: { commercial: use === 'commercial', remote: false, ...context } });
  return { outcome: decision.outcome, reference: digest([decision.policy, source.id, use, decision.outcome]) };
};

/** Lets the host keep the registry's history head in the UFD-007 ledger, to detect truncation. */
export function ledgerAnchor(ledger) {
  return {
    async latest() {
      const { entries } = await ledger.snapshot({ full: false });
      return entries.findLast((e) => e.body.kind === 'model-registry')?.body.value.head ?? null;
    },
    async record(head) {
      if (head) await ledger.append('model-registry', { head });
    },
  };
}

/** Registration input for a finished run of the Training Manager. Nothing is guessed. */
export function fromTrainingRun(run, { modelId, version, root = 'training', provenanceRef }) {
  ensure(run.status === 'complete' && run.artifact, 'invalid-input', 'a completed run is required');
  const binding = run.provenance?.dataset;
  return {
    modelId, version,
    declared: {
      origin: { type: 'ufd-training', runId: run.id }, framework: run.engine, softwareVersion: String(run.engineVersion),
      ...(run.artifact.name === undefined || run.artifact.name === 'model.json' ? { format: 'ufd-json' } : {}),
      training: { config: run.config, datasetVersion: run.datasetVersion },
      dataSources: [{ id: `ufd-split:${run.splitId}`, version: run.datasetVersion,
        ...(binding ? { digest: binding.sha256 } : {}) }],
      ...(provenanceRef ? { provenanceRef } : {}),
    },
    artifacts: [{ role: run.base ? 'adapter' : 'weights', root,
      path: `${run.id}/${run.artifact.name ?? 'model.json'}`, sha256: run.artifact.sha256,
      ...(run.artifact.bytes === undefined ? {} : { size: run.artifact.bytes }) }],
  };
}

/** Adds to a training-run registration where it came from in a UFD-011 campaign. */
export function fromCampaign(input, status, experimentId) {
  const experiment = status.experiments.find((x) => x.id === experimentId);
  ensure(experiment?.state === 'completed', 'invalid-input', 'a completed experiment is required');
  ensure(input.artifacts.some((a) => a.sha256 === experiment.artifactSha256), 'invalid-input',
    'the artifact is not the one of this experiment');
  return { ...input, declared: { ...input.declared,
    origin: { type: 'campaign', campaignId: status.id, experimentId, runId: experiment.runId } } };
}

/** Policy criteria from the acceptance bounds of a UFD-010 manifest: all mandatory. */
export function criteriaFromManifest(manifest) {
  return (manifest.acceptance ?? []).map(({ metric, min, max }) => ({ metric, mandatory: true,
    ...(manifest.metrics.find((m) => m.id === metric)?.unit
      ? { unit: manifest.metrics.find((m) => m.id === metric).unit } : {}),
    ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) }));
}

/** Capacity limits of a channel from a UFD-009 inventory. An unknown figure sets no limit of zero. */
export function constraintsFromInventory(inventory) {
  const ram = inventory.memory?.totalBytes?.value;
  const vram = (inventory.accelerators ?? []).map((a) => a.totalBytes?.value).filter(Number.isFinite);
  return { ...(Number.isFinite(ram) ? { maxRamBytes: ram } : {}),
    // One device at a time: memories are not added.
    ...(vram.length ? { maxVramBytes: Math.max(...vram) } : {}) };
}
