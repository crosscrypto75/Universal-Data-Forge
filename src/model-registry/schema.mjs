// What a revision may declare. Absent stays absent; an unknown field is an error.
import { clean, compare, ensure, hex, safePath, token, words } from './core.mjs';

export const ORIGINS = Object.freeze(['ufd-training', 'campaign', 'local-import', 'external-provider',
  'pretrained', 'transformation', 'quantization', 'fine-tuning', 'distillation', 'adapter']);
export const RELATIONS = Object.freeze(['trained-from', 'fine-tuned-from', 'quantized-from',
  'distilled-from', 'merged-from', 'adapter-of', 'derived-from']);
export const ROLES = Object.freeze(['weights', 'config', 'tokenizer', 'preprocessor', 'adapter', 'checkpoint',
  'manifest', 'documentation', 'benchmark-report', 'other']);
// Listing a format says nothing about being able to run it.
export const FORMATS = Object.freeze(['safetensors', 'onnx', 'gguf', 'pytorch', 'tensorflow', 'ufd-json', 'custom']);
export const TASKS = Object.freeze(['classification', 'object-detection', 'segmentation', 'image-recognition',
  'text-generation', 'image-generation', 'audio', 'video', 'embedding', 'time-series', 'multimodal',
  'statistical', 'other']);

const only = (value, allowed, where) => {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'invalid-input', where);
  for (const key of Object.keys(value)) ensure(allowed.includes(key), 'unknown-field', `${where}.${key}`);
  return value;
};
const oneOf = (list, v, where) => {
  ensure(list.includes(v), 'invalid-input', where);
  return v;
};
const tokens = (v, where, list) => {
  ensure(Array.isArray(v) && v.length <= 64, 'invalid-input', where);
  return [...new Set(v.map((x) => (list ? oneOf(list, x, where) : token(x, where))))].sort(compare);
};

const DECLARED = ['origin', 'architecture', 'framework', 'format', 'modalities', 'tasks', 'capabilities',
  'limitations', 'hardware', 'training', 'license', 'provenanceRef', 'benchmarkRefs', 'dataSources',
  'description', 'softwareVersion'];

function declaredOf(input) {
  only(input, DECLARED, 'declared');
  const d = clean(input, 'declared');
  only(d.origin, ['type', 'reference', 'campaignId', 'experimentId', 'runId'], 'origin');
  oneOf(ORIGINS, d.origin.type, 'origin.type');
  if (d.format !== undefined) oneOf(FORMATS, d.format, 'format');
  if (d.tasks !== undefined) d.tasks = tokens(d.tasks, 'tasks', TASKS);
  if (d.modalities !== undefined) {
    only(d.modalities, ['input', 'output'], 'modalities');
    for (const side of Object.keys(d.modalities)) d.modalities[side] = tokens(d.modalities[side], `modalities.${side}`);
  }
  if (d.hardware !== undefined) {
    only(d.hardware, ['minRamBytes', 'minVramBytes', 'devices'], 'hardware');
    for (const key of ['minRamBytes', 'minVramBytes'])
      if (d.hardware[key] !== undefined)
        ensure(Number.isSafeInteger(d.hardware[key]) && d.hardware[key] >= 0, 'invalid-input', `hardware.${key}`);
  }
  if (d.dataSources !== undefined) {
    ensure(Array.isArray(d.dataSources), 'invalid-input', 'dataSources');
    for (const s of d.dataSources) {
      only(s, ['id', 'version', 'digest'], 'dataSources');
      token(s.id.replaceAll(':', '-'), 'dataSources.id');
    }
  }
  return d;
}

function artifactOf(input) {
  only(input, ['role', 'root', 'path', 'sha256', 'size', 'format'], 'artifact');
  oneOf(ROLES, input.role, 'artifact.role');
  token(input.root, 'artifact.root');
  try { safePath(input.path); } catch { ensure(false, 'unsafe-path', 'artifact.path'); }
  ensure(input.sha256 === undefined || hex(input.sha256), 'invalid-input', 'artifact.sha256');
  ensure(input.size === undefined || (Number.isSafeInteger(input.size) && input.size >= 0), 'invalid-input',
    'artifact.size');
  if (input.format !== undefined) oneOf(FORMATS, input.format, 'artifact.format');
  return structuredClone(input);
}

export function revisionContent(input) {
  only(input, ['modelId', 'version', 'declared', 'artifacts', 'parents'], 'revision');
  token(input.modelId, 'modelId');
  token(input.version, 'version');
  ensure(Array.isArray(input.artifacts) && input.artifacts.length >= 1 && input.artifacts.length <= 1000,
    'invalid-input', 'artifacts');
  const artifacts = input.artifacts.map(artifactOf)
    .sort((a, b) => compare(a.root, b.root) || compare(a.path, b.path));
  ensure(new Set(artifacts.map((a) => `${a.root}/${a.path.toLowerCase()}`)).size === artifacts.length,
    'invalid-input', 'one entry per file');
  const parents = (input.parents ?? []).map((p) => {
    only(p, ['revisionId', 'relation'], 'parent');
    return { revisionId: words(p.revisionId, 'parent.revisionId', 100), relation: oneOf(RELATIONS, p.relation, 'parent.relation') };
  }).sort((a, b) => compare(a.revisionId, b.revisionId));
  ensure(new Set(parents.map((p) => p.revisionId)).size === parents.length, 'invalid-input', 'repeated parent');
  return { modelId: input.modelId, version: input.version, declared: declaredOf(input.declared), artifacts, parents };
}

/** The files that make a model what it is. */
export const weightDigests = (content) => content.artifacts
  .filter((a) => ['weights', 'adapter'].includes(a.role) && a.sha256).map((a) => a.sha256).sort();
