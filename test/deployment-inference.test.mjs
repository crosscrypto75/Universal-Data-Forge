import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { budgetResourceAuthority, createDeploymentManager, fileStore, memoryStore,
  simulatedEngine } from '../src/deployment-inference/index.mjs';
import { admin, app, gate, setup, text } from '../test-support/deployment-fixtures.mjs';

const refused = (code) => (error) => error.code === code;
const tick = () => new Promise((ok) => setTimeout(ok, 20));
const start = (c, id, key = 'k1') => c.manager.start(id, { ...admin, key });

test('an authorised deployment loads, serves and releases', async () => {
  const c = await setup();
  const instance = await c.ready();
  assert.equal(instance.state, 'ready');
  assert.deepEqual(Object.keys(await c.held()), [instance.id]);
  const answer = await c.ask({ deploymentId: 'one' });
  assert.equal(answer.status, 'succeeded');
  assert.equal(answer.revisionId, 'rev-one');
  assert.equal(answer.instanceId, instance.id);
  assert.equal(answer.results[0].kind, 'embedding');
  assert.equal(answer.trace.simulated, true);
  assert.equal((await c.manager.stop(instance.id, admin)).state, 'stopped');
  assert.deepEqual(await c.held(), {});
});

test('anything not positively authorised is refused', async () => {
  const cases = [
    [{ approval: 'pending' }, /awaiting-reevaluation/], [{ approval: 'rejected' }, /denied/],
    [{ restrictions: ['revoked'] }, /revoked/], [{ restrictions: ['ancestor-revoked'] }, /ancestor-blocked/],
    [{ restrictions: ['archived'] }, /denied/], [{ rights: 'unknown' }, /rights-unknown/],
    [{ rights: 'denied' }, /rights-denied/],
  ];
  for (const [extra, reason] of cases) {
    const c = await setup();
    await c.model('m', extra);
    await assert.rejects(c.deployment('d', { revisionId: 'm' }), reason);
  }
  const c = await setup();
  c.world.provenance = 'invalid-signature';
  await assert.rejects(c.deployment('d'), /provenance-invalid-signature/);
  c.world.provenance = 'verified';
  await assert.rejects(c.manager.createDeployment({ id: 'x', modelId: 'plants', revisionId: 'nope' }, admin), /denied/);
});

test('without a rights authority or provenance check nothing is deployed', async () => {
  const c = await setup();
  await c.model('m');
  const { rights, provenance, ...deps } = c.deps;
  const manager = createDeploymentManager(deps);
  await assert.rejects(manager.createDeployment({ id: 'd', modelId: 'plants', revisionId: 'm',
    isolation: 'in-process' }, admin), /rights-unknown/);
});

test('missing, modified, linked or out of root artifacts block loading and give the capacity back', async () => {
  const damage = [
    (c) => writeFile(join(c.root, 'rev-one', 'weights.bin'), 'other'),
    (c) => { c.world.models['rev-one'].artifacts[0].path = 'absent.bin'; },
    (c) => { c.world.models['rev-one'].artifacts[0].path = '../weights.bin'; },
    async (c) => {
      await symlink(join(c.root, 'rev-one'), join(c.root, 'link'), 'junction');
      c.world.models['rev-one'].artifacts[0].path = 'link/weights.bin';
    },
  ];
  for (const break_ of damage) {
    const c = await setup();
    await c.deployment('one');
    await break_(c);
    const instance = await start(c, 'one');
    assert.equal(instance.state, 'failed', instance.reason);
    assert.deepEqual(await c.held(), {});
  }
});

test('engine, format and isolation must be compatible, with no substitution', async () => {
  const c = await setup();
  await c.model('m', { declared: { format: 'gguf' } });
  await assert.rejects(c.deployment('d', { revisionId: 'm' }), refused('incompatible-engine'));
  await assert.rejects(c.deployment('e', { engine: 'other' }), refused('incompatible-engine'));
  await assert.rejects(c.deployment('f', { isolation: 'sandbox' }), refused('isolation-unavailable'));
});

