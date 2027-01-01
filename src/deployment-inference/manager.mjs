// Deployments, instances and requests. Request contents and results stay in memory only.
import { randomUUID } from 'node:crypto';
import { compare, digest, ensure, only, positive, token } from './core.mjs';
import { FINAL, move, SERVING } from './machines.mjs';
import { alive } from './store.mjs';
import { authorize, denyAll } from './authorization.mjs';

export const PERMISSIONS = Object.freeze(['use', 'inspect', 'administer', 'load', 'stop', 'policy']);
const ISOLATION = ['in-process', 'restricted-process', 'sandbox'];
const LIMITS = { maxInstances: 1, maxConcurrent: 1, maxQueue: 16, maxPerClient: 8, maxBatch: 8,
  timeoutMs: 30_000 };
const empty = (s) => {
  s.deployments ??= {};
  s.instances ??= {};
  s.routes ??= {};
  s.events ??= [];
  s.sequence ??= 0;
  return s;
};

export function createDeploymentManager({ store, engines, registry, rights = denyAll.rights,
  provenance = denyAll.provenance, artifacts, resources, access, clock = Date.now, retainResults = 200,
  stopTimeoutMs = 30_000, minimumIsolation = 'restricted-process' }) {
  ensure(store && registry?.describe && artifacts?.load && resources?.reserve && resources.confirm && engines?.length, 'invalid-input');
  const owner = randomUUID();
  const engineById = new Map(engines.map((e) => [e.id, e]));
  const starting = new Map();
  const pending = new Map();
  // Last records seen, and refusals which hold even when nothing can be written.
  const known = new Map();
  const halted = new Set();
  /** Instances this manager has handed to an engine and not yet seen gone. */
  const resident = new Set();
  const barred = new Map();
  let last = null;
  const halting = new Map();
  const requests = new Map();
  const queues = new Map();
  const metrics = new Map();
  const authorities = { registry, rights, provenance };
  const now = () => new Date(clock()).toISOString();

  const note = (s, type, detail) => {
    s.events.push({ seq: ++s.sequence, at: now(), type, ...detail });
    if (s.events.length > 2000) s.events.splice(0, s.events.length - 2000);
  };
  const change = (work) => store.transaction((s) => work(empty(s)));
  const read = async () => (last = empty(await store.read()));
  const get = (map, id, code) => {
    ensure(typeof id === 'string' && Object.hasOwn(map, id), code, String(id));
    return map[id];
  };
  /** The engine of an instance, only if it is the very one which was given it. */
  const engineOf = (i) => {
    const engine = engineById.get(i.engine);
    return engine && (i.engineVersion === undefined || engine.version === i.engineVersion) &&
      (engine.provider ?? null) === (i.provider ?? null) ? engine : null;
  };
  const reachable = (i) => i.owner === owner ||
    engineById.get(i.engine)?.capabilities.residency !== 'process-memory';

  /** A call which may never answer: `ok` is false for a failure and for silence alike. */
  async function within(work, ms) {
    let timer;
    const answer = await Promise.race([
      Promise.resolve().then(work).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error })),
      new Promise((resolve) => { timer = setTimeout(resolve, ms, { ok: false, late: true }); }),
    ]);
    clearTimeout(timer);
    return answer;
  }
  const observe = async (engine, id, ms) => {
    const answer = await within(() => engine.status(id), ms);
    return answer.ok ? answer.value : 'unknown';
  };

  /** A store write which never answers must not hold a stop back. It may still take effect later. */
  async function timely(work) {
    const answer = await within(work, stopTimeoutMs);
    if (answer.ok) return answer.value;
    if (answer.late) throw Object.assign(new Error('store-unresponsive'), { code: 'store-unresponsive' });
    throw answer.error;
  }
  /** False when the host minimum cannot be known: nothing is then permitted. */
  const permitted = (engine, config) => {
    try { return Boolean(engine) && isolated(engine, config); } catch { return false; }
  };

  const floor = () => {
    const level = typeof minimumIsolation === 'function' ? minimumIsolation() : minimumIsolation;
    ensure(ISOLATION.includes(level), 'isolation-unavailable', 'the host minimum is unknown');
    return ISOLATION.indexOf(level);
  };
  /** The strictest of the host's minimum and the deployment's own. An unstated guarantee is none. */
  const isolated = (engine, config) => ISOLATION.indexOf(engine.capabilities.isolation) >=
    Math.max(floor(), ISOLATION.indexOf(config.isolation));
  const measure = (instanceId) => {
    if (!metrics.has(instanceId)) metrics.set(instanceId, { succeeded: 0, failed: 0, cancelled: 0, discarded: 0,
      items: 0, inferenceMs: 0, maxInferenceMs: 0, loadMs: null, sampledPeakRssBytes: null });
    return metrics.get(instanceId);
  };

  async function permit(client, permission) {
    ensure(typeof client === 'string' && client && client.length <= 120, 'not-authorised', 'client');
    ensure(await access?.authorize?.(client, permission) === true, 'not-authorised', permission);
  }

  function selectEngine(model, config) {
    // A stated preference is the only candidate: nothing is substituted for it.
    const candidates = [...engineById.values()].filter((e) => !config.engine || e.id === config.engine)
      .filter((e) => e.supports(model))
      .sort((a, b) => compare(a.id, b.id));
    ensure(candidates.length, 'incompatible-engine');
    // No engine here uses an accelerator.
    ensure(!model.declared.hardware?.minVramBytes || candidates.some((e) => e.capabilities.devices.includes('gpu')),
      'incompatible-hardware');
    const able = candidates.filter((e) => isolated(e, config));
    ensure(able.length, 'isolation-unavailable', config.isolation);
    return able[0];
  }

  /** The configuration of a deployment never changes: a different one is a different deployment. */
  async function createDeployment(input, { client }) {
    await permit(client, 'administer');
    only(input, ['id', 'modelId', 'revisionId', 'channel', 'engine', 'isolation', 'limits', 'onRevocation',
      'fallback', 'priority', 'loadOnDemand', 'evictable'], 'deployment');
    token(input.id, 'deployment.id');
    const limits = { ...LIMITS, ...only(input.limits ?? {}, Object.keys(LIMITS), 'limits') };
    ensure(Object.values(limits).every(positive), 'invalid-input', 'limits');
    const isolation = input.isolation ?? 'restricted-process';
    ensure(ISOLATION.includes(isolation), 'invalid-input', 'isolation');
    const onRevocation = input.onRevocation ?? 'abort';
    ensure(['abort', 'drain'].includes(onRevocation), 'invalid-input', 'onRevocation');
    ensure(input.fallback === undefined || typeof input.fallback === 'string', 'invalid-input', 'fallback');
    if (input.fallback) await permit(client, 'policy');
    const revisionId = input.revisionId ?? await registry.resolve(input.modelId, input.channel);
    const config = { id: input.id, modelId: token(input.modelId, 'modelId'), revisionId,
      ...(input.channel ? { channel: input.channel } : {}), isolation, limits, onRevocation,
      priority: input.priority ?? 0, loadOnDemand: input.loadOnDemand === true, evictable: input.evictable === true,
      ...(input.fallback ? { fallback: input.fallback } : {}), ...(input.engine ? { engine: input.engine } : {}) };
    const verdict = await authorize(authorities, config);
    ensure(verdict.verdict === 'authorized', 'not-authorised', `${verdict.verdict}: ${verdict.reasons}`);
    const engine = selectEngine(verdict.model, config);
    config.engine = engine.id;
    return change((s) => {
      ensure(!Object.hasOwn(s.deployments, config.id), 'already-exists', config.id);
      s.deployments[config.id] = { ...config, digest: digest(config), createdBy: client, createdAt: now(),
        suspended: null };
      note(s, 'deployment-created', { deployment: config.id, revision: revisionId, engine: engine.id, client });
      return s.deployments[config.id];
    });
  }

  const instancesOf = (s, deploymentId) => Object.values(s.instances)
    .filter((i) => i.deploymentId === deploymentId && !FINAL.includes(i.state));

  const setState = (s, instance, to, detail) => {
    const from = instance.state;
    move(instance, to);
    note(s, 'instance-state', { instance: instance.id, from, to, ...detail });
  };
  const advance = (id, to, detail, apply) => change((s) => {
    const instance = get(s.instances, id, 'unknown-instance');
    apply?.(instance);
    setState(s, instance, to, detail);
    return structuredClone(instance);
  }).then((record) => (known.set(id, record), record));
  /** Moves only from a state still expected: a late answer does not overwrite what happened since. */
  const shift = (id, from, to, detail, apply) => change((s) => {
    const instance = get(s.instances, id, 'unknown-instance');
    if (!from.includes(instance.state)) return null;
    apply?.(instance);
    if (instance.state !== to) setState(s, instance, to, detail);
    return structuredClone(instance);
  }).then((record) => (record && known.set(id, record), record));

  /** `key` makes a repeated order harmless: it returns the instance already created for it. */
  async function order(deploymentId, { client, key }) {
    await permit(client, 'load');
    token(key, 'key');
    const id = `inst-${digest([deploymentId, key]).slice(0, 24)}`;
    const claim = await change((s) => {
      const deployment = get(s.deployments, deploymentId, 'unknown-deployment');
      if (s.instances[id]) return { existing: structuredClone(s.instances[id]) };
      ensure(instancesOf(s, deploymentId).length < deployment.limits.maxInstances, 'instance-limit');
      s.instances[id] = blank(id, deployment, client);
      note(s, 'instance-requested', { instance: id, client });
      return { deployment: structuredClone(deployment), record: structuredClone(s.instances[id]) };
    });
    if (claim.existing) return { instance: claim.existing, created: false };
    known.set(id, claim.record);
    return { instance: await load(id, claim.deployment), created: true };
  }
  const start = async (deploymentId, options) => (await order(deploymentId, options)).instance;

  const blank = (id, deployment, client) => {
    const engine = engineById.get(deployment.engine);
    return { id, deploymentId: deployment.id, state: 'requested', engine: deployment.engine,
      engineVersion: engine?.version ?? null, provider: engine?.provider ?? null,
      revisionId: deployment.revisionId, owner, pid: process.pid, lease: null, startedBy: client, reason: null };
  };

  /** Asked of the authority at the time: a record or an earlier grant does not show that capacity is held. */
  async function holds(id, record) {
    const lease = record?.lease;
    if (!lease || lease.releasing || record.owner !== owner || lease.identity?.owner !== owner) return 'no';
    const answer = await within(() => resources.confirm({ leaseId: id, owner: `inference:${id}`,
      ramBytes: lease.ramBytes, identity: lease.identity }), stopTimeoutMs);
    return !answer.ok ? 'unknown' : answer.value === true ? 'yes' : 'no';
  }
  /** The present record of an instance which may infer, or null. Anything uncertain is a no. */
  async function accounted(id) {
    if (await holds(id, await current(id)) !== 'yes') return null;
    // Read again: it may have moved while the authority was answering.
    const record = await current(id);
    return record.lease && !record.lease.releasing && !record.stop && !halted.has(id) ? record : null;
  }

  /** One load at a time for an instance, whoever asks. */
  function load(id, deployment) {
    if (!starting.has(id)) starting.set(id, prepare(id, deployment).finally(() => starting.delete(id)));
    return starting.get(id);
  }

  const current = async (id) => (await read()).instances[id];

  async function prepare(id, deployment) {
    // Only a suspension already there when this order began may be lifted by it.
    const lifting = (await current(id)) && (await read()).deployments[deployment.id].suspended?.id;
    const refusal = barred.get(deployment.id);
    const engine = engineById.get(deployment.engine);
    const fail = async (error) => (await shift(id, ['validating', 'loading'], 'failed',
      { reason: error.code ?? 'load-failed' }, (i) => { i.reason = error.message; })) ?? current(id);
    const cut = async (verdict, reasons) => {
      await shift(id, ['validating', 'loading'], 'blocked', { verdict }, (i) => { i.reason = reasons.join(', '); });
      return halt(id);
    };
    if (!await shift(id, ['requested', 'waiting'], 'validating')) return current(id);
    const verdict = await authorize(authorities, deployment);
    if (verdict.verdict !== 'authorized') return cut(verdict.verdict, verdict.reasons);
    if (!engine?.supports(verdict.model)) return fail({ code: 'incompatible-engine', message: 'engine' });
    if (!permitted(engine, deployment)) return fail({ code: 'isolation-unavailable', message: 'host minimum' });
    const needed = verdict.model.declared.hardware?.minRamBytes;
    const estimate = engine.estimate({ model: verdict.model, concurrency: deployment.limits.maxConcurrent });
    const ramBytes = estimate.ramBytes === null ? null : Math.max(estimate.ramBytes, needed ?? 0);
    // Everything the capacity is held for. A lease is never reused for anything else.
    const identity = { request: id, generation: 1, owner, engine: engine.id, engineVersion: engine.version,
      architecture: verdict.model.declared.architecture ?? null, model: deployment.modelId,
      revision: deployment.revisionId,
      fingerprint: digest((verdict.model.artifacts ?? []).map((a) => [a.role, a.sha256 ?? null])) };

    const done = await holding(id, () => acquire(id, deployment, engine, verdict.model,
      { id, ramBytes, basis: estimate.basis, identity }));
    const instance = await current(id);
    if (done?.failed) return done.failed;
    if (instance.state !== 'loading' || halted.has(id)) {
      // Closed by another while this was loading: what this manager put there is taken out again.
      if (FINAL.includes(instance.state) && done?.loadMs !== undefined)
        await within(() => engine.unload(id), stopTimeoutMs);
      // Stopped or cut meanwhile: what arrived late is taken down again.
      if (!FINAL.includes(instance.state) && (instance.stop || halted.has(id))) return halt(id);
      return instance;
    }
    // Checked again before the model is offered: it may have been revoked while loading.
    const after = await authorize(authorities, deployment);
    if (after.verdict !== 'authorized') return cut(after.verdict, after.reasons);
    if (!permitted(engine, deployment)) return cut('denied', ['isolation']);
    measure(id).loadMs = done?.loadMs ?? null;
    if (!await accounted(id)) return cut('unavailable', ['reservation-unconfirmed']);
    // A person's order that passed every check is what lifts a suspension.
    await change((s) => {
      const held = s.deployments[deployment.id];
      if (held.suspended?.id === lifting) held.suspended = null;
    });
    if (barred.get(deployment.id) === refusal) barred.delete(deployment.id);
    return (await shift(id, ['loading'], 'ready', {}, (i) => { i.reason = null; })) ?? halt(id);
  }

  /** Marks an operation which a stop has to wait for: a grant or a load on its way. */
  async function holding(id, work) {
    let done;
    pending.set(id, new Promise((resolve) => { done = resolve; }));
    try { return await work(); } finally {
      done();
      pending.delete(id);
    }
  }

  async function acquire(id, deployment, engine, model, lease) {
    // The intent carries the lease before it is taken, so a crash cannot orphan it unnoticed.
    const intended = await change((s) => {
      if (s.instances[id].state !== 'validating' || halted.has(id)) return false;
      s.instances[id].lease = lease;
      return true;
    });
    if (!intended) return null;
    const request = { leaseId: id, owner: `inference:${id}`, ramBytes: lease.ramBytes, identity: lease.identity };
    let grant;
    try {
      grant = await resources.reserve(request);
      for (const idleId of grant.granted ? [] : await evictable(deployment)) {
        await change((s) => note(s, 'eviction', { instance: idleId, for: id }));
        await halt(idleId);
        grant = await resources.reserve(request);
        if (grant.granted) break;
      }
    } catch {
      // A lost answer is not a refusal: the lease stays accounted until it is reconciled.
      await shift(id, ['validating', 'stopping'], 'unknown', { reason: 'reservation-unconfirmed' });
      return null;
    }
    if (!grant.granted) {
      await change((s) => { s.instances[id].lease = null; });
      await shift(id, ['validating'], 'waiting', { reason: grant.reason }, (i) => { i.reason = grant.reason; });
      return null;
    }
    if (!await shift(id, ['validating'], 'loading', {}, (i) => { i.lease.loading = true; })) return null;
    const began = clock();
    try {
      const files = await artifacts.load(model, engine.capabilities.maxModelBytes);
      if (halted.has(id)) return null;
      resident.add(id);
      await engine.load(id, files, model);
    } catch (error) {
      if ((await current(id)).state !== 'loading') return null;
      const failed = async (to) => ({ failed: await shift(id, ['loading'], to,
        { reason: error.code ?? 'load-failed' }, (i) => { i.reason = error.message; }) });
      if (error.unknown) return failed('unknown');
      await within(() => engine.unload(id), stopTimeoutMs);
      // Capacity is given back only once the engine confirms it holds nothing.
      if (await observe(engine, id, stopTimeoutMs) !== 'absent' || !await giveBack(id, 'engine-absent'))
        return failed('unknown');
      return failed('failed');
    } finally {
      // Said once the engine has answered; if it cannot be said, others keep waiting for this process.
      await timely(() => change((s) => {
        const held = s.instances[id].lease;
        if (held) delete held.loading;
      })).catch(() => {});
    }
    return { loadMs: clock() - began };
  }

  /** Idle instances of deployments that allow it and rank lower: lowest priority first, then by id. */
  async function evictable(wanted) {
    const state = await read();
    const rank = (i) => state.deployments[i.deploymentId].priority;
    return Object.values(state.instances).filter((i) => {
      const queue = queueOf(i.id);
      return i.owner === owner && i.state === 'ready' && state.deployments[i.deploymentId].evictable &&
        rank(i) < wanted.priority && !queue.running.size && !queue.waiting.length;
    }).sort((a, b) => rank(a) - rank(b) || compare(a.id, b.id)).map((i) => i.id);
  }

  /** Proof of absence is recorded first, the capacity returned next, the record closed last. */
  async function giveBack(id, evidence) {
    const held = await timely(() => change((s) => {
      const lease = s.instances[id].lease;
      if (lease) lease.releasing ??= { evidence, at: now() };
      return Boolean(lease);
    }));
    if (!held) return true;
    // `false` from the authority means it holds nothing: an earlier release had succeeded.
    const answer = await within(() => resources.release(id, `inference:${id}`), stopTimeoutMs);
    if (!answer.ok) return false;
    await timely(() => change((s) => { s.instances[id].lease = null; }));
    return true;
  }

  const queueOf = (id) => {
    if (!queues.has(id)) queues.set(id, { waiting: [], running: new Set() });
    return queues.get(id);
  };

  function settle(request, status, detail = {}) {
    if (request.settled) return;
    request.settled = true;
    clearTimeout(request.timer);
    Object.assign(request, { status, ...detail });
    request.prepared = null;
    const m = measure(request.instanceId);
    if (status === 'succeeded') m.succeeded++;
    else if (status === 'cancelled') m.cancelled++;
    else if (status === 'discarded') m.discarded++;
    else m.failed++;
    request.resolve(response(request));
    const done = [...requests.values()].filter((r) => r.settled);
    for (const old of done.slice(0, Math.max(0, done.length - retainResults))) requests.delete(old.key);
  }

  const response = (r) => ({ requestId: r.requestId, status: r.status, revisionId: r.revisionId,
    instanceId: r.instanceId, deploymentId: r.deploymentId,
    ...(r.results ? { results: r.results } : {}), ...(r.error ? { error: r.error } : {}),
    ...(r.durationMs === undefined ? {} : { durationMs: r.durationMs }),
    ...(r.fallback ? { fallback: r.fallback } : {}), trace: r.trace });

  /** Aborts or removes what is pending. A running request is only cancelled once the engine has let go. */
  function interrupt(instanceId, reason, { running }) {
    const queue = queueOf(instanceId);
    for (const r of queue.waiting.splice(0)) settle(r, 'cancelled', { error: { code: reason } });
    if (running) for (const r of queue.running) {
      r.abortReason ??= reason;
      r.controller.abort();
    }
  }

  function halt(id) {
    if (!halting.has(id)) halting.set(id, shutDown(id).finally(() => halting.delete(id)));
    return halting.get(id);
  }

  const OPEN = ['requested', 'validating', 'waiting', 'loading', 'ready', 'busy', 'draining', 'blocked',
    'stopping', 'unknown'];
  const doubt = async (id, reason) => (await timely(() => shift(id, OPEN, 'unknown', { reason }))) ?? current(id);
  const loadingElsewhere = (i) => Boolean(i.lease?.loading) && i.owner !== owner && alive(i.pid);

  /** Takes the instance down whether or not that can be written. Capacity needs the writing. */
  async function shutDown(id) {
    let instance = await timely(read).then((s) => s.instances[id], () => known.get(id));
    ensure(instance, 'unknown-instance', id);
    if (FINAL.includes(instance.state) && !instance.lease) return instance;
    ensure(reachable(instance), 'not-owner', 'held by another manager: recover() once it has ended');
    halted.add(id);
    interrupt(id, 'instance-stopping', { running: true });
    // Nothing has been handed to the engine or asked of the authority.
    if (['requested', 'validating', 'waiting'].includes(instance.state) && !instance.lease && !pending.has(id)) {
      const stopped = await timely(() => shift(id, ['requested', 'validating', 'waiting'], 'stopped'));
      if (stopped) return stopped;
      // It moved while being read: stop what it has become.
      instance = await timely(() => current(id));
      if (FINAL.includes(instance.state) && !instance.lease) return instance;
    }
    // The intent is kept for a restart; failing to keep it does not delay the stop.
    const intend = () => timely(() => shift(id, OPEN, 'stopping', {}, (i) => { i.stop ??= { at: now() }; }));
    await intend().catch(() => {});

    const deadline = Date.now() + stopTimeoutMs;
    const left = () => Math.max(10, deadline - Date.now());
    const engine = engineOf(instance);
    const quiet = await within(() => Promise.all([pending.get(id), ...[...queueOf(id).running].map((r) => r.done)]),
      left());
    if (!quiet.ok) {
      // An engine that does not hand back control is still asked to let go, and keeps its capacity.
      if (engine) within(() => engine.unload(id), stopTimeoutMs);
      return doubt(id, 'stop-timeout');
    }
    // Another engine is neither asked nor believed about this instance.
    if (!engine) return doubt(id, 'engine-mismatch');
    // While its live owner is still loading it, "nothing loaded" proves nothing.
    if (loadingElsewhere(instance)) return doubt(id, 'load-in-progress');
    const unload = await within(() => engine.unload(id), left());
    const observed = await observe(engine, id, left());
    // A stop asked for is not a stop done, and silence past the deadline says nothing.
    if (observed === 'unknown' || (unload.late && observed !== 'absent')) return doubt(id, 'stop-unconfirmed');
    if (observed !== 'absent') return current(id);
    resident.delete(id);
    await intend();
    if (!await giveBack(id, 'engine-absent')) return doubt(id, 'release-unconfirmed');
    return (await timely(() => shift(id, ['stopping', 'unknown'], 'stopped'))) ?? current(id);
  }

  async function stop(id, { client }) {
    await permit(client, 'stop');
    return halt(id);
  }

  /** Every stop is attempted, whatever becomes of the others. */
  async function together(tasks) {
    const failed = (await Promise.allSettled(tasks)).find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /** Until every accepted request has answered or run past its own deadline. */
  async function settled(id) {
    const queue = queueOf(id);
    for (;;) {
      const open = [...queue.running, ...queue.waiting].filter((r) => !r.late);
      if (!open.length) return;
      await Promise.all(open.map((r) => Promise.race([r.done, r.overdue])));
    }
  }

  /** Cuts service as soon as a deployment is no longer authorised. */
  async function block(deployment, verdict) {
    // Refused here from now on, even if the suspension cannot be written.
    barred.set(deployment.id, { verdict: verdict.verdict });
    let unwritten = null;
    const ids = await timely(() => change((s) => {
      s.deployments[deployment.id].suspended = { verdict: verdict.verdict, reasons: verdict.reasons, at: now(),
        id: randomUUID() };
      const affected = instancesOf(s, deployment.id).filter((i) => reachable(i) && !['blocked', 'stopping'].includes(i.state));
      for (const instance of affected) {
        instance.reason = verdict.reasons.join(', ');
        setState(s, instance, 'blocked', { verdict: verdict.verdict });
      }
      note(s, 'authorization-lost', { deployment: deployment.id, verdict: verdict.verdict, reasons: verdict.reasons });
      return instancesOf(s, deployment.id).filter((i) => reachable(i)).map((i) => i.id);
    })).catch((error) => {
      unwritten = error;
      return [...known.values()].filter((i) => i.deploymentId === deployment.id && !FINAL.includes(i.state) &&
        reachable(i)).map((i) => i.id);
    });
    const drains = deployment.onRevocation === 'drain';
    await together(ids.map(async (id) => {
      interrupt(id, verdict.verdict, { running: !drains });
      if (drains) await settled(id);
      await halt(id);
    }));
    if (unwritten) throw unwritten;
  }

  /** Call periodically and on every revocation event. The time between calls is the residual window. */
  async function sweep() {
    // With an unreadable store, what was last seen is still watched.
    const state = await timely(read).catch((error) => {
      if (!last) throw error;
      return last;
    });
    const loads = [];
    // Closed by another manager while this one still has it in its engine: taken out again.
    await together([...resident].filter((id) => FINAL.includes(state.instances[id]?.state) && !pending.has(id))
      .map(async (id) => {
        const engine = engineOf(state.instances[id]);
        if (!engine) return;
        await within(() => engine.unload(id), stopTimeoutMs);
        if (await observe(engine, id, stopTimeoutMs) === 'absent') resident.delete(id);
      }));
    await together(Object.values(state.deployments).map(async (deployment) => {
      const live = instancesOf(state, deployment.id).filter((i) => i.owner === owner || (i.stop && reachable(i)));
      let verdict = await authorize(authorities, deployment);
      if (verdict.verdict === 'authorized') {
        try { await artifacts.verify(verdict.model); } catch { verdict = { verdict: 'denied', reasons: ['integrity'] }; }
      }
      const engine = engineById.get(deployment.engine);
      if (verdict.verdict === 'authorized' && !permitted(engine, deployment))
        verdict = { verdict: 'denied', reasons: ['isolation'] };
      if (verdict.verdict !== 'authorized') {
        if (live.length || !deployment.suspended) await block(deployment, verdict);
        return;
      }
      await together(live.map(async (i) => {
        // A stop which was ordered is asked again until it is confirmed.
        // So is one whose release was begun, whoever began it.
        if (i.stop || halted.has(i.id) || i.lease?.releasing) return halt(i.id);
        if (i.state === 'waiting') return loads.push([i.id, deployment]);
        if (i.state === 'unknown') {
          const held = engineOf(i);
          if (held && await observe(held, i.id, stopTimeoutMs) === 'absent') await halt(i.id);
        } else if (i.state === 'blocked' || i.state === 'stopping') await halt(i.id);
        else if (SERVING.includes(i.state)) {
          // The authority says it holds nothing for it: silence only refuses requests, "no" takes it down.
          if (await holds(i.id, i) === 'no') return halt(i.id);
          const answer = await within(() => engineOf(i).health(i.id), stopTimeoutMs);
          if (answer.ok && answer.value) return;
          await shift(i.id, SERVING, 'unknown', { reason: 'health-check' });
          interrupt(i.id, 'engine-unhealthy', { running: true });
        }
      }));
    }));
    for (const [id, deployment] of loads) await load(id, deployment);
  }

  async function chooseTarget(state, target) {
    only(target, ['deploymentId', 'instanceId', 'route', 'revisionId'], 'target');
    ensure(Object.keys(target).length === 1, 'invalid-input', 'one target');
    if (target.instanceId) {
      const instance = get(state.instances, target.instanceId, 'unknown-instance');
      return { deployment: state.deployments[instance.deploymentId], instance };
    }
    let deploymentId = target.deploymentId ?? (target.route ? get(state.routes, target.route, 'unknown-route') : null);
    if (target.revisionId) deploymentId = Object.values(state.deployments)
      .filter((d) => d.revisionId === target.revisionId && instancesOf(state, d.id).some((i) => SERVING.includes(i.state)))
      .map((d) => d.id).sort(compare)[0];
    const deployment = get(state.deployments, deploymentId ?? '', 'unavailable');
    const ready = instancesOf(state, deployment.id).filter((i) => SERVING.includes(i.state) && i.owner === owner &&
      !halted.has(i.id))
      .sort((a, b) => queueOf(a.id).waiting.length + queueOf(a.id).running.size -
        queueOf(b.id).waiting.length - queueOf(b.id).running.size || compare(a.id, b.id));
    return { deployment, instance: ready[0] };
  }

  /** Accepts a request and returns `{requestId, done}`. Refusals throw before anything is queued. */
  async function submit(input, { client }) {
    await permit(client, 'use');
    only(input, ['requestId', 'target', 'items', 'parameters', 'timeoutMs', 'priority'], 'request');
    token(input.requestId, 'requestId');
    const key = `${client}\u0000${input.requestId}`;
    ensure(!requests.has(key), 'duplicate-request');
    const state = await read();
    let { deployment, instance } = await chooseTarget(state, input.target);
    let fallback;
    let verdict = await authorize(authorities, deployment);
    if (verdict.verdict === 'authorized' && !permitted(engineById.get(deployment.engine), deployment))
      verdict = { verdict: 'denied', reasons: ['isolation'] };
    if (verdict.verdict !== 'authorized') {
      // The refusal stands whether or not the cut can be written.
      const cut = block(deployment, verdict).catch(() => {});
      // A new request is refused at once, even while accepted ones are still draining.
      if (deployment.onRevocation === 'abort') await cut;
      // Never a way around a refusal.
      ensure(false, 'not-authorised', `${verdict.verdict}: ${verdict.reasons}`);
    }
    ensure(!deployment.suspended && !barred.has(deployment.id), 'suspended',
      deployment.suspended?.verdict ?? barred.get(deployment.id)?.verdict);
    if (!instance && deployment.loadOnDemand && !instancesOf(state, deployment.id).length) {
      const started = await load(await claimOnDemand(deployment, client), deployment);
      if (SERVING.includes(started.state)) instance = started;
    }
    if ((!instance || !SERVING.includes(instance.state)) && deployment.fallback) {
      const other = await chooseTarget(await read(), { deploymentId: deployment.fallback });
      const second = await authorize(authorities, other.deployment);
      ensure(second.verdict === 'authorized' && !other.deployment.suspended && other.instance &&
        !barred.has(other.deployment.id) && permitted(engineById.get(other.deployment.engine), other.deployment),
      'unavailable', 'the fallback is not authorised or not ready');
      fallback = { from: deployment.id, reason: 'no-instance-available' };
      await change((s) => note(s, 'fallback', { from: deployment.id, to: other.deployment.id, client }));
      ({ deployment, instance } = other);
      verdict = second;
    }
    ensure(instance && SERVING.includes(instance.state) && instance.owner === owner && !halted.has(instance.id) &&
      !barred.has(deployment.id), 'unavailable');

    const fresh = await accounted(instance.id);
    ensure(fresh && SERVING.includes(fresh.state), 'unavailable', 'the reservation is not confirmed');

    const engine = engineById.get(instance.engine);
    const items = input.items;
    ensure(Array.isArray(items) && items.length >= 1, 'invalid-input', 'items');
    ensure(items.length <= Math.min(deployment.limits.maxBatch, engine.capabilities.maxBatch), 'input-too-large', 'batch');
    const parameters = only(input.parameters ?? {}, engine.capabilities.parameters, 'parameters');
    ensure(Object.values(parameters).every(Number.isFinite), 'invalid-input', 'parameters');
    const prepared = items.map((item) => engine.prepare(item));
    const timeoutMs = input.timeoutMs ?? deployment.limits.timeoutMs;
    ensure(positive(timeoutMs) && timeoutMs <= deployment.limits.timeoutMs, 'invalid-input', 'timeoutMs');
    ensure(input.priority === undefined || Number.isInteger(input.priority), 'invalid-input', 'priority');

    // No await between these checks and the insertion: concurrent calls cannot both take the last place.
    const queue = queueOf(instance.id);
    ensure(!requests.has(key), 'duplicate-request');
    const mine = [...queue.waiting, ...queue.running].filter((r) => r.client === client).length;
    ensure(mine < deployment.limits.maxPerClient, 'saturated', 'per client');
    ensure(queue.running.size < deployment.limits.maxConcurrent || queue.waiting.length < deployment.limits.maxQueue,
      'saturated', 'queue');
    const request = { key, client, requestId: input.requestId, deploymentId: deployment.id, instanceId: instance.id,
      revisionId: instance.revisionId, status: 'queued', prepared, parameters, priority: input.priority ?? 0,
      concurrency: deployment.limits.maxConcurrent,
      controller: new AbortController(), fallback,
      trace: { deployment: deployment.digest, engine: `${engine.id}@${engine.version}`, simulated: engine.simulated,
        references: verdict.references } };
    request.done = new Promise((resolve) => { request.resolve = resolve; });
    let expire;
    request.overdue = new Promise((resolve) => { expire = resolve; });
    request.timer = setTimeout(() => {
      request.late = true;
      expire();
      request.abortReason ??= 'timeout';
      const index = queue.waiting.indexOf(request);
      if (index >= 0) {
        queue.waiting.splice(index, 1);
        settle(request, 'expired', { error: { code: 'timeout' } });
      } else request.controller.abort();
    }, timeoutMs);
    requests.set(key, request);
    const at = queue.waiting.findIndex((r) => r.priority < request.priority);
    queue.waiting.splice(at < 0 ? queue.waiting.length : at, 0, request);
    queueMicrotask(() => pump(instance.id));
    return { requestId: request.requestId, done: request.done };
  }

  async function claimOnDemand(deployment, client) {
    const id = `inst-${digest([deployment.id, 'on-demand', randomUUID()]).slice(0, 24)}`;
    await change((s) => {
      ensure(!instancesOf(s, deployment.id).length, 'unavailable', 'an instance is being prepared');
      s.instances[id] = blank(id, deployment, client);
      known.set(id, structuredClone(s.instances[id]));
      note(s, 'instance-requested', { instance: id, client, onDemand: true });
    });
    return id;
  }

  function pump(instanceId) {
    const queue = queueOf(instanceId);
    while (queue.waiting.length) {
      const request = queue.waiting[0];
      if (queue.running.size >= request.concurrency) return;
      queue.waiting.shift();
      queue.running.add(request);
      execute(request).catch(() => settle(request, 'failed', { error: { code: 'internal' } }))
        .finally(() => {
          queue.running.delete(request);
          idle(instanceId).catch(() => {}).then(() => pump(instanceId));
        });
    }
  }

  const idle = (id) => change((s) => {
    if (s.instances[id]?.state === 'busy' && !queueOf(id).running.size) setState(s, s.instances[id], 'ready');
  });

  async function execute(request) {
    const state = await read();
    const deployment = state.deployments[request.deploymentId];
    const instance = state.instances[request.instanceId];
    const engine = engineById.get(instance.engine);
    let before = await authorize(authorities, deployment);
    if (before.verdict === 'authorized' && !permitted(engine, deployment))
      before = { verdict: 'denied', reasons: ['isolation'] };
    if (before.verdict !== 'authorized') {
      settle(request, 'cancelled', { error: { code: before.verdict } });
      // Not awaited: stopping waits for the running requests, this one included.
      block(deployment, before).catch(() => {});
      return;
    }
    // It may have been stopped between acceptance and execution.
    const fresh = await accounted(instance.id);
    if (![...SERVING, 'draining'].includes(fresh?.state))
      return settle(request, 'cancelled', { error: { code: 'instance-unavailable' } });
    if (request.controller.signal.aborted) return end(request, null);
    await change((s) => {
      const current = s.instances[instance.id];
      if (current.state === 'ready') setState(s, current, 'busy');
    });
    request.status = 'running';
    const began = performance.now();
    let output = null;
    let failure = null;
    try {
      output = await engine.infer(instance.id, request.prepared, { signal: request.controller.signal,
        parameters: request.parameters });
    } catch (error) { failure = error; }
    request.durationMs = performance.now() - began;
    if (failure || request.controller.signal.aborted) return end(request, failure);
    // No result is released once a loss of authorisation has been seen.
    let after = await authorize(authorities, deployment);
    if (after.verdict === 'authorized' && !permitted(engine, deployment))
      after = { verdict: 'denied', reasons: ['isolation'] };
    if (after.verdict !== 'authorized') {
      settle(request, 'discarded', { error: { code: after.verdict } });
      block(deployment, after).catch(() => {});
      return;
    }
    // A result obtained without confirmed capacity is not released either.
    if (!await accounted(instance.id))
      return settle(request, 'discarded', { error: { code: 'instance-unavailable' } });
    if (request.controller.signal.aborted) return end(request, null);
    const m = measure(instance.id);
    m.items += output.results.length;
    m.inferenceMs += request.durationMs;
    m.maxInferenceMs = Math.max(m.maxInferenceMs, request.durationMs);
    if (output.metrics?.sampledPeakRssBytes)
      m.sampledPeakRssBytes = Math.max(m.sampledPeakRssBytes ?? 0, output.metrics.sampledPeakRssBytes);
    settle(request, 'succeeded', { results: output.results });
  }

  function end(request, failure) {
    const reason = request.abortReason;
    if (reason === 'timeout') return settle(request, 'expired', { error: { code: reason } });
    if (reason) return settle(request, 'cancelled', { error: { code: reason } });
    // Engine messages may quote the input: only a code leaves.
    settle(request, 'failed', { error: { code: typeof failure?.code === 'string' ? failure.code : 'engine-error' } });
  }

  const owned = (client, requestId) => {
    const request = requests.get(`${client}\u0000${requestId}`);
    ensure(request, 'unknown-request');
    return request;
  };
  async function status(requestId, { client }) {
    await permit(client, 'use');
    const r = owned(client, requestId);
    return { requestId, status: r.status === 'running' && r.controller.signal.aborted ? 'cancel-requested' : r.status };
  }
  async function result(requestId, { client }) {
    await permit(client, 'use');
    const r = owned(client, requestId);
    ensure(r.settled, 'not-finished');
    // A result is not served once its model has been blocked.
    const deployment = (await read()).deployments[r.deploymentId];
    ensure((await authorize(authorities, deployment)).verdict === 'authorized', 'not-authorised');
    return response(r);
  }
  async function cancel(requestId, { client }) {
    await permit(client, 'use');
    const r = owned(client, requestId);
    if (r.settled) return { status: r.status };
    const queue = queueOf(r.instanceId);
    const index = queue.waiting.indexOf(r);
    if (index >= 0) {
      queue.waiting.splice(index, 1);
      settle(r, 'cancelled', { error: { code: 'client' } });
      return { status: 'cancelled' };
    }
    if (!engineById.get((await read()).instances[r.instanceId].engine).capabilities.cancel)
      return { status: 'running', cancelSupported: false };
    r.abortReason ??= 'client';
    r.controller.abort();
    return { status: 'cancel-requested' };
  }

  /** What a client may use, without paths, digests or other clients' activity. */
  async function discover({ client }) {
    await permit(client, 'use');
    const state = await read();
    const found = [];
    for (const d of Object.values(state.deployments).sort((a, b) => compare(a.id, b.id))) {
      if (d.suspended || (await authorize(authorities, d)).verdict !== 'authorized') continue;
      const engine = engineById.get(d.engine);
      found.push({ id: d.id, modelId: d.modelId, revisionId: d.revisionId,
        modalities: engine.capabilities.modalities, maxBatch: Math.min(d.limits.maxBatch, engine.capabilities.maxBatch),
        parameters: engine.capabilities.parameters, simulated: engine.simulated,
        available: instancesOf(state, d.id).some((i) => SERVING.includes(i.state) && i.owner === owner) });
    }
    return found;
  }

  async function inspect({ client }) {
    await permit(client, 'inspect');
    const state = await read();
    return {
      deployments: state.deployments, instances: state.instances, routes: state.routes, events: state.events,
      metrics: Object.fromEntries([...metrics].map(([id, m]) => [id, { ...m,
        queued: queueOf(id).waiting.length, running: queueOf(id).running.size,
        meanInferenceMs: m.succeeded ? m.inferenceMs / m.succeeded : null,
        gpu: null, vramBytes: null }])),
    };
  }

  async function setRoute(name, deploymentId, { client, expected }) {
    await permit(client, 'administer');
    token(name, 'route');
    const deployment = get((await read()).deployments, deploymentId, 'unknown-deployment');
    const verdict = await authorize(authorities, deployment);
    ensure(verdict.verdict === 'authorized', 'not-authorised', verdict.verdict);
    return change((s) => {
      ensure((s.routes[name] ?? null) === expected, 'concurrent-change', 'the route moved');
      ensure(instancesOf(s, deploymentId).some((i) => SERVING.includes(i.state)), 'unavailable');
      s.routes[name] = deploymentId;
      note(s, 'route-changed', { route: name, from: expected, to: deploymentId, client });
    });
  }

  /**
   * Moves a route to another deployment, which is checked, loaded and ready first. With too little
   * capacity for both, `stopFirst` must be stated, and the service is then interrupted.
   */
  async function replace(route, deploymentId, { client, key, stopFirst = false }) {
    await permit(client, 'administer');
    const state = await read();
    const oldId = get(state.routes, route, 'unknown-route');
    ensure(oldId !== deploymentId, 'already-exists', 'already routed');
    const next = get(state.deployments, deploymentId, 'unknown-deployment');
    const verdict = await authorize(authorities, next);
    ensure(verdict.verdict === 'authorized', 'not-authorised', `${verdict.verdict}: ${verdict.reasons}`);
    await artifacts.verify(verdict.model);
    const old = () => read().then((s) => instancesOf(s, oldId).filter((i) => i.owner === owner));
    let { instance, created } = await order(deploymentId, { client, key });
    let interrupted = false;
    try {
      if (instance.state === 'waiting' && stopFirst) {
        for (const i of await old()) await drain(i.id, { client });
        interrupted = true;
        instance = await load(instance.id, next);
      }
      ensure(SERVING.includes(instance.state), 'replacement-failed', `${instance.state}: ${instance.reason}; ` +
        'the route is unchanged' + (interrupted ? ' and the previous instance was already stopped' : ''));
      await setRoute(route, deploymentId, { client, expected: oldId });
    } catch (error) {
      // Only what this order created is taken back, and never from under a route which now uses it.
      const used = await read().then((s) => Object.values(s.routes).includes(deploymentId), () => false);
      if (created && !used) await halt(instance.id).catch(() => {});
      throw error;
    }
    for (const i of await old()) await drain(i.id, { client });
    return { route, from: oldId, to: deploymentId, instanceId: instance.id, interrupted };
  }

  /** Takes no new request, lets the accepted ones finish or expire, then stops. */
  async function drain(id, { client }) {
    await permit(client, 'stop');
    await change((s) => {
      const instance = get(s.instances, id, 'unknown-instance');
      if (SERVING.includes(instance.state)) setState(s, instance, 'draining', { client });
    }).catch((error) => {
      if (error.name === 'DeploymentError' && error.code === 'unknown-instance') throw error;
      halted.add(id);
    });
    await settled(id);
    const instance = await current(id);
    // A request which outlived its deadline is still with the engine: decide now, reconcile later.
    if (queueOf(id).running.size && !FINAL.includes(instance.state)) {
      halted.add(id);
      interrupt(id, 'instance-stopping', { running: true });
      await shift(id, OPEN, 'stopping', {}, (i) => { i.stop ??= { at: now() }; }).catch(() => {});
      const engine = engineOf(instance);
      if (engine) within(() => engine.unload(id), stopTimeoutMs);
      return doubt(id, 'drain-timeout');
    }
    return halt(id);
  }

  /** After a restart. Nothing is started again; capacity is freed only with evidence of absence. */
  async function recover() {
    const state = await read();
    for (const i of Object.values(state.instances)) known.set(i.id, i);
    await together(Object.values(state.instances).map(async (i) => {
      // What a live owner is still loading is left to it.
      if (i.owner === owner || (FINAL.includes(i.state) && !i.lease) || loadingElsewhere(i)) return;
      const engine = engineOf(i);
      const external = engine && engine.capabilities.residency !== 'process-memory';
      // A model held in the memory of a process ends with it. Anything else has to be asked.
      const gone = Boolean(i.lease?.releasing) || (engine ? (external
        ? await observe(engine, i.id, stopTimeoutMs) === 'absent' : !alive(i.pid)) : false);
      if (!gone) {
        if (FINAL.includes(i.state)) return;
        if (i.stop && external) return halt(i.id);
        await change((s) => {
          const held = s.instances[i.id];
          if (held.state === 'unknown') return;
          note(s, 'recovered', { instance: i.id, from: held.state, to: 'unknown' });
          held.state = 'unknown';
        });
        return;
      }
      if (!await giveBack(i.id, 'engine-absent')) return;
      await change((s) => {
        const held = s.instances[i.id];
        if (FINAL.includes(held.state)) return;
        held.reason = 'interrupted';
        note(s, 'recovered', { instance: i.id, from: held.state, to: 'stopped', evidence: 'engine-absent' });
        held.state = 'stopped';
      });
    }));
  }

  /** A person states that an instance no longer exists, with the reason for saying so. */
  async function resolveUnknown(id, { client, evidence }) {
    await permit(client, 'administer');
    ensure(typeof evidence === 'string' && evidence.trim().length >= 8 && evidence.length <= 500, 'invalid-input',
      'evidence');
    const instance = get((await read()).instances, id, 'unknown-instance');
    ensure(instance.state === 'unknown', 'invalid-transition', instance.state);
    ensure(!pending.has(id), 'invalid-transition', 'an operation is still under way');
    // A model in the memory of a live process is not this manager's to declare gone.
    ensure(reachable(instance) || !alive(instance.pid), 'not-owner', 'its owner is still running: stop it there');
    const engine = engineOf(instance);
    // A statement cannot erase a model the engine itself still reports.
    ensure(!engine || !reachable(instance) || await observe(engine, id, stopTimeoutMs) !== 'loaded',
      'still-loaded', 'the engine reports it loaded: stop it');
    await change((s) => note(s, 'resolved', { instance: id, client, evidence }));
    if (!await giveBack(id, 'person')) return doubt(id, 'release-unconfirmed');
    return advance(id, 'stopped', { by: client });
  }

  return { createDeployment, start, stop, drain, submit, status, result, cancel, discover, inspect, setRoute,
    replace, sweep, notifyRevocation: sweep, recover, resolveUnknown };
}
