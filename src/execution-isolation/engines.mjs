// Engines of UFD-011 and UFD-013 run in a sandbox, without changing those modules. Each takes its own
// reservation from the UFD-014 authority, since their interfaces carry neither token nor binding.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensure, IsolationError } from './core.mjs';
import { modelReference } from './policy.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const safe = (name) => String(name).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);

async function reserve(reservations, { owner, key, workload, engine, architecture, reference, demands }) {
  let held;
  // A key whose reservation was given back stays released in the authority: the next try has its own.
  for (let attempt = 0; attempt < 32; attempt += 1) {
    held = await reservations.requestReservation({ owner, key: `${key}.${attempt}`, consumer: owner, task: key.slice(0, 120),
      workload, engine, architecture, ...(reference ? { reference } : {}), demands, ifUnavailable: 'reject' });
    if (held.state !== 'released') break;
  }
  if (held.state !== 'reserved') throw Object.assign(new IsolationError('no-capacity', held.reasons.join()), { retryable: true });
  return held;
}
/** Nothing was launched: the reservation can be given up at once. */
const giveUp = (reservations, held) => Promise.resolve().then(() =>
  reservations.releaseReservation({ id: held.id, owner: held.owner, token: held.token })).catch(() => {});

/**
 * `inner` is a UFD-013 engine used outside the sandbox only for what touches no model: capabilities, estimate,
 * `supports` and input preparation. Preparation of inputs is therefore NOT isolated.
 * `scratch` must lie under a read root of the sandbox policy.
 */
export function sandboxedInferenceEngine({ manager, reservations, inner, engine, architecture, demands, scratch,
  owner = 'ufd-013', loadTimeoutMs = 120_000 }) {
  const instances = new Map();
  const ask = (x, matches, timeoutMs, signal) => new Promise((resolve, reject) => {
    const finish = (run, value) => { clearTimeout(timer); signal?.removeEventListener('abort', aborted); x.waiting.delete(check); run(value); };
    const check = (message) => { if (matches(message)) finish(resolve, message); };
    const aborted = () => finish(reject, new IsolationError('cancelled'));
    const timer = setTimeout(() => finish(reject, new IsolationError('timeout')), timeoutMs);
    signal?.addEventListener('abort', aborted, { once: true });
    x.waiting.add(check);
    x.messages.forEach(check);
    manager.wait(x.id, { timeoutMs }).then((v) => {
      if (v.confirmed) setTimeout(() => finish(reject, new IsolationError('engine-exited')), 100);
    }).catch(() => {});
  });
  const keyOf = (instanceId) => `load-${safe(instanceId)}`;
  /** From this supervisor's memory, or from the journal after a restart. */
  const recordOf = (instanceId) => manager.list().find((r) => r.owner === owner && r.key === keyOf(instanceId));
  const gone = (record) => !record || record.confirmed || record.state === 'prepared';
  const over = async (instanceId) => {
    const record = recordOf(instanceId);
    if (record && !gone(record) && !(await manager.requestStop(record.id)).confirmed) return;
    instances.delete(instanceId);
    await rm(join(scratch, safe(instanceId)), { recursive: true, force: true });
  };
  return {
    id: inner.id, version: inner.version, simulated: inner.simulated, capabilities: inner.capabilities,
    estimate: (input) => inner.estimate(input), supports: (m) => inner.supports(m), prepare: (item) => inner.prepare(item),
    async load(instanceId, files, described) {
      const dir = join(scratch, safe(instanceId));
      await mkdir(dir, { recursive: true });
      const model = { id: safe(described.modelId), revision: safe(described.revisionId),
        format: safe(described.declared.format), files: [] };
      for (const [i, file] of files.entries()) {
        const name = `${safe(file.role)}.${i}`;
        await writeFile(join(dir, name), file.bytes);
        model.files.push({ name, path: join(dir, name), sha256: sha(file.bytes) });
      }
      const key = keyOf(instanceId);
      const existing = recordOf(instanceId);
      ensure(!existing || existing.state === 'prepared', 'already-loaded', 'an instance identifier is used once');
      const held = await reserve(reservations, { owner, key, workload: 'inference', engine, architecture,
        reference: modelReference(model), demands });
      let id;
      try {
        ({ id } = await manager.prepare({ owner, key, engine, architecture, model,
          reservation: { id: held.id, owner, fence: held.fence } }));
        const x = { id, seq: 0, messages: [], waiting: new Set() };
        instances.set(instanceId, x);
        await manager.start(id, { token: held.token, onOutput: (line) => {
          if (!line.startsWith('@ufd ')) return;
          let message;
          try { message = JSON.parse(line.slice(5)); } catch { return; }
          x.messages = [...x.messages.slice(-7), message];
          x.waiting.forEach((check) => check(message));
        } });
        const first = await ask(x, (m) => m.ready !== undefined, loadTimeoutMs);
        ensure(first.ready === true, 'load-failed', String(first.error));
      } catch (error) {
        if (!instances.has(instanceId)) await giveUp(reservations, held);
        else if (manager.status(id).state === 'prepared') { instances.delete(instanceId); await giveUp(reservations, held); }
        else await over(instanceId);
        throw error;
      }
    },
    async infer(instanceId, prepared, { signal } = {}) {
      const x = instances.get(instanceId);
      ensure(x, 'not-loaded');
      const seq = ++x.seq;
      const answer = ask(x, (m) => m.seq === seq, 60_000, signal);
      manager.send(x.id, JSON.stringify({ seq, prepared }));
      const message = await answer;
      ensure(!message.error, message.error ?? 'inference-failed');
      return message.output;
    },
    async unload(instanceId) { await over(instanceId); },
    async status(instanceId) {
      const record = recordOf(instanceId);
      if (gone(record)) return 'absent';
      return record.state === 'running' && instances.has(instanceId) ? 'loaded' : 'unknown';
    },
    health: async (instanceId) => instances.has(instanceId) && manager.status(instances.get(instanceId).id).state === 'running',
  };
}