test('applications cannot administer, and cannot see each other', async () => {
  const c = await setup();
  const instance = await c.ready();
  await assert.rejects(c.manager.stop(instance.id, app), refused('not-authorised'));
  await assert.rejects(c.manager.start('one', { ...app, key: 'z' }), refused('not-authorised'));
  await assert.rejects(c.manager.inspect(app), refused('not-authorised'));
  await assert.rejects(c.manager.discover({ client: 'stranger' }), refused('not-authorised'));
  await c.ask({ deploymentId: 'one' }, { requestId: 'r1' });
  await assert.rejects(c.manager.result('r1', { client: 'other' }), refused('unknown-request'));
  assert.equal((await c.manager.result('r1', app)).status, 'succeeded');
  const [found] = await c.manager.discover(app);
  assert.deepEqual([found.id, found.available, found.simulated], ['one', true, true]);
  assert.doesNotMatch(JSON.stringify(found), /weights|sha256/);
});

test('load failure releases only when the engine confirms it holds nothing', async () => {
  const failing = { load: async () => { throw Error('boom'); } };
  const c = await setup({ behaviour: failing });
  await c.deployment('one');
  assert.equal((await start(c, 'one')).state, 'failed');
  assert.deepEqual(await c.held(), {});
  const d = await setup({ behaviour: { ...failing, status: () => 'unknown' } });
  await d.deployment('one');
  assert.equal((await start(d, 'one')).state, 'unknown');
  assert.equal(Object.keys(await d.held()).length, 1);
});

test('several instances and models share one budget atomically', async () => {
  const c = await setup({ budget: { ramBytes: 25 } });
  await c.deployment('one', { limits: { maxInstances: 3 } });
  await c.deployment('two');
  const all = await Promise.all([start(c, 'one', 'a'), start(c, 'one', 'b'), start(c, 'two', 'a')]);
  assert.deepEqual(all.map((i) => i.state).sort(), ['ready', 'ready', 'waiting']);
  assert.equal(Object.keys(await c.held()).length, 2);
});

test('the budget is shared with whoever else reserves through the same authority', async () => {
  const resources = budgetResourceAuthority({ budget: { ramBytes: 15 } });
  await resources.reserve({ leaseId: 'training-1', owner: 'training', ramBytes: 10 });
  const c = await setup({ resources });
  await c.deployment('one');
  assert.equal((await start(c, 'one')).state, 'waiting');
  await assert.rejects(resources.release('training-1', 'someone-else'), refused('not-authorised'));
  await resources.release('training-1', 'training');
  await c.manager.sweep();
  assert.equal((await c.manager.inspect(admin)).instances[Object.keys(await c.held())[0]].state, 'ready');
});

test('unknown figures are not treated as zero', async () => {
  const c = await setup({ budget: {} });
  await c.deployment('one');
  assert.equal((await start(c, 'one')).reason, 'unknown-capacity');
  const authority = budgetResourceAuthority({ budget: { ramBytes: 10 } });
  assert.equal((await authority.reserve({ leaseId: 'a', owner: 'o', ramBytes: null })).reason, 'unknown-requirement');
  assert.equal((await authority.reserve({ leaseId: 'b', owner: 'o', ramBytes: 1, device: 'gpu0' })).reason,
    'unknown-accelerator');
});

test('a repeated order starts once; a second order respects the instance limit', async () => {
  const c = await setup();
  await c.deployment('one');
  const [a, b] = await Promise.all([start(c, 'one'), start(c, 'one')]);
  assert.equal(a.id, b.id);
  await assert.rejects(start(c, 'one', 'k2'), refused('instance-limit'));
});

test('a stop that the engine does not confirm keeps the reservation', async () => {
  const behaviour = { stuck: true };
  const c = await setup({ behaviour });
  const instance = await c.ready();
  assert.equal((await c.manager.stop(instance.id, admin)).state, 'stopping');
  assert.equal(Object.keys(await c.held()).length, 1);
  behaviour.stuck = false;
  assert.equal((await c.manager.stop(instance.id, admin)).state, 'stopped');
  assert.deepEqual(await c.held(), {});
});

