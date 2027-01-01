// Small synthetic files on disk; SIMULATED authority, benchmarks, provenance and rights.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModelRegistry, localStorage, memoryStore } from '../src/model-registry/index.mjs';

export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const alice = { actor: 'alice' };
export const EVAL = sha('validation set');
export const PROTOCOL = { id: 'accuracy', version: '1', dataset: { id: 'plants', version: 'v1' }, evaluationSha256: EVAL };
export const policy = (extra = {}) => ({ id: 'release', version: '1', protocol: PROTOCOL,
  criteria: [{ metric: 'accuracy', unit: 'ratio', min: 0.8 }], requiredUses: ['inference'], ...extra });

export async function setup(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ufd-registry-'));
  const results = new Map();
  const world = { provenance: {}, rights: {}, sealed: new Set(), results };
  const authority = {
    authorize: async (_action, actor) => ['alice', 'bot'].includes(actor),
    isPerson: async (actor) => actor === 'alice',
  };
  const deps = {
    store: memoryStore(), authority, storage: localStorage({ models: root }),
    provenance: { check: async (revision) => ({ status: world.provenance[revision.id] ?? 'verified', reference: 'p' }) },
    rights: { decide: async ({ revision, use }) => ({ outcome: world.rights[`${revision.id}:${use}`] ??
      world.rights[use] ?? 'allowed', reference: 'r' }) },
    benchmarks: { fetch: async (reference) => results.get(reference) ?? null,
      isSealed: async (digest) => world.sealed.has(digest) },
    ...options,
  };
  const registry = createModelRegistry(deps);

  async function file(path, content) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
    return { root: 'models', path, sha256: sha(content), size: Buffer.byteLength(content) };
  }
  async function model(id = 'plants', name = 'Plant classifier') {
    await registry.addModel({ id, name }, alice);
    return id;
  }
  /** Registers a revision with its own weights and configuration. */
  async function revision(modelId, version, { declared = {}, parents = [], content = `${modelId} ${version}` } = {}) {
    const artifacts = [
      { role: 'weights', ...await file(`${modelId}/${version}/weights.bin`, `weights ${content}`) },
      { role: 'config', ...await file(`${modelId}/${version}/config.json`, `{"version":"${version}"}`) },
    ];
    const { id } = await registry.register({ modelId, version, artifacts, parents,
      declared: { origin: { type: 'local-import' }, tasks: ['classification'], ...declared } }, alice);
    return { id, weights: artifacts[0].sha256, path: artifacts[0].path, artifacts };
  }
  function benchmark(rev, accuracy, extra = {}) {
    const reference = `result-${results.size + 1}`;
    results.set(reference, { id: reference, artifactSha256: rev.weights, stage: 'validation',
      protocol: { id: PROTOCOL.id, version: PROTOCOL.version }, dataset: PROTOCOL.dataset, evaluationSha256: EVAL,
      metrics: { accuracy: { value: accuracy, unit: 'ratio' } }, ...extra });
    return reference;
  }
  /** Registers, verifies, attaches a result and qualifies. */
  async function qualified(modelId, version, accuracy = 0.9, options = {}) {
    const rev = await revision(modelId, version, options);
    await registry.verify(rev.id, alice);
    await registry.addEvidence(rev.id, benchmark(rev, accuracy), alice);
    rev.assessment = await registry.qualify(rev.id, { policy: 'release@1', ...alice });
    return rev;
  }
  async function approved(modelId, version, accuracy, options) {
    const rev = await qualified(modelId, version, accuracy, options);
    await registry.approve(rev.id, { policy: 'release@1', digest: rev.assessment.digest, ...alice });
    return rev;
  }
  async function prepared(channelOptions = {}) {
    const id = await model();
    await registry.definePolicy(policy(), alice);
    await registry.defineChannel({ modelId: id, name: 'production', policy: 'release@1', ...channelOptions }, alice);
    return id;
  }
  return { root, world, deps, registry, file, model, revision, benchmark, qualified, approved, prepared };
}
