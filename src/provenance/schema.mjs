// Strict loading of a provenance manifest. Absent information stays absent: nothing is filled in.
import { createHash } from 'node:crypto';

export const MODEL_TYPES = Object.freeze([
  'pretrained', 'model', 'adapter', 'quantized', 'checkpoint', 'export',
]);
export const NODE_TYPES = Object.freeze([...MODEL_TYPES, 'dataset', 'run', 'evaluation']);
export const LIMITS = Object.freeze({
  manifestBytes: 5 * 1024 ** 2, nodes: 10_000, edges: 50_000, artifacts: 10_000, list: 1000, text: 4000, depth: 6,
});

export class ProvenanceError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ProvenanceError';
    this.code = code;
  }
}
export function ensure(condition, code, detail) {
  if (!condition) throw new ProvenanceError(code, detail);
}
export const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort(compare)
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const digest = (value) => createHash('sha256').update(canonical(value)).digest('hex');

const device = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
export function safePath(path, where = 'path') {
  ensure(typeof path === 'string' && path && path.length <= 1024, 'unsafe-path', where);
  ensure(!/[\\:*?"<>|\x00-\x1f]/.test(path), 'unsafe-path', where);
  for (const part of path.split('/'))
    ensure(part && part !== '.' && part !== '..' && !/[. ]$/.test(part) && !device.test(part),
      'unsafe-path', where);
  return path;
}

const secretValue = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(hf_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/,
  /\bbearer\s+[A-Za-z0-9._~+/-]{16,}/i,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/i,
  /[?&](access_token|token|api_key|key|sig|signature)=[^&\s]{8,}/i,
];
const secretWords = ['password', 'passwd', 'passphrase', 'secret', 'token', 'credential',
  'credentials', 'authorization', 'cookie', 'apikey'];

// Tokenizer settings such as eos_token are not secrets.
function secretKey(key) {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
  return words.some((word, i) =>
    (secretWords.includes(word) &&
      !(word === 'token' && ['bos', 'eos', 'pad', 'unk', 'sep', 'cls', 'mask'].includes(words[i - 1]))) ||
    (word === 'key' && ['api', 'private', 'access', 'secret'].includes(words[i - 1])));
}

// Errors name the field only: they must never repeat the value.
function text(value, where) {
  ensure(typeof value === 'string' && value.trim() && value.length <= LIMITS.text,
    'invalid-manifest', where);
  ensure(!secretValue.some((pattern) => pattern.test(value)), 'secret-in-metadata', where);
  return value;
}

/** Free-form metadata: bounded, JSON only, no secrets. */
function free(value, where, depth = 0) {
  ensure(depth <= LIMITS.depth, 'invalid-manifest', where);
  if (typeof value === 'string') return value === '' ? value : text(value, where);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    ensure(Number.isFinite(value), 'invalid-manifest', where);
    return value;
  }
  ensure(value && typeof value === 'object', 'invalid-manifest', where);
  const entries = Object.entries(value);
  ensure(entries.length <= LIMITS.list, 'invalid-manifest', where);
  if (Array.isArray(value)) return value.map((v) => free(v, where, depth + 1));
  return Object.fromEntries(entries.map(([key, v]) => {
    ensure(!secretKey(key), 'secret-in-metadata', where);
    text(key, where);
    return [key, free(v, `${where}.${key}`, depth + 1)];
  }));
}
const freeObject = (value, where) => {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'invalid-manifest', where);
  return free(value, where);
};

function shape(value, fields, where) {
  ensure(value && typeof value === 'object' && !Array.isArray(value), 'invalid-manifest', where);
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    ensure(Object.hasOwn(fields, key), 'unknown-field', `${where}.${key}`);
    // null and absent both mean unknown.
    if (item !== undefined && item !== null) result[key] = fields[key](item, `${where}.${key}`);
  }
  return result;
}
const object = (fields, required = []) => (value, where) => {
  const result = shape(value, fields, where);
  for (const key of required) ensure(key in result, 'invalid-manifest', `${where}.${key}`);
  return result;
};
const listOf = (each) => (value, where) => {
  ensure(Array.isArray(value) && value.length <= LIMITS.list, 'invalid-manifest', where);
  return value.map((item) => each(item, where));
};
const ids = (value, where) => [...new Set(listOf(text)(value, where))].sort(compare);
const oneOf = (values) => (value, where) => {
  ensure(values.includes(value), 'invalid-manifest', where);
  return value;
};
const hex = (length) => (value, where) => {
  ensure(typeof value === 'string' && new RegExp(`^[a-f0-9]{${length}}$`).test(value),
    'invalid-digest', where);
  return value;
};
const sha256 = hex(64);
const commit = (value, where) => {
  ensure(typeof value === 'string' && /^([a-f0-9]{40}|[a-f0-9]{64})$/.test(value),
    'invalid-manifest', where);
  return value;
};
const size = (value, where) => {
  ensure(Number.isSafeInteger(value) && value >= 0, 'invalid-manifest', where);
  return value;
};
const time = (value, where) => {
  ensure(typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(value) &&
    !Number.isNaN(Date.parse(value)), 'invalid-manifest', where);
  return new Date(value).toISOString();
};
const flag = (value, where) => {
  ensure(typeof value === 'boolean', 'invalid-manifest', where);
  return value;
};
const seed = (value, where) => {
  ensure(Number.isSafeInteger(value), 'invalid-manifest', where);
  return value;
};