test('a stop ordered during loading leaves nothing loaded', async () => {
  const slow = gate();
  const c = await setup({ behaviour: { load: () => slow.promise } });
  await c.deployment('one');
  const starting = start(c, 'one');
  await tick();
  const [id] = Object.keys(await c.held());
  const stopping = c.manager.stop(id, admin);
  await tick();
  slow.open();
  await Promise.all([starting, stopping]);
  assert.equal((await c.manager.inspect(admin)).instances[id].state, 'stopped');
  assert.equal(c.deps.engines[0].loaded.size, 0);
  assert.deepEqual(await c.held(), {});
});

test('a request that never ends leaves the instance unknown, not stopped', async () => {
  const c = await setup({ behaviour: { infer: () => new Promise(() => {}) }, stopTimeoutMs: 30 });
  const instance = await c.ready();
  c.manager.submit({ requestId: 'r', target: { deploymentId: 'one' }, items: [text()], timeoutMs: 500 }, app);
  await tick();
  assert.equal((await c.manager.stop(instance.id, admin)).state, 'unknown');
  assert.equal(Object.keys(await c.held()).length, 1);
});

test('batches, invalid inputs and unsupported parameters', async () => {
  const c = await setup();
  await c.ready();
  const target = { deploymentId: 'one' };
  const answer = await c.ask(target, { items: [text('a'), text('b')], parameters: { seed: 3 } });
  assert.deepEqual(answer.results.map((r) => r.seed), [3, 3]);
  await assert.rejects(c.ask(target, { items: [] }), refused('invalid-input'));
  await assert.rejects(c.ask(target, { items: [{ type: 'image/png', data: 'x' }] }), refused('invalid-input'));
  await assert.rejects(c.ask(target, { items: [text('x'.repeat(2000))] }), refused('input-too-large'));
  await assert.rejects(c.ask(target, { items: Array(9).fill(text()) }), refused('input-too-large'));
  await assert.rejects(c.ask(target, { parameters: { temperature: 1 } }), refused('unknown-field'));
  await assert.rejects(c.ask(target, { items: [{ ...text(), path: 'C:/secret' }] }), refused('unknown-field'));
  await assert.rejects(c.ask(target, { timeoutMs: 10 ** 9 }), refused('invalid-input'));
});

test('bounded queue, priorities, cancellation and expiry', async () => {
  const hold = gate();
  const c = await setup({ behaviour: { infer: () => hold.promise } });
  await c.ready('one', { limits: { maxQueue: 2, maxPerClient: 3 } });
  const send = (requestId, extra = {}, who = app) => c.manager.submit(
    { requestId, target: { deploymentId: 'one' }, items: [text()], ...extra }, who);
  const running = await send('a');
  await tick();
  const low = await send('b');
  const urgent = await send('c', { priority: 5 });
  await assert.rejects(send('d'), /per client/);
  await assert.rejects(send('e', {}, { client: 'other' }), /queue/);
  await assert.rejects(send('a'), refused('duplicate-request'));
  assert.equal((await c.manager.status('b', app)).status, 'queued');
  assert.equal((await c.manager.cancel('b', app)).status, 'cancelled');
  // A running request is not called cancelled while the engine still works on it.
  assert.equal((await c.manager.cancel('a', app)).status, 'cancel-requested');
  assert.equal((await c.manager.status('a', app)).status, 'cancel-requested');
  hold.open();
  assert.equal((await running.done).status, 'cancelled');
  assert.equal((await low.done).status, 'cancelled');
  assert.equal((await urgent.done).status, 'succeeded');

  const slow = gate();
  const d = await setup({ behaviour: { infer: () => slow.promise } });
  await d.ready();
  const first = await d.manager.submit({ requestId: 'a', target: { deploymentId: 'one' }, items: [text()] }, app);
  const second = await d.manager.submit({ requestId: 'b', target: { deploymentId: 'one' }, items: [text()],
    timeoutMs: 10 }, app);
  assert.equal((await second.done).status, 'expired');
  slow.open();
  assert.equal((await first.done).status, 'succeeded');
});

