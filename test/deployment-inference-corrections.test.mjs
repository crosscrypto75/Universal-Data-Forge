// Non-regression for DOT-UFD-002 and COR-003. SIMULATED engine, authorities and stores; artifact files are real.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetResourceAuthority, cpuPngEngine, createDeploymentManager, memoryStore,
  simulatedEngine } from '../src/deployment-inference/index.mjs';
import { admin, app, gate, setup, text } from '../test-support/deployment-fixtures.mjs';

const count = async (c) => Object.keys(await c.held()).length;
const record = async (c, id) => (await c.deps.store.read()).instances[id];
const pause = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
/** A store whose writes can be cut, as a full or failing disk would. */
function breakable() {
  const inner = memoryStore();
  const store = { broken: false, read: inner.read, transaction: async (work) => {
    if (store.broken) throw Object.assign(new Error('store-full'), { code: 'store-full' });
    return inner.transaction(work);
  } };
  return store;
}

test('A013-01: a deployment cannot go below the host minimum, now or later', async () => {
  let level = 'in-process';
  const c = await setup({ minimumIsolation: () => level });
  const instance = await c.ready();
  level = 'restricted-process';
  await assert.rejects(c.deployment('two'), { code: 'isolation-unavailable' });
  await assert.rejects(c.manager.start('one', { ...admin, key: 'k1' }).then(() => c.manager.submit(
    { requestId: 'r', target: { deploymentId: 'one' }, items: [text()] }, app)), { code: 'not-authorised' });
  assert.equal((await record(c, instance.id)).state, 'stopped');
  assert.equal(await count(c), 0);
  level = 'nonsense';
  await assert.rejects(c.deployment('three'), { code: 'isolation-unavailable' });
  // Unstated by the host means restricted, not nothing.
  const plain = await setup({ minimumIsolation: undefined });
  await assert.rejects(plain.deployment('one'), { code: 'isolation-unavailable' });
});

test('B013-01: a grant arriving after the stop leaves no lease and loads nothing', async () => {
  const entered = gate();
  const resume = gate();
  const c = await setup({ stopTimeoutMs: 20 });
  const reserve = c.deps.resources.reserve;
  c.deps.resources.reserve = async (order) => { entered.open(); await resume.promise; return reserve(order); };
  await c.deployment('one');
  const launch = c.manager.start('one', { ...admin, key: 'k' });
  await entered.promise;
  const id = Object.keys((await c.deps.store.read()).instances)[0];
  assert.equal((await c.manager.stop(id, admin)).state, 'unknown');
  resume.open();
  assert.equal((await launch).state, 'stopped');
  assert.equal(await count(c), 0);
  assert.equal(c.deps.engines[0].loaded.size, 0);
  // A request still on its way to the authority after the release takes nothing.
  assert.equal((await reserve({ leaseId: id, owner: `inference:${id}`, ramBytes: 10 })).reason, 'lease-closed');
});

test('a lost grant answer keeps the lease until it is reconciled', async () => {
  const c = await setup();
  const reserve = c.deps.resources.reserve;
  c.deps.resources.reserve = async (order) => { await reserve(order); throw new Error('answer lost'); };
  await c.deployment('one');
  const instance = await c.manager.start('one', { ...admin, key: 'k' });
  assert.equal(instance.state, 'unknown');
  assert.equal(await count(c), 1);
  await c.manager.sweep();
  assert.equal((await record(c, instance.id)).state, 'stopped');
  assert.equal(await count(c), 0);
});

test('B013-02: a stop is answered at its deadline, unconfirmed and still accounted', async () => {
  const resume = gate();
  const c = await setup({ stopTimeoutMs: 20, behaviour: { unload: () => resume.promise } });
  const instance = await c.ready();
  assert.equal((await c.manager.stop(instance.id, admin)).state, 'unknown');
  assert.equal(await count(c), 1);
  resume.open();
  await pause();
  await c.manager.sweep();
  assert.equal((await record(c, instance.id)).state, 'stopped');
  assert.equal(await count(c), 0);
});

