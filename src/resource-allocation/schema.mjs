// Resource names: `cpu` (millicores), `ram`, `storage`, `temp` (bytes), `bandwidth` (bytes/s),
// `gpu:<device>` (sharing slots), `vram:<device>` (bytes), `slots:<name>` (logical, operator declared).
import { amount, compare, ensure, only, token } from './core.mjs';

const NAME = /^(cpu|ram|storage|temp|bandwidth|(gpu|vram|slots):[A-Za-z0-9._-]{1,64})$/;
/** Resources whose free amount has to be measured, not only counted. */
export const measured = (name) => name === 'ram' || name === 'storage' || name === 'temp' || name.startsWith('vram:');
export const logical = (name) => name.startsWith('slots:');
export const STRATEGIES = Object.freeze(['independent', 'data-parallel', 'model-parallel', 'tensor-parallel',
  'pipeline-parallel', 'sharding']);

const resourceName = (name) => {
  ensure(NAME.test(name), 'invalid-input', `resource ${name}`);
  return name;
};
const positive = (v, where) => {
  ensure(amount(v) && v > 0, 'invalid-input', where);
  return v;
};

export function checkPolicy(input) {
  only(input, ['version', 'envelope', 'margins', 'maxInventoryAgeMs', 'leaseMs', 'maxLeaseMs', 'queue', 'priority',
    'reserved', 'strategies', 'retention'], 'policy');
  token(input.version, 'policy.version');
  for (const [name, value] of Object.entries(input.envelope ?? {}))
    ensure(amount(value) && resourceName(name), 'invalid-input', `envelope.${name}`);
  ensure(input.envelope, 'invalid-input', 'envelope');
  for (const [name, value] of Object.entries(input.margins ?? {}))
    ensure(resourceName(name) && value >= 0 && value < 1, 'invalid-input', `margins.${name}`);
  const queue = { max: 32, perOwner: 8, agingMs: 60_000, starveMs: 60_000, timeoutMs: 600_000,
    ...only(input.queue ?? {}, ['max', 'perOwner', 'agingMs', 'starveMs', 'timeoutMs'], 'queue') };
  const priority = { max: 10, perOwner: {}, ...only(input.priority ?? {}, ['max', 'perOwner'], 'priority') };
  const retention = { events: 5000, terminal: 1000,
    ...only(input.retention ?? {}, ['events', 'terminal'], 'retention') };
  Object.values(retention).forEach((v) => positive(v, 'retention'));
  const reserved = (input.reserved ?? []).map((r) => {
    only(r, ['resource', 'amount', 'minPriority'], 'reserved');
    return { resource: resourceName(r.resource), amount: positive(r.amount, 'reserved.amount'),
      minPriority: positive(r.minPriority, 'reserved.minPriority') };
  });
  const strategies = input.strategies ?? ['independent'];
  ensure(strategies.every((s) => STRATEGIES.includes(s)), 'invalid-input', 'strategies');
  const policy = { version: input.version, envelope: input.envelope, margins: { ram: 0.1, ...input.margins },
    maxInventoryAgeMs: positive(input.maxInventoryAgeMs ?? 30_000, 'maxInventoryAgeMs'),
    leaseMs: positive(input.leaseMs ?? 60_000, 'leaseMs'),
    maxLeaseMs: positive(input.maxLeaseMs ?? 3_600_000, 'maxLeaseMs'), queue, priority, reserved, strategies,
    retention };
  return JSON.parse(JSON.stringify(policy));
}