const artifact = (value, where) => ({
  root: 'default',
  ...object({
    root: text, path: safePath, sha256, size, role: text,
  }, ['path'])(value, where),
});

const common = {
  id: text, type: oneOf(NODE_TYPES), name: text, version: text, parents: ids,
  artifacts: listOf(artifact),
};
const model = object({
  ...common, architecture: text, license: text, origin: text, producedBy: text,
  authorizationRefs: ids,
}, ['id', 'type']);
const schemas = {
  ...Object.fromEntries(MODEL_TYPES.map((type) => [type, model])),
  dataset: object({
    ...common, manifestSha256: sha256, authorizationRefs: ids,
    splits: listOf(object({ id: text, sha256 }, ['id'])),
    transformations: listOf((v, w) => freeObject(v, w)),
  }, ['id', 'type']),
  run: object({
    ...common,
    framework: object({ name: text, version: text }),
    hyperparameters: freeObject, seeds: listOf(seed),
    environment: freeObject, hardware: freeObject,
    code: object({ commit, dirty: flag, sourceSha256: sha256 }),
    startedAt: time, finishedAt: time,
    status: oneOf(['completed', 'failed', 'cancelled', 'interrupted', 'running']),
    executor: text,
    datasets: listOf(object(
      { id: text, splitId: text, partition: oneOf(['train', 'validation']) }, ['id', 'partition'])),
  }, ['id', 'type']),
  evaluation: object({
    ...common, model: text, modelSha256: sha256, dataset: text, splitId: text,
    partition: oneOf(['train', 'validation', 'test', 'external']),
    protocol: object({ id: text, version: text }, ['id']),
    metrics: freeObject, conditions: freeObject, limitations: listOf(text),
  }, ['id', 'type', 'model']),
};

/** Every reference of a node, with what kind of node it must point to. */
export function references(node) {
  const refs = [];
  const parentKind = node.type === 'dataset' ? 'dataset' : 'model';
  for (const id of node.parents ?? []) refs.push({ id, kind: parentKind, via: 'parents' });
  if (node.producedBy) refs.push({ id: node.producedBy, kind: 'run', via: 'producedBy' });
  for (const item of node.datasets ?? []) refs.push({ id: item.id, kind: 'dataset', via: 'datasets', partition: item.partition });
  if (node.type === 'evaluation') {
    refs.push({ id: node.model, kind: 'model', via: 'model' });
    if (node.dataset) refs.push({ id: node.dataset, kind: 'dataset', via: 'dataset' });
  }
  return refs;
}
export const kindOf = (node) => (MODEL_TYPES.includes(node.type) ? 'model' : node.type);

/** Accepts an object, a JSON string or bytes. Cycles and malformed content are refused. */
export function loadProvenance(input) {
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    ensure(Buffer.byteLength(input) <= LIMITS.manifestBytes, 'manifest-too-large');
    try {
      input = JSON.parse(input.toString());
    } catch {
      throw new ProvenanceError('invalid-manifest', 'not JSON');
    }
  }
  ensure(input && typeof input === 'object' && input.schemaVersion === 1 &&
    Array.isArray(input.nodes) && Object.keys(input).length === 2, 'invalid-manifest', 'root');
  ensure(input.nodes.length <= LIMITS.nodes, 'graph-too-large');
  let edges = 0;
  let artifacts = 0;
  const nodes = input.nodes.map((raw, index) => {
    ensure(raw && NODE_TYPES.includes(raw.type), 'invalid-manifest', `nodes[${index}].type`);
    const node = schemas[raw.type](raw, `nodes[${index}]`);
    edges += references(node).length;
    artifacts += node.artifacts?.length ?? 0;
    ensure(edges <= LIMITS.edges && artifacts <= LIMITS.artifacts, 'graph-too-large');
    return node;
  }).sort((a, b) => compare(a.id, b.id));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  ensure(byId.size === nodes.length, 'duplicate-id');

  // Iterative topological sort: a long chain must not overflow the stack.
  const children = new Map(nodes.map((n) => [n.id, []]));
  const pending = new Map(nodes.map((n) => [n.id, 0]));
  for (const node of nodes)
    for (const { id } of references(node))
      if (byId.has(id)) {
        children.get(id).push(node.id);
        pending.set(node.id, pending.get(node.id) + 1);
      }
  const order = nodes.filter((n) => !pending.get(n.id)).map((n) => n.id);
  for (let i = 0; i < order.length; i++)
    for (const child of children.get(order[i])) {
      pending.set(child, pending.get(child) - 1);
      if (!pending.get(child)) order.push(child);
    }
  ensure(order.length === nodes.length, 'cycle');
  return Object.freeze({ nodes, byId, children, order, digest: digest(nodes) });
}
