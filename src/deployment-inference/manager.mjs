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
  stopTimeoutMs = 30_000 }) {
  ensure(store && registry?.describe && artifacts?.load && resources?.reserve && engines?.length, 'invalid-input');
  const owner = randomUUID();
  const engineById = new Map(engines.map((e) => [e.id, e]));
  const loading = new Map();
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
  const read = async () => empty(await store.read());
  const get = (map, id, code) => {
    ensure(typeof id === 'string' && Object.hasOwn(map, id), code, String(id));
    return map[id];
  };
  const reachable = (i) => i.owner === owner ||
    engineById.get(i.engine)?.capabilities.residency !== 'process-memory';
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
    const needed = ISOLATION.indexOf(config.isolation);
    // A stated preference is the only candidate: nothing is substituted for it.
    const candidates = [...engineById.values()].filter((e) => !config.engine || e.id === config.engine)
      .filter((e) => e.supports(model))
      .sort((a, b) => compare(a.id, b.id));
    ensure(candidates.length, 'incompatible-engine');
    // No engine here uses an accelerator.
    ensure(!model.declared.hardware?.minVramBytes || candidates.some((e) => e.capabilities.devices.includes('gpu')),
      'incompatible-hardware');
    const isolated = candidates.filter((e) => ISOLATION.indexOf(e.capabilities.isolation) >= needed);
    ensure(isolated.length, 'isolation-unavailable', config.isolation);
    return isolated[0];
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
  });

  /** `key` makes a repeated order harmless: it returns the instance already created for it. */
  async function start(deploymentId, { client, key }) {
    await permit(client, 'load');
    token(key, 'key');
    const id = `inst-${digest([deploymentId, key]).slice(0, 24)}`;
    const claim = await change((s) => {
      const deployment = get(s.deployments, deploymentId, 'unknown-deployment');
      if (s.instances[id]) return { existing: structuredClone(s.instances[id]) };
      ensure(instancesOf(s, deploymentId).length < deployment.limits.maxInstances, 'instance-limit');
      s.instances[id] = { id, deploymentId, state: 'requested', engine: deployment.engine,
        revisionId: deployment.revisionId, owner, pid: process.pid, lease: null, startedBy: client, reason: null };
      note(s, 'instance-requested', { instance: id, client });
      return { deployment: structuredClone(deployment) };
    });
    return claim.existing ?? load(id, claim.deployment);
  }

  async function load(id, deployment) {
    const engine = engineById.get(deployment.engine);
    const fail = (error, to = 'failed') => advance(id, to, { reason: error.code ?? 'load-failed' },
      (i) => { i.reason = error.message; });
    await advance(id, 'validating');
    const verdict = await authorize(authorities, deployment);
    if (verdict.verdict !== 'authorized') {
      await advance(id, 'blocked', { verdict: verdict.verdict }, (i) => { i.reason = verdict.reasons.join(', '); });
      return halt(id);
    }
    if (!engine?.supports(verdict.model)) return fail({ code: 'incompatible-engine', message: 'engine' });
    const needed = verdict.model.declared.hardware?.minRamBytes;
    const estimate = engine.estimate({ model: verdict.model, concurrency: deployment.limits.maxConcurrent });
    const ramBytes = estimate.ramBytes === null ? null : Math.max(estimate.ramBytes, needed ?? 0);
    // The intent carries the lease id before it is taken, so a crash cannot orphan it unnoticed.
    await change((s) => { s.instances[id].lease = { id, ramBytes, basis: estimate.basis }; });
    const order = { leaseId: id, owner: `inference:${id}`, ramBytes };
    let grant = await resources.reserve(order);
    for (const idleId of grant.granted ? [] : await evictable(deployment)) {
      await change((s) => note(s, 'eviction', { instance: idleId, for: id }));
      await halt(idleId);
      grant = await resources.reserve(order);
      if (grant.granted) break;
    }
    if (!grant.granted)
      return advance(id, 'waiting', { reason: grant.reason }, (i) => { i.lease = null; i.reason = grant.reason; });
    await advance(id, 'loading');
    const began = clock();
    // A stop ordered meanwhile waits for this, so that nothing is loaded after its own unload.
    let loaded;
    loading.set(id, new Promise((resolve) => { loaded = resolve; }));
    const finished = () => { loaded(); loading.delete(id); };
    try {
      const files = await artifacts.load(verdict.model, engine.capabilities.maxModelBytes);
      await engine.load(id, files, verdict.model);
    } catch (error) {
      finished();
      const current = (await read()).instances[id];
      if (current.state !== 'loading') return halting.get(id) ?? current;
      if (error.unknown) return fail(error, 'unknown');
      await engine.unload(id).catch(() => {});
      // Capacity is given back only once the engine confirms it holds nothing.
      if (await engine.status(id).catch(() => 'unknown') !== 'absent') return fail(error, 'unknown');
      await release(id);
      return fail(error);
    }
    finished();
    const current = (await read()).instances[id];
    if (current.state !== 'loading') return halting.get(id) ?? current;
    // Checked again before the model is offered: it may have been revoked while loading.
    const after = await authorize(authorities, deployment);
    if (after.verdict !== 'authorized') {
      await advance(id, 'blocked', { verdict: after.verdict }, (i) => { i.reason = after.reasons.join(', '); });
      return halt(id);
    }
    measure(id).loadMs = clock() - began;
    // A person's order that passed every check is what lifts a suspension.
    await change((s) => { s.deployments[deployment.id].suspended = null; });
    return advance(id, 'ready', {}, (i) => { i.reason = null; });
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

  async function release(id) {
    await resources.release(id, `inference:${id}`);
    await change((s) => { s.instances[id].lease = null; });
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

  async function shutDown(id) {
    const state = await read();
    const instance = get(state.instances, id, 'unknown-instance');
    if (FINAL.includes(instance.state)) return instance;
    ensure(reachable(instance), 'not-owner', 'held by another manager: recover() once it has ended');
    const engine = engineById.get(instance.engine);
    // Nothing has been handed to the engine before loading.
    if (['requested', 'validating', 'waiting'].includes(instance.state)) return advance(id, 'stopped');
    if (instance.state !== 'stopping') await advance(id, 'stopping');
    interrupt(id, 'instance-stopping', { running: true });
    let timer;
    const released = await Promise.race([
      Promise.all([loading.get(id), ...[...queueOf(id).running].map((r) => r.done)]).then(() => true),
      new Promise((resolve) => { timer = setTimeout(resolve, stopTimeoutMs, false); }),
    ]);
    clearTimeout(timer);
    // An engine that does not hand back control keeps its capacity.
    if (!released) return advance(id, 'unknown', { reason: 'stop-timeout' });
    try { await engine.unload(id); } catch { /* the status below decides */ }
    const observed = await engine.status(id).catch(() => 'unknown');
    if (observed !== 'absent') {
      // A stop asked for is not a stop done.
      if (observed === 'unknown') return advance(id, 'unknown', { reason: 'stop-unconfirmed' });
      return (await read()).instances[id];
    }
    await release(id);
    return advance(id, 'stopped');
  }

  async function stop(id, { client }) {
    await permit(client, 'stop');
    return halt(id);
  }

  /** Cuts service as soon as a deployment is no longer authorised. */
  async function block(deployment, verdict) {
    const ids = await change((s) => {
      s.deployments[deployment.id].suspended = { verdict: verdict.verdict, reasons: verdict.reasons, at: now() };
      const affected = instancesOf(s, deployment.id).filter((i) => reachable(i) && !['blocked', 'stopping'].includes(i.state));
      for (const instance of affected) {
        instance.reason = verdict.reasons.join(', ');
        setState(s, instance, 'blocked', { verdict: verdict.verdict });
      }
      note(s, 'authorization-lost', { deployment: deployment.id, verdict: verdict.verdict, reasons: verdict.reasons });
      return instancesOf(s, deployment.id).filter((i) => reachable(i) && i.state === 'blocked').map((i) => i.id);
    });
    for (const id of ids) {
      const drains = deployment.onRevocation === 'drain';
      interrupt(id, verdict.verdict, { running: !drains });
      // Draining is bounded by the timeouts of the accepted requests.
      if (drains) await Promise.all([...queueOf(id).running].map((r) => r.done));
      await halt(id);
    }
  }

  /** Call periodically and on every revocation event. The time between calls is the residual window. */
  async function sweep() {
    const state = await read();
    for (const deployment of Object.values(state.deployments)) {
      const live = instancesOf(state, deployment.id).filter((i) => i.owner === owner);
      let verdict = await authorize(authorities, deployment);
      if (verdict.verdict === 'authorized') {
        try { await artifacts.verify(verdict.model); } catch { verdict = { verdict: 'denied', reasons: ['integrity'] }; }
      }
      if (verdict.verdict !== 'authorized') {
        if (live.length || !deployment.suspended) await block(deployment, verdict);
      }
      else for (const i of live) {
        if (i.state === 'waiting') await load(i.id, deployment);
        else if (i.state === 'unknown') {
          if (await engineById.get(i.engine).status(i.id).catch(() => 'unknown') === 'absent') await halt(i.id);
        }
        else if (i.state === 'blocked' || i.state === 'stopping') await halt(i.id);
        else if (SERVING.includes(i.state) && !await engineById.get(i.engine).health(i.id)) {
          await advance(i.id, 'unknown', { reason: 'health-check' });
          interrupt(i.id, 'engine-unhealthy', { running: true });
        }
      }
    }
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
    const ready = instancesOf(state, deployment.id).filter((i) => SERVING.includes(i.state) && i.owner === owner)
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
    if (verdict.verdict !== 'authorized') {
      const cut = block(deployment, verdict);
      // A new request is refused at once, even while accepted ones are still draining.
      if (deployment.onRevocation === 'abort') await cut;
      else cut.catch(() => {});
      // Never a way around a refusal.
      ensure(false, 'not-authorised', `${verdict.verdict}: ${verdict.reasons}`);
    }
    ensure(!deployment.suspended, 'suspended', deployment.suspended?.verdict);
    if (!instance && deployment.loadOnDemand && !instancesOf(state, deployment.id).length) {
      const started = await load(await claimOnDemand(deployment, client), deployment);
      if (SERVING.includes(started.state)) instance = started;
    }
    if ((!instance || !SERVING.includes(instance.state)) && deployment.fallback) {
      const other = await chooseTarget(await read(), { deploymentId: deployment.fallback });
      const second = await authorize(authorities, other.deployment);
      ensure(second.verdict === 'authorized' && !other.deployment.suspended && other.instance, 'unavailable',
        'the fallback is not authorised or not ready');
      fallback = { from: deployment.id, reason: 'no-instance-available' };
      await change((s) => note(s, 'fallback', { from: deployment.id, to: other.deployment.id, client }));
      ({ deployment, instance } = other);
      verdict = second;
    }
    ensure(instance && SERVING.includes(instance.state) && instance.owner === owner, 'unavailable');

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
    request.timer = setTimeout(() => {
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
      s.instances[id] = { id, deploymentId: deployment.id, state: 'requested', engine: deployment.engine,
        revisionId: deployment.revisionId, owner, pid: process.pid, lease: null, startedBy: client, reason: null };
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
    const before = await authorize(authorities, deployment);
    if (before.verdict !== 'authorized') {
      settle(request, 'cancelled', { error: { code: before.verdict } });
      // Not awaited: stopping waits for the running requests, this one included.
      block(deployment, before).catch(() => {});
      return;
    }
    // It may have been stopped between acceptance and execution.
    const current = (await read()).instances[instance.id].state;
    if (![...SERVING, 'draining'].includes(current))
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
    const after = await authorize(authorities, deployment);
    if (after.verdict !== 'authorized') {
      settle(request, 'discarded', { error: { code: after.verdict } });
      block(deployment, after).catch(() => {});
      return;
    }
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
    let instance = await start(deploymentId, { client, key });
    let interrupted = false;
    if (instance.state === 'waiting' && stopFirst) {
      for (const i of await old()) await drain(i.id, { client });
      interrupted = true;
      instance = await load(instance.id, next);
    }
    if (!SERVING.includes(instance.state)) {
      if (!FINAL.includes(instance.state)) await halt(instance.id);
      ensure(false, 'replacement-failed', `${instance.state}: ${instance.reason}; the route is unchanged` +
        (interrupted ? ' and the previous instance was already stopped' : ''));
    }
    await setRoute(route, deploymentId, { client, expected: oldId });
    for (const i of await old()) await drain(i.id, { client });
    return { route, from: oldId, to: deploymentId, instanceId: instance.id, interrupted };
  }

  /** Takes no new request, lets the accepted ones finish, then stops. */
  async function drain(id, { client }) {
    await permit(client, 'stop');
    await change((s) => {
      const instance = get(s.instances, id, 'unknown-instance');
      if (SERVING.includes(instance.state)) setState(s, instance, 'draining', { client });
    });
    const queue = queueOf(id);
    while (queue.waiting.length || queue.running.size)
      await Promise.all([...queue.running, ...queue.waiting].map((r) => r.done));
    return halt(id);
  }

  /** After a restart. Nothing is started again; capacity is freed only with evidence of absence. */
  async function recover() {
    const state = await read();
    for (const i of Object.values(state.instances)) {
      if (FINAL.includes(i.state) || i.owner === owner) continue;
      const engine = engineById.get(i.engine);
      // A model held in the memory of a process ends with it. Anything else has to be asked.
      const gone = engine?.capabilities.residency === 'process-memory'
        ? !alive(i.pid)
        : await engine?.status(i.id).catch(() => 'unknown') === 'absent';
      if (gone) {
        await resources.release(i.id, `inference:${i.id}`);
        await change((s) => {
          const current = s.instances[i.id];
          current.lease = null;
          current.reason = 'interrupted';
          const from = current.state;
          current.state = 'stopped';
          note(s, 'recovered', { instance: i.id, from, to: 'stopped', evidence: 'engine-absent' });
        });
      } else if (i.state !== 'unknown') await change((s) => {
        const current = s.instances[i.id];
        const from = current.state;
        current.state = 'unknown';
        note(s, 'recovered', { instance: i.id, from, to: 'unknown' });
      });
    }
  }

  /** A person states that an instance no longer exists, with the reason for saying so. */
  async function resolveUnknown(id, { client, evidence }) {
    await permit(client, 'administer');
    ensure(typeof evidence === 'string' && evidence.trim().length >= 8 && evidence.length <= 500, 'invalid-input',
      'evidence');
    await change((s) => {
      const instance = get(s.instances, id, 'unknown-instance');
      ensure(instance.state === 'unknown', 'invalid-transition', instance.state);
      note(s, 'resolved', { instance: id, client, evidence });
    });
    await release(id);
    return advance(id, 'stopped', { by: client });
  }

  return { createDeployment, start, stop, drain, submit, status, result, cancel, discover, inspect, setRoute,
    replace, sweep, notifyRevocation: sweep, recover, resolveUnknown };
}