/** UFD-011 engine: one sandbox per attempt. `scratch` must lie under a read root of the sandbox policy. */
export function sandboxedTrainingEngine({ manager, reservations, engine, architecture, demands, scratch,
  owner = 'ufd-011', env = {} }) {
  const artifactOf = async (runId) => (await manager.results(runId)).find((f) => f.name === 'artifact.bin')?.sha256;
  const results = new Map();
  const mine = () => manager.list().filter((r) => r.owner === owner);
  const api = {
    id: engine.id, version: engine.version, simulated: engine.simulated === true,
    capabilities: { idempotency: true, reliableLookup: true, stop: true, resume: false, maxConcurrent: 1 },
    async submit(request, { idempotencyKey }) {
      const key = safe(idempotencyKey);
      const known = mine().find((r) => r.key === key);
      if (known && known.state !== 'prepared') return { runId: known.id };
      const dir = join(scratch, key);
      await mkdir(dir, { recursive: true });
      const body = JSON.stringify(request);
      await writeFile(join(dir, 'request.json'), body);
      const held = await reserve(reservations, { owner, key, workload: 'training', engine, architecture, demands });
      let id;
      try {
        ({ id } = await manager.prepare({ owner, key, engine, architecture, env,
          inputs: [{ name: 'request.json', path: join(dir, 'request.json'), sha256: sha(body) }],
          reservation: { id: held.id, owner, fence: held.fence } }));
        await manager.start(id, { token: held.token });
        return { runId: id };
      } catch (error) {
        const state = id ? manager.status(id).state : 'prepared';
        if (state === 'prepared') await giveUp(reservations, held);
        // Only a state that shows nothing ran may be called a definite failure.
        throw Object.assign(error, ['prepared', 'failed'].includes(state) ? { definite: true } : {});
      }
    },
    async find(idempotencyKey) {
      const known = mine().find((r) => r.key === safe(idempotencyKey) && r.state !== 'prepared');
      return known ? { status: 'found', runId: known.id } : { status: 'absent' };
    },
    async status(runId) {
      if (!mine().some((r) => r.id === runId)) return { state: 'unknown' };
      const record = await manager.wait(runId, { timeoutMs: 1 });
      if (!record.confirmed) return { state: record.state === 'unknown' ? 'unknown' : 'running', epochs: [] };
      // Only a broken bound makes it a failure; a renewal the authority missed does not undo a finished run.
      const broken = record.violations.find((v) => ['output-limit', 'wall-time'].includes(v));
      if (broken) return { state: 'failed', failure: broken, epochs: [] };
      if (record.state === 'cancelled' || record.exit?.reason === 'requested') return { state: 'cancelled', epochs: [] };
      if (record.exit?.reason !== 'exited' || record.exit.code !== 0)
        return { state: 'failed', failure: record.exit?.reason ?? record.state, epochs: [] };
      if (!results.has(runId)) {
        const file = (await manager.results(runId)).find((f) => f.name === 'result.json');
        if (!file) return { state: 'failed', failure: 'no-result', epochs: [] };
        results.set(runId, JSON.parse(await readFile(file.path, 'utf8')));
      }
      const result = results.get(runId);
      // The fingerprint is taken from the file, not from what the program says about it.
      return { ...result, artifactSha256: await artifactOf(runId), state: 'completed',
        elapsedSeconds: (record.exit.measured.wallMs ?? 0) / 1000 };
    },
    async stop(runId) { await manager.requestStop(runId); },
    async verifyArtifact(runId, sha256) {
      return Boolean(sha256) && mine().some((r) => r.id === runId && r.state === 'stopped') &&
        await artifactOf(runId) === sha256;
    },
  };
  return api;
}
