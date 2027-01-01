// Ports towards the neighbouring modules. None of them is imported or modified.
import { digest, ensure } from './core.mjs';

/** UFD-009 inventory -> inventory of the authority. A device without a stable identity is left out. */
export function fromUfd009(inventory, { observedAt, source = 'ufd-009' }) {
  const value = (fact) => fact?.value;
  const disputed = new Set((inventory.conflicts ?? []).map((c) => c.field));
  const entry = (total, available, field) => ({
    ...(value(total) === undefined ? {} : { total: value(total) }),
    ...(value(available) === undefined ? {} : { available: value(available) }),
    ...(disputed.has(`${field}.totalBytes`) || disputed.has(`${field}.availableBytes`) ? { contradictory: true } : {}),
  });
  const resources = { ram: entry(inventory.memory?.totalBytes, inventory.memory?.availableBytes, 'memory'),
    storage: entry(inventory.storage?.totalBytes, inventory.storage?.availableBytes, 'storage') };
  const threads = value(inventory.cpu?.logicalCores);
  if (threads !== undefined) resources.cpu = { total: threads * 1000 };
  const devices = {};
  for (const device of inventory.accelerators ?? []) {
    const stable = value(device.stableId);
    if (!stable) continue;
    const id = stable.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
    // Only usable as an identity if it designates one device.
    ensure(!devices[id], 'invalid-inventory', 'two devices share an identity');
    devices[id] = { ...(value(device.memoryType) ? { memoryType: value(device.memoryType) } : {}),
      runtimes: Object.keys(device.runtimes ?? {}) };
    resources[`gpu:${id}`] = { total: 1024 };
    resources[`vram:${id}`] = entry(device.totalBytes, device.availableBytes, `accelerator:${value(device.model)}`);
  }
  return { observedAt, source, resources, devices };
}

/** The resource port of UFD-013 (`reserve`, `release`), backed by this authority. */
export function inferenceResources(authority, { engine, architecture, leaseMs } = {}) {
  const OWNER = 'ufd-013';
  const requestFor = (leaseId, owner, ramBytes) => ({ owner: OWNER, key: leaseId, consumer: 'inference',
    task: owner, workload: 'inference', engine, architecture, ifUnavailable: 'reject',
    ...(leaseMs ? { leaseMs } : {}), demands: { ram: { min: ramBytes } } });
  return {
    async reserve({ leaseId, owner, ramBytes, device = 'cpu' }) {
      if (device !== 'cpu') return { granted: false, reason: 'unsupported-device' };
      if (!Number.isSafeInteger(ramBytes) || ramBytes <= 0) return { granted: false, reason: 'unknown-requirement' };
      const r = await authority.requestReservation(requestFor(leaseId, owner, ramBytes));
      if (!r.token) return { granted: false, reason: r.reasons.join('; ') || r.state };
      if (r.state === 'reserved') {
        const proof = { id: r.id, owner: OWNER, token: r.token };
        await authority.activateReservation({ ...proof, binding: { engine, architecture } });
        authority.confirmActivation(proof);
      }
      return { granted: true, lease: { id: r.id, ramBytes: r.grants.ram } };
    },
    /** UFD-013 calls this only once its engine reports the model absent. */
    async release(leaseId) {
      const id = `res-${digest([OWNER, leaseId]).slice(0, 32)}`;
      let seen;
      try { seen = authority.inspectReservation(id, { owner: OWNER }); } catch (error) {
        if (error.code === 'unknown-reservation') return false;
        throw error;
      }
      if (!seen.token) return false;
      authority.releaseReservation({ id, owner: OWNER, token: seen.token, stopped: true });
      return true;
    },
  };
}

/** Wraps a UFD-011 engine: nothing is submitted without a reservation, released when the run has ended. */
export function trainingEngine(authority, engine, { demands, architecture, leaseMs } = {}) {
  const OWNER = 'ufd-011';
  const binding = { engine: { id: engine.id, version: engine.version }, architecture };
  // One reservation per attempt: a released one is never used again.
  const keyFor = (key, n) => `${digest(key).slice(0, 40)}:${n}`;
  const runs = new Map();
  const busy = (message) => Object.assign(new Error(message), { retryable: true });

  /** The latest reservation of this key, and the number of the next one to ask for. */
  function latest(key) {
    let found = null;
    for (let n = 0; ; n++) {
      try {
        found = authority.inspectReservation(`res-${digest([OWNER, keyFor(key, n)]).slice(0, 32)}`, { owner: OWNER });
      } catch (error) {
        if (error.code !== 'unknown-reservation') throw error;
        return { r: found, next: n };
      }
      if (found.state !== 'released') return { r: found, next: n };
    }
  }
  const held = (key) => {
    const { r } = latest(key);
    return r?.token ? r : null;
  };
  async function admit(key) {
    const asked = keyFor(key, latest(key).next);
    const r = await authority.requestReservation({ owner: OWNER, key: asked, consumer: 'training', task: asked,
      workload: 'training', ...binding, demands, ifUnavailable: 'reject', ...(leaseMs ? { leaseMs } : {}) });
    if (!r.token) throw busy(r.reasons.join('; '));
    const proof = { id: r.id, owner: OWNER, token: r.token };
    if (r.state === 'reserved') await authority.activateReservation({ ...proof, binding });
    return proof;
  }
  const free = (key) => {
    const r = held(key);
    if (r) authority.releaseReservation({ id: r.id, owner: OWNER, token: r.token, stopped: true });
  };
  async function start(key, launch) {
    const proof = await admit(key);
    let answer;
    try { answer = await launch(); } catch (error) {
      // Only a certain refusal gives the capacity back: otherwise the run may exist.
      if (error.definite || error.retryable) free(key);
      throw error;
    }
    runs.set(answer.runId, key);
    authority.confirmActivation(proof);
    return answer;
  }
  return Object.assign(Object.create(engine), {
    submit: (request, options) => start(options.idempotencyKey, () => engine.submit(request, options)),
    resume: (id, options) => start(options.idempotencyKey, () => engine.resume(id, options)),
    async status(runId) {
      const status = await engine.status(runId);
      const key = runs.get(runId);
      if (key && ['completed', 'failed', 'cancelled', 'interrupted'].includes(status.state)) free(key);
      else if (key) {
        const r = held(key);
        if (r) authority.renewReservation({ id: r.id, owner: OWNER, token: r.token });
      }
      return status;
    },
  });
}

/** Sink for `publishEvents` on the provenance ledger of UFD-007. */
export const ledgerSink = (ledger) => async (event) => {
  const entry = await ledger.append('resource-allocation', event);
  return `ufd-ledger:${entry.body.sequence}`;
};