test('B013-03: the losing replacement takes back only what it created', async () => {
  const c = await setup();
  await c.ready('old');
  await c.deployment('a');
  await c.deployment('b');
  await c.manager.setRoute('live', 'old', { ...admin, expected: null });
  const both = gate();
  let loads = 0;
  c.deps.engines[0].behaviour.load = async () => { if (++loads === 2) both.open(); await both.promise; };
  const done = await Promise.allSettled(['a', 'b'].map((id) => c.manager.replace('live', id, { ...admin, key: 's' })));
  assert.deepEqual(done.map((d) => d.status).sort(), ['fulfilled', 'rejected']);
  const state = await c.deps.store.read();
  const ready = Object.values(state.instances).filter((i) => i.state === 'ready').map((i) => i.deploymentId);
  assert.deepEqual(ready, [state.routes.live]);
  assert.equal(await count(c), 1);
});

test('B013-04: draining ends with its requests deadlines, without claiming the engine is free', async () => {
  const resume = gate();
  const started = gate();
  const c = await setup({ behaviour: { infer: async () => { started.open(); await resume.promise; } } });
  const instance = await c.ready();
  const request = await c.manager.submit({ requestId: 'q', target: { deploymentId: 'one' }, items: [text()],
    timeoutMs: 25 }, app);
  await started.promise;
  const drained = await Promise.race([c.manager.drain(instance.id, admin), pause(1000)]);
  assert.equal(drained?.state, 'unknown');
  assert.equal(await count(c), 1);
  resume.open();
  await request.done;
  await pause();
  await c.manager.sweep();
  assert.equal((await record(c, instance.id)).state, 'stopped');
  assert.equal(await count(c), 0);
});

test('C013-C01: stop and revocation reach the engine without a writable store', async () => {
  for (const order of ['stop', 'revocation']) {
    const store = breakable();
    const c = await setup({ store });
    const instance = await c.ready();
    store.broken = true;
    if (order === 'revocation') c.world.models['rev-one'].restrictions = ['revoked'];
    await assert.rejects(order === 'stop' ? c.manager.stop(instance.id, admin) : c.manager.notifyRevocation(),
      { code: 'store-full' });
    assert.equal(c.deps.engines[0].loaded.size, 0, order);
    // The capacity is not returned on the strength of what could not be recorded.
    assert.equal(await count(c), 1);
    await assert.rejects(c.manager.submit({ requestId: 'r', target: { deploymentId: 'one' }, items: [text()] }, app));
    store.broken = false;
    await c.manager.sweep();
    assert.equal((await record(c, instance.id)).state, 'stopped');
    assert.equal(await count(c), 0);
  }
});

test('one stop which never answers does not hold back the others', async () => {
  const never = gate();
  const c = await setup({ stopTimeoutMs: 200 });
  const engine = c.deps.engines[0];
  await c.deployment('one', { limits: { maxInstances: 2 } });
  const first = await c.manager.start('one', { ...admin, key: 'a' });
  const second = await c.manager.start('one', { ...admin, key: 'b' });
  const unload = engine.unload;
  engine.unload = (id) => (id === first.id ? never.promise : unload(id));
  c.world.models['rev-one'].restrictions = ['revoked'];
  const sweeping = c.manager.sweep();
  await pause(60);
  assert.equal(engine.loaded.has(second.id), false);
  await sweeping;
  assert.equal((await record(c, first.id)).state, 'unknown');
  assert.equal((await record(c, second.id)).state, 'stopped');
});

test('C013-C02: a release interrupted after its receipt is completed once, by another manager', async () => {
  const store = breakable();
  const c = await setup({ store });
  const instance = await c.ready();
  const release = c.deps.resources.release;
  c.deps.resources.release = async (...args) => { const done = await release(...args); store.broken = true; return done; };
  await assert.rejects(c.manager.stop(instance.id, admin), { code: 'store-full' });
  assert.equal((await record(c, instance.id)).lease.releasing.evidence, 'engine-absent');
  store.broken = false;
  c.deps.resources.release = release;
  const next = createDeploymentManager(c.deps);
  await next.recover();
  await next.recover();
  const after = await record(c, instance.id);
  assert.deepEqual([after.state, after.lease], ['stopped', null]);
  assert.equal(await count(c), 0);
});