/** What is absent stays unknown; what contradicts itself is marked, never repaired. */
export function checkInventory(input) {
  only(input, ['observedAt', 'source', 'resources', 'devices'], 'inventory');
  ensure(Number.isSafeInteger(input.observedAt) && input.observedAt >= 0, 'invalid-inventory', 'observedAt');
  const resources = {};
  for (const name of Object.keys(input.resources ?? {}).sort(compare)) {
    const r = only(input.resources[name], ['total', 'available', 'unavailable', 'contradictory'], name);
    resourceName(name);
    for (const key of ['total', 'available']) ensure(r[key] === undefined || amount(r[key]), 'invalid-inventory', name);
    resources[name] = { ...r, ...(r.total !== undefined && r.available > r.total ? { contradictory: true } : {}) };
  }
  const devices = {};
  for (const id of Object.keys(input.devices ?? {}).sort(compare)) {
    const d = only(input.devices[id], ['memoryType', 'runtimes'], id);
    devices[token(id, 'device')] = { ...(d.memoryType ? { memoryType: d.memoryType } : {}),
      runtimes: [...(d.runtimes ?? [])] };
  }
  return JSON.parse(JSON.stringify({ observedAt: input.observedAt, source: token(input.source ?? 'host', 'source'),
    resources, devices }));
}

export function checkRequest(input, maxBytes) {
  only(input, ['owner', 'key', 'consumer', 'task', 'workload', 'engine', 'architecture', 'reference', 'priority',
    'demands', 'gpus', 'leaseMs', 'queueTimeoutMs', 'ifUnavailable', 'estimatedSeconds', 'metadata'], 'request');
  for (const key of ['owner', 'key', 'consumer', 'task', 'workload']) token(input[key], key);
  const version = (v, fields, where) => {
    only(v, fields, where);
    for (const key of fields) token(v[key], `${where}.${key}`);
    return v;
  };
  version(input.engine, ['id', 'version'], 'engine');
  version(input.architecture, ['id', 'revision'], 'architecture');
  const demands = {};
  for (const name of Object.keys(input.demands ?? {}).sort(compare)) {
    ensure(!/^(gpu|vram):/.test(resourceName(name)), 'invalid-input', 'graphics devices are asked through `gpus`');
    const d = only(input.demands[name], ['min', 'desired', 'max'], name);
    const min = positive(d.min, `${name}.min`);
    const max = positive(d.max ?? d.desired ?? d.min, `${name}.max`);
    const desired = positive(d.desired ?? d.min, `${name}.desired`);
    ensure(min <= desired && desired <= max, 'invalid-input', `${name}: min <= desired <= max`);
    demands[name] = { min, desired, max };
  }
  let gpus;
  if (input.gpus) {
    const g = only(input.gpus, ['count', 'vramBytes', 'runtime', 'sharing', 'strategy', 'allowed'], 'gpus');
    const count = positive(g.count ?? 1, 'gpus.count');
    ensure(count <= 64, 'invalid-input', 'gpus.count');
    const strategy = g.strategy ?? (count === 1 ? 'independent' : undefined);
    ensure(STRATEGIES.includes(strategy), 'invalid-input', 'gpus.strategy is required for several devices');
    ensure(['exclusive', 'shared'].includes(g.sharing ?? 'exclusive'), 'invalid-input', 'gpus.sharing');
    gpus = { count, vramBytes: positive(g.vramBytes, 'gpus.vramBytes'), runtime: token(g.runtime, 'gpus.runtime'),
      sharing: g.sharing ?? 'exclusive', strategy,
      ...(g.allowed ? { allowed: g.allowed.map((id) => token(id, 'gpus.allowed')).sort(compare) } : {}) };
  }
  ensure(Object.keys(demands).length || gpus, 'invalid-input', 'nothing is asked');
  ensure(['queue', 'reject'].includes(input.ifUnavailable ?? 'reject'), 'invalid-input', 'ifUnavailable');
  ensure(input.priority === undefined || (Number.isSafeInteger(input.priority) && input.priority >= 0),
    'invalid-input', 'priority');
  for (const key of ['leaseMs', 'queueTimeoutMs', 'estimatedSeconds'])
    if (input[key] !== undefined) positive(input[key], key);
  const request = JSON.parse(JSON.stringify({ ...input, demands, gpus, priority: input.priority ?? 0,
    ifUnavailable: input.ifUnavailable ?? 'reject' }));
  ensure(Buffer.byteLength(JSON.stringify(request)) <= maxBytes, 'request-too-large');
  return request;
}