test('an engine error is reported as a code, without its message', async () => {
  const c = await setup({ behaviour: { infer: async () => { throw Error('private input: secret'); } } });
  await c.ready();
  const answer = await c.ask({ deploymentId: 'one' });
  assert.equal(answer.status, 'failed');
  assert.doesNotMatch(JSON.stringify([answer, await c.manager.inspect(admin)]), /secret/);
});

test('revocation cuts running and new requests, stops the instance and releases it', async () => {
  for (const [restriction, verdict] of [['revoked', 'revoked'], ['ancestor-revoked', 'ancestor-blocked']]) {
    const hold = gate();
    const c = await setup({ behaviour: { infer: (signal) => Promise.race([hold.promise,
      new Promise((ok) => signal.addEventListener('abort', ok))]) } });
    const instance = await c.ready();
    const running = await c.manager.submit({ requestId: 'r', target: { deploymentId: 'one' }, items: [text()] }, app);
    await tick();
    c.world.models['rev-one'].restrictions = [restriction];
    await c.manager.notifyRevocation();
    const answer = await running.done;
    assert.notEqual(answer.status, 'succeeded');
    assert.equal(answer.results, undefined);
    await assert.rejects(c.ask({ deploymentId: 'one' }), new RegExp(verdict));
    const state = await c.manager.inspect(admin);
    assert.equal(state.instances[instance.id].state, 'stopped');
    assert.equal(state.deployments.one.suspended.verdict, verdict);
    assert.deepEqual(await c.held(), {});
    assert.deepEqual(await c.manager.discover(app), []);
    await assert.rejects(c.manager.result('r', app), refused('not-authorised'));
  }
});

test('drain policy lets the running request finish but releases no result after a revocation', async () => {
  const hold = gate();
  const c = await setup({ behaviour: { infer: () => hold.promise } });
  await c.ready('one', { onRevocation: 'drain' });
  const running = await c.manager.submit({ requestId: 'r', target: { deploymentId: 'one' }, items: [text()] }, app);
  await tick();
  c.world.models['rev-one'].restrictions = ['revoked'];
  const sweeping = c.manager.sweep();
  await tick();
  hold.open();
  await sweeping;
  assert.equal((await running.done).status, 'discarded');
});

test('an unreachable authority refuses service, and nothing comes back by itself', async () => {
  const c = await setup();
  const instance = await c.ready();
  c.world.down.rights = true;
  await assert.rejects(c.ask({ deploymentId: 'one' }), /unavailable/);
  await tick();
  c.world.down.rights = false;
  await c.manager.sweep();
  await assert.rejects(c.ask({ deploymentId: 'one' }), refused('suspended'));
  assert.equal((await c.manager.inspect(admin)).instances[instance.id].state, 'stopped');
  assert.equal((await start(c, 'one', 'k2')).state, 'ready');
  assert.equal((await c.ask({ deploymentId: 'one' })).status, 'succeeded');
});

test('revocation during loading: the model is never offered', async () => {
  const slow = gate();
  const c = await setup({ behaviour: { load: () => slow.promise } });
  await c.deployment('one');
  const starting = start(c, 'one');
  await tick();
  c.world.models['rev-one'].restrictions = ['revoked'];
  slow.open();
  assert.equal((await starting).state, 'stopped');
  assert.deepEqual(await c.held(), {});
});

test('a fallback needs an explicit policy and its own authorisation, and never bypasses a refusal', async () => {
  const c = await setup();
  await c.ready('backup');
  await c.deployment('plain');
  await c.deployment('main', { fallback: 'backup' });
  await assert.rejects(c.ask({ deploymentId: 'plain' }), refused('unavailable'));
  const answer = await c.ask({ deploymentId: 'main' });
  assert.deepEqual([answer.revisionId, answer.fallback.from], ['rev-backup', 'main']);
  c.world.models['rev-main'].restrictions = ['revoked'];
  await assert.rejects(c.ask({ deploymentId: 'main' }), /revoked/);
  c.world.models['rev-main'].restrictions = [];
  await c.deployment('third', { fallback: 'backup' });
  c.world.models['rev-backup'].rights = 'denied';
  await assert.rejects(c.ask({ deploymentId: 'third' }), /fallback/);
});