test('an engine of another identity is neither asked nor believed', async () => {
  const engine = simulatedEngine({ capabilities: { residency: 'server' } });
  const c = await setup({ engine });
  const instance = await c.ready();
  const other = simulatedEngine({ capabilities: { residency: 'server' } });
  other.version = '2';
  const calls = [];
  for (const name of ['status', 'unload']) {
    const original = other[name];
    other[name] = (...args) => { calls.push(name); return original(...args); };
  }
  const next = createDeploymentManager({ ...c.deps, engines: [other] });
  await next.recover();
  assert.equal((await record(c, instance.id)).state, 'unknown');
  assert.equal((await next.stop(instance.id, admin)).state, 'unknown');
  assert.deepEqual(calls, []);
  assert.equal(await count(c), 1);
});

test('a statement does not erase a model the engine still reports', async () => {
  const c = await setup({ behaviour: { stuck: true } });
  c.deps.engines[0].behaviour.status = () => 'unknown';
  const instance = await c.ready();
  await c.manager.stop(instance.id, admin);
  c.deps.engines[0].behaviour.status = undefined;
  await assert.rejects(c.manager.resolveUnknown(instance.id, { ...admin, evidence: 'looked at the host' }),
    { code: 'still-loaded' });
  assert.equal(await count(c), 1);
});

test('D013-D01: the CPU engine refuses a contradicting architecture, on selection and on load', async () => {
  const engine = cpuPngEngine();
  const declared = { framework: 'ufd-cpu-png', softwareVersion: '1', format: 'ufd-json' };
  for (const [architecture, accepted] of [[undefined, true], ['linear', true], ['resnet-18', false]])
    assert.equal(engine.supports({ declared: { ...declared, architecture } }), accepted);
  await assert.rejects(engine.load('i', [], { declared: { ...declared, architecture: 'resnet-18' } }),
    { code: 'load-failed' });
});

test('T013-02: one key, one request', async () => {
  const resources = budgetResourceAuthority({ budget: { ramBytes: 100 } });
  const order = { leaseId: 'a', owner: 'o', ramBytes: 10, identity: { engine: 'e', generation: 1 } };
  assert.equal((await resources.reserve(order)).granted, true);
  assert.equal((await resources.reserve(order)).reason, 'lease-replayed');
  for (const change of [{ ramBytes: 90 }, { identity: { engine: 'e', generation: 2 } }])
    assert.deepEqual(await resources.reserve({ ...order, ...change }), { granted: false, reason: 'lease-conflict' });
  assert.equal((await resources.held()).a.ramBytes, 10);
});

const first = async (c) => Object.keys((await c.deps.store.read()).instances)[0];
const slowLoad = (residency) => {
  const entered = gate();
  const resume = gate();
  const engine = simulatedEngine({ capabilities: { residency },
    behaviour: { load: async () => { entered.open(); await resume.promise; } } });
  return { engine, entered, resume };
};

test('review: another manager stopping or recovering during a load leaves no unaccounted model', async () => {
  for (const order of ['stop', 'recover']) {
    const { engine, entered, resume } = slowLoad('server');
    const c = await setup({ engine });
    await c.deployment('one');
    const launch = c.manager.start('one', { ...admin, key: 'k' });
    await entered.promise;
    const id = await first(c);
    const other = createDeploymentManager(c.deps);
    if (order === 'stop') await other.stop(id, admin); else await other.recover();
    assert.equal(await count(c), 1, order);
    resume.open();
    await launch;
    assert.equal(engine.loaded.size, order === 'stop' ? 0 : 1, order);
    assert.equal(await count(c), engine.loaded.size, order);
  }
});

test('review: a store write which never answers does not hold back a stop or a revocation', async () => {
  for (const order of ['stop', 'revocation']) {
    const inner = memoryStore();
    let hang = false;
    const store = { read: inner.read, transaction: (work) => (hang ? new Promise(() => {}) : inner.transaction(work)) };
    const c = await setup({ store, stopTimeoutMs: 20 });
    const instance = await c.ready();
    hang = true;
    if (order === 'revocation') c.world.models['rev-one'].restrictions = ['revoked'];
    await assert.rejects(order === 'stop' ? c.manager.stop(instance.id, admin) : c.manager.notifyRevocation(),
      { code: 'store-unresponsive' });
    assert.equal(c.deps.engines[0].loaded.size, 0, order);
    assert.equal(await count(c), 1);
  }
});

