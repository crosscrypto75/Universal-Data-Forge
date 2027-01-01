// The host policy is the floor. A request can only add requirements, lower limits and ask for less.
import { isAbsolute } from 'node:path';
import { digest, ensure, only, positive, token } from './core.mjs';

/** `process-tree-kill` ends the processes inside the boundary; `process-containment`: none can be started outside it. */
export const CAPABILITIES = Object.freeze(['process-containment', 'process-tree-kill', 'wall-time', 'env-allowlist', 'process-count',
  'memory-limit', 'cpu-rate', 'cpu-time', 'temp-quota', 'filesystem-read', 'filesystem-write', 'network-deny',
  'device-deny', 'gpu-grant', 'output-file-quota']);
/** A limit is only as good as the capability that applies it. */
export const LIMITS = Object.freeze({ memoryBytes: 'memory-limit', cpuPercent: 'cpu-rate', processes: 'process-count',
  wallMs: 'wall-time', cpuSeconds: 'cpu-time', tempBytes: 'temp-quota', outputBytes: null });
export const SECURE_REQUIREMENTS = Object.freeze(['process-containment', 'process-tree-kill', 'wall-time', 'env-allowlist', 'process-count',
  'memory-limit', 'filesystem-read', 'filesystem-write', 'network-deny']);
/** What an untrusted model in a format not declared safe always needs. A host may add, never remove. */
const UNTRUSTED = ['process-containment', 'process-tree-kill', 'filesystem-read', 'filesystem-write', 'network-deny',
  'memory-limit'];
/** Formats whose loading can run code: they can never be declared safe. */
const UNSAFE_FORMATS = ['pickle', 'pt', 'pth', 'joblib', 'bin', 'ckpt', 'h5', 'keras'];

const strings = (list, where) => {
  ensure(Array.isArray(list) && list.every((v) => typeof v === 'string' && v && !v.includes('\0')), 'invalid-input', where);
  return [...list];
};
const roots = (list, where) => {
  const out = strings(list, where);
  ensure(out.every((p) => isAbsolute(p)), 'invalid-input', `${where} must be absolute`);
  return out;
};
const capabilities = (list, where) => {
  const out = strings(list, where);
  for (const name of out) ensure(CAPABILITIES.includes(name), 'invalid-input', `${where}: unknown capability ${name}`);
  return out;
};
const limits = (input, where) => {
  only(input, Object.keys(LIMITS), where);
  for (const [key, value] of Object.entries(input)) positive(value, `${where}.${key}`);
  return { ...input };
};

export function checkPolicy(input) {
  only(input, ['version', 'require', 'limits', 'envAllow', 'readRoots', 'writeRoots', 'network', 'engines', 'models',
    'maxRecords', 'maxModelBytes', 'acceptSimulated', 'requireReservation'], 'policy');
  const models = only(input.models ?? {}, ['requireBinding', 'trusted', 'untrustedRequires'], 'models');
  ensure(['deny', 'allow'].includes(input.network ?? 'deny'), 'invalid-input', 'network');
  ensure(Array.isArray(input.engines) && input.engines.length, 'invalid-input', 'engines');
  const engines = input.engines.map((e) => {
    only(e, ['id', 'version', 'command', 'readRoots', 'env', 'dataFormats'], 'engine');
    // Deny by default. The host states, for this engine only, which formats it parses as data whatever the bytes.
    const dataFormats = strings(e.dataFormats ?? [], 'engine.dataFormats').map((f) => f.toLowerCase());
    ensure(dataFormats.every((f) => !UNSAFE_FORMATS.includes(f)), 'invalid-input', 'this format can carry code');
    ensure(Object.entries(e.env ?? {}).every(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) &&
      typeof v === 'string' && !/[\0\r\n]/.test(v)), 'invalid-input', 'engine.env');
    const command = strings(e.command, 'engine.command');
    ensure(command.length, 'invalid-input', 'engine.command');
    return { id: token(e.id, 'engine.id'), version: token(e.version, 'engine.version'), command,
      readRoots: strings(e.readRoots ?? [], 'engine.readRoots'), env: { ...(e.env ?? {}) }, dataFormats };
  });
  const require = capabilities(input.require ?? SECURE_REQUIREMENTS, 'require');
  if ((input.network ?? 'deny') === 'allow') ensure(!require.includes('network-deny'), 'invalid-input',
    'network cannot be allowed and required denied');
  return Object.freeze({
    version: token(input.version, 'version'),
    require,
    limits: { wallMs: 60_000, outputBytes: 1_048_576, ...limits(input.limits ?? {}, 'limits') },
    envAllow: strings(input.envAllow ?? [], 'envAllow'),
    readRoots: roots(input.readRoots ?? [], 'readRoots'),
    writeRoots: roots(input.writeRoots ?? [], 'writeRoots'),
    network: input.network ?? 'deny',
    engines,
    models: {
      requireBinding: models.requireBinding !== false,
      trusted: strings(models.trusted ?? [], 'models.trusted'),
      untrustedRequires: [...new Set([...UNTRUSTED,
        ...capabilities(models.untrustedRequires ?? [], 'untrustedRequires')])],
    },
    maxRecords: positive(input.maxRecords ?? 256, 'maxRecords'),
    maxModelBytes: positive(input.maxModelBytes ?? 512 * 1024 * 1024, 'maxModelBytes'),
    acceptSimulated: input.acceptSimulated === true,
    requireReservation: input.requireReservation !== false,
  });
}

export const modelReference = (model) => {
  const files = [...(model.files ?? [])].map((f) => `${f.name}=${f.sha256}`).sort();
  return `model:${model.id}@${model.revision}:${digest(files).slice(0, 32)}`;
};
export const trustKey = (model) => modelReference(model);