test('routing names the revision used; replacement and rollback check the target again', async () => {
  const c = await setup({ budget: { ramBytes: 30 } });
  const old = await c.ready('v1');
  await c.deployment('v2');
  await c.manager.setRoute('live', 'v1', { ...admin, expected: null });
  assert.equal((await c.ask({ route: 'live' })).revisionId, 'rev-v1');
  assert.equal((await c.ask({ revisionId: 'rev-v1' })).instanceId, old.id);
  const done = await c.manager.replace('live', 'v2', { ...admin, key: 'swap' });
  assert.equal(done.interrupted, false);
  assert.equal((await c.ask({ route: 'live' })).revisionId, 'rev-v2');
  assert.equal((await c.manager.inspect(admin)).instances[old.id].state, 'stopped');
  await c.manager.replace('live', 'v1', { ...admin, key: 'back' });
  assert.equal((await c.ask({ route: 'live' })).revisionId, 'rev-v1');
  c.world.models['rev-v2'].restrictions = ['revoked'];
  await assert.rejects(c.manager.replace('live', 'v2', { ...admin, key: 'again' }), /revoked/);
  assert.equal((await c.ask({ route: 'live' })).revisionId, 'rev-v1');
});

test('with room for one, replacement is refused unless stopping first is ordered; failure keeps the route', async () => {
  const behaviour = {};
  const c = await setup({ budget: { ramBytes: 10 }, behaviour });
  await c.ready('v1');
  await c.deployment('v2');
  await c.manager.setRoute('live', 'v1', { ...admin, expected: null });
  await assert.rejects(c.manager.replace('live', 'v2', { ...admin, key: 'a' }), /replacement-failed.*unchanged$/);
  assert.equal((await c.ask({ route: 'live' })).revisionId, 'rev-v1');
  behaviour.load = async () => { throw Error('no'); };
  await assert.rejects(c.manager.replace('live', 'v2', { ...admin, key: 'b', stopFirst: true }),
    /already stopped/);
  await assert.rejects(c.ask({ route: 'live' }), refused('unavailable'));
  delete behaviour.load;
  await c.manager.replace('live', 'v2', { ...admin, key: 'c' });
  assert.equal((await c.ask({ route: 'live' })).revisionId, 'rev-v2');
});

test('loading on demand, and eviction only of an idle lower priority instance that allows it', async () => {
  const c = await setup({ budget: { ramBytes: 10 } });
  const idle = await c.ready('low', { evictable: true });
  await c.deployment('high', { priority: 1, loadOnDemand: true });
  assert.equal((await c.ask({ deploymentId: 'high' })).revisionId, 'rev-high');
  const state = await c.manager.inspect(admin);
  assert.equal(state.instances[idle.id].state, 'stopped');
  assert.ok(state.events.some((e) => e.type === 'eviction'));
  await c.deployment('later', { priority: 5 });
  assert.equal((await start(c, 'later')).state, 'waiting');
});

test('after a restart nothing is relaunched, and only evidence frees capacity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ufd-deploy-store-'));
  const store = () => fileStore(directory);
  const persistent = simulatedEngine({ capabilities: { residency: 'external' } });
  let answer = 'unknown';
  persistent.status = async () => answer;
  const c = await setup({ store: store(), engine: persistent });
  const instance = await c.ready();
  const second = createDeploymentManager({ ...c.deps, store: store() });
  await second.recover();
  assert.equal((await second.inspect(admin)).instances[instance.id].state, 'unknown');
  assert.equal(Object.keys(await c.held()).length, 1);
  await assert.rejects(second.submit({ requestId: 'r', target: { deploymentId: 'one' }, items: [text()] }, app),
    refused('unavailable'));
  await assert.rejects(second.start('one', { ...admin, key: 'k2' }), refused('instance-limit'));
  await assert.rejects(second.resolveUnknown(instance.id, { ...admin, evidence: 'ok' }), refused('invalid-input'));
  assert.equal((await second.resolveUnknown(instance.id, { ...admin, evidence: 'server was powered off' })).state,
    'stopped');
  assert.deepEqual(await c.held(), {});
});