test('review: a fallback, a queued request and a sweep all obey the host minimum', async () => {
  let level = 'in-process';
  const strong = simulatedEngine({ id: 'strong', isolation: 'sandbox' });
  const weak = simulatedEngine({ id: 'weak' });
  const c = await setup({ minimumIsolation: () => level, engine: weak });
  await c.deployment('spare');
  await c.manager.start('spare', { ...admin, key: 'k' });
  await c.deployment('main', { fallback: 'spare' });
  level = 'sandbox';
  await assert.rejects(c.manager.submit({ requestId: 'r', target: { deploymentId: 'main' }, items: [text()] }, app));

  const started = gate();
  const resume = gate();
  level = 'in-process';
  const d = await setup({ minimumIsolation: () => level,
    behaviour: { infer: async () => { started.open(); await resume.promise; } } });
  await d.ready();
  const ask = (requestId) => d.manager.submit(
    { requestId, target: { deploymentId: 'one' }, items: [text()] }, app);
  const running = await ask('a');
  await started.promise;
  const queued = await ask('b');
  level = 'sandbox';
  resume.open();
  assert.equal((await running.done).status, 'discarded');
  assert.notEqual((await queued.done).status, 'succeeded');

  level = 'in-process';
  const e = await setup({ minimumIsolation: () => level });
  await e.ready();
  level = undefined;
  await e.manager.sweep();
  assert.equal(e.deps.engines[0].loaded.size, 0);
  assert.equal(await count(e), 0);
  assert.equal(strong.loaded.size, 0);
});

test('review: a load under way does not lift a suspension which came after it', async () => {
  const c = await setup();
  await c.deployment('one', { loadOnDemand: true });
  const check = c.deps.provenance.check;
  const held = gate();
  const resume = gate();
  let calls = 0;
  c.deps.provenance.check = async (...args) => {
    if (++calls === 2) { held.open(); await resume.promise; }
    return check(...args);
  };
  const launch = c.manager.start('one', { ...admin, key: 'k' });
  await held.promise;
  c.world.down.rights = true;
  const sweeping = c.manager.sweep();
  await pause();
  c.world.down.rights = false;
  resume.open();
  await Promise.all([launch, sweeping]);
  assert.notEqual((await c.deps.store.read()).deployments.one.suspended, null);
  await assert.rejects(c.manager.submit({ requestId: 'r', target: { deploymentId: 'one' }, items: [text()] }, app),
    { code: 'suspended' });
});

test('review: a stop left unconfirmed is asked again, and one overtaken by a failed write still wins', async () => {
  let failures = 1;
  const c = await setup({ stopTimeoutMs: 20,
    behaviour: { unload: () => (failures-- > 0 ? new Promise(() => {}) : undefined) } });
  const instance = await c.ready();
  assert.equal((await c.manager.stop(instance.id, admin)).state, 'unknown');
  await c.manager.sweep();
  assert.equal((await record(c, instance.id)).state, 'stopped');
  assert.equal(await count(c), 0);

  const { engine, entered, resume } = slowLoad('process-memory');
  const store = breakable();
  const d = await setup({ engine, store, stopTimeoutMs: 20 });
  await d.deployment('one');
  const launch = d.manager.start('one', { ...admin, key: 'k' });
  await entered.promise;
  store.broken = true;
  await assert.rejects(d.manager.stop(await first(d), admin), { code: 'store-full' });
  store.broken = false;
  resume.open();
  assert.notEqual((await launch).state, 'ready');
  assert.equal(engine.loaded.size, 0);
  assert.equal(await count(d), 0);
});

