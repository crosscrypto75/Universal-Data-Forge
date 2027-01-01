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