test('interrupted loading and stopping are recovered from the dead process', async () => {
  for (const state of ['loading', 'stopping']) {
    const c = await setup();
    const instance = await c.ready();
    await c.deps.store.transaction((s) => Object.assign(s.instances[instance.id], { state, pid: 2 ** 30 }));
    const second = createDeploymentManager(c.deps);
    await second.recover();
    assert.equal((await second.inspect(admin)).instances[instance.id].state, 'stopped');
    assert.deepEqual(await c.held(), {});
  }
});

test('a corrupted or oversized store is refused, and nothing unreadable is written', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ufd-deploy-store-'));
  const store = fileStore(directory, { maxBytes: 300 });
  await store.transaction((s) => { s.a = 1; });
  await assert.rejects(store.transaction((s) => { s.big = 'x'.repeat(400); }), refused('store-full'));
  assert.deepEqual(await store.read(), { a: 1 });
  const file = join(directory, 'deployments.json');
  await writeFile(file, (await readFile(file, 'utf8')).replace('"a":1', '"a":2'));
  await assert.rejects(store.read(), /corrupt-store/);
});

test('inputs and outputs are never written to disk', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ufd-deploy-store-'));
  const c = await setup({ store: fileStore(directory) });
  await c.ready();
  await c.ask({ deploymentId: 'one' }, { items: [text('PRIVATE-PHRASE')] });
  await c.manager.stop(Object.keys(await c.held())[0], admin);
  for (const name of await readdir(directory))
    assert.doesNotMatch(await readFile(join(directory, name), 'utf8'), /PRIVATE-PHRASE|embedding|values/);
});

test('metrics are observed figures, and absent ones stay null', async () => {
  const c = await setup();
  const instance = await c.ready();
  await c.ask({ deploymentId: 'one' });
  const m = (await c.manager.inspect(admin)).metrics[instance.id];
  assert.deepEqual([m.succeeded, m.items, m.gpu, m.sampledPeakRssBytes], [1, 1, null, null]);
  assert.ok(m.inferenceMs >= 0 && m.loadMs >= 0);
});

test('the module opens no network connection and imports no network client', async () => {
  const directory = new URL('../src/deployment-inference/', import.meta.url);
  for (const name of await readdir(directory))
    assert.doesNotMatch(await readFile(new URL(name, directory), 'utf8'),
      /node:(net|http|https|tls|dgram)|fetch\(|WebSocket/, name);
});

test('another manager can neither stop nor release an in-memory instance it does not hold', async () => {
  const c = await setup();
  const instance = await c.ready();
  const other = createDeploymentManager(c.deps);
  await other.recover();
  await assert.rejects(other.stop(instance.id, admin), refused('not-owner'));
  c.world.models['rev-one'].restrictions = ['revoked'];
  await other.sweep();
  assert.equal(Object.keys(await c.held()).length, 1);
  await c.manager.sweep();
  assert.deepEqual(await c.held(), {});
});

test('a model needing video memory is not placed on a CPU engine', async () => {
  const c = await setup();
  await c.model('big', { declared: { hardware: { minVramBytes: 1 } } });
  await assert.rejects(c.deployment('d', { revisionId: 'big' }), refused('incompatible-hardware'));
});

test('a request accepted just before a stop is not run on an unloaded instance', async () => {
  const c = await setup();
  const instance = await c.ready();
  const sent = await c.manager.submit({ requestId: 'r', target: { deploymentId: 'one' }, items: [text()] }, app);
  await c.manager.stop(instance.id, admin);
  assert.equal((await sent.done).status, 'cancelled');
});