test('review: a stop overtaken by a load still stops', async () => {
  const c = await setup({ budget: { ramBytes: 5 } });
  await c.deployment('one');
  const waiting = await c.manager.start('one', { ...admin, key: 'k' });
  assert.equal(waiting.state, 'waiting');
  c.deps.resources.reserve = async () => ({ granted: true });
  c.deps.resources.confirm = async () => true;
  const read = c.deps.store.read;
  const slow = gate();
  let once = true;
  c.deps.store.read = async () => {
    const state = await read();
    if (once) { once = false; await slow.promise; }
    return state;
  };
  const stopping = c.manager.stop(waiting.id, admin);
  await pause();
  await c.manager.sweep();
  slow.open();
  assert.equal((await stopping).state, 'stopped');
  assert.equal(c.deps.engines[0].loaded.size, 0);
});

test('a reconciliation by another manager never reactivates an instance', async () => {
  for (const residency of ['process-memory', 'server']) {
    const c = await setup({ engine: simulatedEngine({ capabilities: { residency } }) });
    const instance = await c.ready();
    await createDeploymentManager(c.deps).recover();
    await c.manager.sweep();
    assert.equal((await record(c, instance.id)).state, 'unknown', residency);
    await assert.rejects(c.ask({ deploymentId: 'one' }), { code: 'unavailable' });
    assert.equal((await c.manager.stop(instance.id, admin)).state, 'stopped');
    assert.equal(c.deps.engines[0].loaded.size, 0);
    assert.equal(await count(c), 0);
  }
});

test('cycle 3: another manager cannot declare gone what a live owner holds in memory', async () => {
  const c = await setup();
  const instance = await c.ready();
  const other = createDeploymentManager(c.deps);
  await other.recover();
  await assert.rejects(other.resolveUnknown(instance.id, { ...admin, evidence: 'looked at the host' }),
    { code: 'not-owner' });
  assert.equal(await count(c), 1);
});

const ask = (c, requestId) => c.manager.submit(
  { requestId, target: { deploymentId: 'one' }, items: [text()] }, app);

test('cycle 3: no inference without capacity confirmed at the time, and the model is taken out', async () => {
  // Released behind the manager's back, then half released by another: the record still looks fine.
  for (const how of ['authority', 'receipt']) {
    const c = await setup();
    const instance = await c.ready();
    if (how === 'authority') await c.deps.resources.release(instance.id, `inference:${instance.id}`);
    else await c.deps.store.transaction((s) => {
      s.instances[instance.id].lease.releasing = { evidence: 'person' };
    });
    await assert.rejects(ask(c, how), { code: 'unavailable' });
    await c.manager.sweep();
    assert.equal((await record(c, instance.id)).state, 'stopped', how);
    assert.equal(c.deps.engines[0].loaded.size, 0);
    assert.equal(await count(c), 0);
  }
});

test('cycle 3: a record closed by another while loaded here is unloaded by the owner', async () => {
  const c = await setup();
  const instance = await c.ready();
  await c.deps.resources.release(instance.id, `inference:${instance.id}`);
  await c.deps.store.transaction((s) => Object.assign(s.instances[instance.id], { state: 'stopped', lease: null }));
  await assert.rejects(ask(c, 'r'), { code: 'unavailable' });
  await c.manager.sweep();
  assert.equal(c.deps.engines[0].loaded.size, 0);
});

test('cycle 3: an authority which does not answer refuses requests without losing the instance', async () => {
  const c = await setup({ stopTimeoutMs: 20 });
  const instance = await c.ready();
  const confirm = c.deps.resources.confirm;
  c.deps.resources.confirm = () => new Promise(() => {});
  await assert.rejects(ask(c, 'a'), { code: 'unavailable' });
  await c.manager.sweep();
  assert.equal((await record(c, instance.id)).state, 'ready');
  c.deps.resources.confirm = confirm;
  assert.equal((await (await ask(c, 'b')).done).status, 'succeeded');
});

test('cycle 3: capacity lost during an inference discards its result', async () => {
  const started = gate();
  const resume = gate();
  const c = await setup({ behaviour: { infer: async () => { started.open(); await resume.promise; } } });
  const instance = await c.ready();
  const request = await ask(c, 'a');
  await started.promise;
  await c.deps.resources.release(instance.id, `inference:${instance.id}`);
  resume.open();
  assert.equal((await request.done).status, 'discarded');
});