export function checkRequest(input) {
  only(input, ['owner', 'key', 'engine', 'architecture', 'model', 'inputs', 'read', 'write', 'env', 'limits',
    'require', 'reservation'], 'request');
  token(input.owner, 'owner');
  token(input.key, 'key');
  const pair = (v, fields, where) => {
    only(v, fields, where);
    for (const f of fields) token(v[f], `${where}.${f}`);
    return { ...v };
  };
  const file = (f, where, needsDigest) => {
    only(f, ['name', 'path', 'sha256'], where);
    ensure(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(f.name), 'invalid-input', `${where}.name`);
    if (needsDigest || f.sha256 !== undefined) ensure(/^[0-9a-f]{64}$/.test(f.sha256), 'invalid-input', `${where}.sha256`);
    ensure(typeof f.path === 'string' && isAbsolute(f.path), 'invalid-input', `${where}.path`);
    return { ...f };
  };
  let model;
  if (input.model !== undefined) {
    const m = only(input.model, ['id', 'revision', 'format', 'files'], 'model');
    ensure(Array.isArray(m.files) && m.files.length && m.files.length <= 64, 'invalid-input', 'model.files');
    model = { id: token(m.id, 'model.id'), revision: token(m.revision, 'model.revision'),
      format: token(m.format, 'model.format'), files: m.files.map((f) => file(f, 'model.files', true)) };
  }
  const inputs = (input.inputs ?? []).map((f) => file(f, 'inputs', false));
  for (const list of [inputs, model?.files ?? []])
    ensure(new Set(list.map((f) => f.name.toLowerCase())).size === list.length, 'invalid-input', 'duplicate file name');
  let reservation;
  if (input.reservation !== undefined) {
    const r = only(input.reservation, ['id', 'owner', 'fence'], 'reservation');
    ensure(Number.isSafeInteger(r.fence) && r.fence >= 0, 'invalid-input', 'reservation.fence');
    reservation = { id: token(r.id, 'reservation.id'), owner: token(r.owner, 'reservation.owner'), fence: r.fence };
  }
  const env = only(input.env ?? {}, Object.keys(input.env ?? {}), 'env');
  ensure(Object.entries(env).every(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) && typeof v === 'string' &&
    v.length <= 4096 && !/[\0\r\n]/.test(v)), 'invalid-input', 'env');
  return JSON.parse(JSON.stringify({ owner: input.owner, key: input.key,
    engine: pair(input.engine, ['id', 'version'], 'engine'),
    architecture: pair(input.architecture, ['id', 'revision'], 'architecture'),
    model, inputs, read: roots(input.read ?? [], 'read'), write: roots(input.write ?? [], 'write'), env,
    limits: limits(input.limits ?? {}, 'limits'), require: capabilities(input.require ?? [], 'require'), reservation }));
}

/**
 * What will really be asked of the adapter. `grant` is what UFD-014 reserved: limits never exceed it.
 * Everything the host states is a requirement: nothing it asks for is dropped in silence.
 * `later` names limits a reservation will supply at start. Throws when something mandatory is not available.
 */
export function effective(policy, request, capability, { grant, devices = [], hostCpus, later = [] }) {
  const engine = policy.engines.find((e) => e.id === request.engine.id && e.version === request.engine.version);
  ensure(engine, 'engine-not-allowed');
  const wanted = { ...policy.limits };
  for (const [key, value] of Object.entries(request.limits)) wanted[key] = Math.min(value, wanted[key] ?? value);
  const required = new Set([...policy.require, ...request.require]);
  if (request.model && !policy.models.trusted.includes(trustKey(request.model)) &&
      !engine.dataFormats.includes(request.model.format.toLowerCase()))
    for (const name of policy.models.untrustedRequires) required.add(name);
  if (devices.length) required.add('gpu-grant');
  // With a shared network, services of the host stay reachable and could start processes outside.
  if (required.has('process-containment')) required.add('network-deny');
  if (required.has('process-count')) wanted.processes ??= 16;
  if (grant) {
    const cap = (key, value) => { wanted[key] = Math.min(value, wanted[key] ?? value); };
    if (required.has('memory-limit')) ensure(grant.ram > 0, 'reservation-mismatch', 'no memory was reserved');
    if (grant.ram > 0) cap('memoryBytes', grant.ram);
    if (grant.temp > 0 && capability['temp-quota']?.status === 'verified') cap('tempBytes', grant.temp);
    if (grant.cpu > 0 && capability['cpu-rate']?.status === 'verified')
      cap('cpuPercent', Math.max(1, Math.min(100, Math.floor(grant.cpu / (hostCpus * 10)))));
  }
  // A limit, from the host or the request, is a requirement, not a wish.
  for (const key of Object.keys(wanted)) if (LIMITS[key]) required.add(LIMITS[key]);
  if (policy.network === 'deny') required.add('network-deny');
  // A required limit without a value would apply nothing.
  for (const [key, name] of Object.entries(LIMITS))
    ensure(!name || !required.has(name) || wanted[key] > 0 || later.includes(key), 'limit-missing', key);

  const usable = (name) => {
    const status = capability[name]?.status;
    return status === 'verified' || (policy.acceptSimulated && status === 'simulated');
  };
  const missing = [...required].filter((name) => !usable(name));
  ensure(!missing.length, 'capability-unavailable', missing.sort().join(', '));
  for (const name of Object.keys(request.env))
    ensure(policy.envAllow.includes(name), 'env-not-allowed', name);
  return { engine, required: [...required].sort(), limits: wanted,
    network: required.has('network-deny') ? 'deny' : 'allow', env: { ...engine.env, ...request.env } };
}
