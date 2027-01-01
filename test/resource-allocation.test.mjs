import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createAllocationAuthority, fromUfd009 } from '../src/resource-allocation/index.mjs';
import { GiB, binding, policy, request, setup } from '../test-support/resource-allocation-fixtures.mjs';

const code = (c) => (error) => error.code === c;
const make = async (t, options) => {
  const c = await setup(options);
  t.after(c.close);
  return c;
};
const gpu = (vramBytes, extra = {}) => ({ demands: {}, gpus: { vramBytes, runtime: 'cuda', ...extra } });

test('a request on several resources is admitted entirely or not at all', async (t) => {
  const c = await make(t);
  const r = await c.authority.requestReservation(request('a',
    { demands: { ram: { min: 100, desired: 300, max: 400 }, cpu: { min: 1000 }, storage: { min: 2000 } } }));
  assert.equal(r.state, 'rejected');
  assert.match(r.reasons.join(), /exceeds-capacity.*storage/);
  assert.equal(r.token, undefined);
  const capacity = await c.authority.getAvailableCapacity();
  assert.deepEqual([capacity.resources.ram.reserved, capacity.resources.cpu.reserved], [0, 0]);
  const ok = await c.authority.requestReservation(request('b',
    { demands: { ram: { min: 100, desired: 300 }, cpu: { min: 1000 } } }));
  assert.deepEqual(ok.grants, { cpu: 1000, ram: 300 });
});

test('the same key reserves once; another content with it is refused', async (t) => {
  const c = await make(t);
  const first = await c.authority.requestReservation(request('a'));
  const again = await c.authority.requestReservation(request('a'));
  assert.deepEqual([again.id, again.token, again.fence], [first.id, first.token, first.fence]);
  await assert.rejects(c.authority.requestReservation(request('a', { demands: { ram: { min: 1 } } })),
    code('idempotency-conflict'));
  assert.equal((await c.authority.getAvailableCapacity()).resources.ram.reserved, 600);
});

test('only the holder of the current token acts; release is idempotent and final', async (t) => {
  const c = await make(t);
  const r = await c.active('a');
  assert.throws(() => c.authority.releaseReservation({ ...c.proof(r), owner: 'inference', stopped: true }),
    code('not-owner'));
  assert.throws(() => c.authority.releaseReservation({ ...c.proof(r), token: 'x', stopped: true }), code('not-owner'));
  assert.throws(() => c.authority.inspectReservation(r.id, { owner: 'inference' }), code('not-owner'));
  assert.equal(c.authority.releaseReservation({ ...c.proof(r), stopped: true }).state, 'released');
  assert.equal(c.authority.releaseReservation({ ...c.proof(r), stopped: true }).state, 'released');
  await assert.rejects(c.authority.activateReservation({ ...c.proof(r), binding }), code('invalid-transition'));
  assert.throws(() => c.authority.renewReservation(c.proof(r)), code('invalid-transition'));
});

test('a release without a confirmed stop gives nothing back', async (t) => {
  const c = await make(t);
  const r = await c.active('a');
  assert.equal(c.authority.releaseReservation(c.proof(r)).state, 'releasing');
  assert.equal((await c.authority.requestReservation(request('b'))).state, 'rejected');
  c.authority.releaseReservation({ ...c.proof(r), stopped: true });
  assert.equal((await c.authority.requestReservation(request('b'))).state, 'reserved');
});

test('what is launched must be what was admitted', async (t) => {
  const c = await make(t);
  const r = await c.authority.requestReservation(request('a'));
  for (const other of [{ ...binding, architecture: { id: 'resnet', revision: 'r1' } },
    { ...binding, engine: { id: 'engine', version: '2' } }, { ...binding, devices: ['a'] }])
    await assert.rejects(c.authority.activateReservation({ ...c.proof(r), binding: other }), code('binding-mismatch'));
  assert.equal((await c.authority.activateReservation({ ...c.proof(r), binding })).state, 'activating');
});

test('unknown, contradictory and stale figures admit nothing', async (t) => {
  const cases = [
    [(i) => { delete i.resources.ram; return i; }, /unknown-capacity/],
    [(i) => { delete i.resources.ram.total; return i; }, /unknown-capacity/],
    [(i) => { delete i.resources.ram.available; return i; }, /unknown-capacity/],
    [(i) => { i.resources.ram.available = 2000; return i; }, /contradictory/],
    [(i) => { i.resources.ram.unavailable = true; return i; }, /unavailable/],
    [(i) => { i.observedAt -= 60_000; return i; }, /stale-inventory/],
    [(i) => { i.observedAt += 60_000; return i; }, /stale-inventory/],
  ];
  for (const [patch, reason] of cases) {
    const c = await make(t, { patch });
    const r = await c.authority.requestReservation(request('a'));
    assert.equal(r.state, 'rejected');
    assert.match(r.reasons.join(), reason);
  }
  const c = await make(t);
  await c.authority.getAvailableCapacity();
  c.state.down = true;
  c.advance(60_000);
  assert.deepEqual((await c.authority.requestReservation(request('a'))).reasons, ['stale-inventory']);
  assert.equal((await c.authority.requestReservation(request('b', { demands: { 'slots:other': { min: 1 } } }))).state,
    'rejected');
});

test('external use counts, and a measured holder is not subtracted twice', async (t) => {
  let available = 1000;
  const c = await make(t, { patch: (i) => { i.resources.ram.available = available; return i; } });
  const r = await c.active('a', { demands: { ram: { min: 400 } } });
  const free = async () => (await c.authority.getAvailableCapacity()).resources.ram;
  assert.equal((await free()).free, 600);
  // The task now holds 400, and another program 100. Before it reports, its share is counted twice.
  available = 500;
  c.advance(40_000);
  assert.equal((await free()).free, 100);
  c.authority.reportUsage({ ...c.proof(r), usage: { ram: 400 } });
  c.advance(40_000);
  const measured = await free();
  assert.deepEqual([measured.free, measured.external], [500, 100]);
});

test('capacity lost after admission is reported, not released', async (t) => {
  let available = 1000;
  const c = await make(t, { patch: (i) => { i.resources.ram.available = available; return i; } });
  const r = await c.authority.requestReservation(request('a'));
  available = 100;
  c.advance(31_000);
  await assert.rejects(c.authority.activateReservation({ ...c.proof(r), binding }), code('capacity-changed'));
  const report = await c.authority.reconcile();
  assert.deepEqual(report.deficits.map((d) => [d.resource, d.deficit, d.affected]), [['ram', 500, [r.id]]]);
  assert.equal(c.authority.inspectReservation(r.id, { owner: 'training' }).actionRequired, 'capacity-lost');
  assert.equal((await c.authority.requestReservation(request('b', { demands: { ram: { min: 1 } } }))).state,
    'rejected');
});

test('each graphics device has to suffice alone; their memories are not added', async (t) => {
  const c = await make(t);
  const big = await c.authority.requestReservation(request('big', gpu(16 * GiB)));
  assert.deepEqual([big.devices, big.grants['vram:b']], [['b'], 16 * GiB]);
  const none = await c.authority.requestReservation(request('none', gpu(30 * GiB)));
  assert.match(none.reasons.join(), /exceeds-capacity.*a: vram:a.*b: vram:b/);
  const two = await c.authority.requestReservation(request('two',
    gpu(16 * GiB, { count: 2, strategy: 'independent' })));
  assert.equal(two.state, 'rejected');
  const parallel = await c.authority.requestReservation(request('p',
    gpu(GiB, { count: 2, strategy: 'data-parallel' })));
  assert.match(parallel.reasons.join(), /strategy-not-executable/);
});

test('runtime, memory type and sharing are checked per device', async (t) => {
  const c = await make(t, { patch: (i) => {
    delete i.devices.a.memoryType;
    i.devices.b = { memoryType: 'shared', runtimes: ['cuda'] };
    return i;
  } });
  const r = await c.authority.requestReservation(request('a', gpu(500)));
  // Shared graphics memory comes out of RAM; a device of unknown memory is not used.
  assert.deepEqual([r.devices, r.grants], [['b'], { 'gpu:b': 2, ram: 500 }]);
  assert.match((await c.authority.requestReservation(request('b', gpu(500, { runtime: 'rocm' })))).reasons.join(),
    /incompatible-runtime/);
  assert.equal((await c.authority.requestReservation(request('c', gpu(100, { sharing: 'shared' })))).state,
    'rejected');
  const d = await make(t);
  for (const key of ['x', 'y'])
    assert.equal((await d.authority.requestReservation(request(key,
      gpu(GiB, { sharing: 'shared', allowed: ['a'] })))).state, 'reserved');
  assert.equal((await d.authority.requestReservation(request('z', gpu(GiB, { allowed: ['a'] })))).state, 'rejected');
});

test('time frees only what was never activated', async (t) => {
  const c = await make(t);
  const idle = await c.authority.requestReservation(request('idle', { demands: { ram: { min: 300 } } }));
  const running = await c.active('run', { demands: { ram: { min: 600 } } });
  c.advance(61_000);
  assert.equal(c.authority.inspectReservation(idle.id, { owner: 'training' }).state, 'expired');
  assert.equal(c.authority.inspectReservation(running.id, { owner: 'training' }).state, 'unknown');
  await assert.rejects(c.authority.activateReservation({ ...c.proof(idle), binding }), code('invalid-transition'));
  assert.equal((await c.authority.requestReservation(request('next'))).state, 'rejected');
  assert.equal(c.authority.renewReservation(c.proof(running)).state, 'active');
});

test('unknown holders are freed only by evidence; a probe answer is not guessed', async (t) => {
  const c = await make(t);
  const r = await c.active('a');
  c.advance(61_000);
  for (const probe of [undefined, async () => 'unknown', async () => 'running', async () => { throw Error(); }])
    assert.deepEqual((await c.authority.reconcile({ probe })).released, []);
  assert.throws(() => c.authority.resolveReservation({ id: r.id, operator: 'bob', evidence: 'process is gone' }),
    code('not-authorised'));
  assert.throws(() => c.authority.resolveReservation({ id: r.id, operator: 'alice', evidence: 'ok' }),
    code('invalid-input'));
  assert.deepEqual((await c.authority.reconcile({ probe: async () => 'stopped' })).released, [r.id]);
});

test('a reassigned reservation refuses the former holder; quarantine needs an operator to end', async (t) => {
  const c = await make(t);
  const r = await c.active('a');
  const next = c.authority.reassign({ id: r.id, operator: 'alice', owner: 'training-2', reason: 'consumer restarted' });
  assert.ok(next.fence > r.fence);
  assert.throws(() => c.authority.renewReservation(c.proof(r)), code('not-owner'));
  assert.equal((await c.authority.requestReservation(request('a'))).token, undefined);
  assert.equal(c.authority.renewReservation(c.proof(next)).state, 'active');
  c.authority.quarantine({ id: r.id, operator: 'alice', reason: 'suspicious process' });
  assert.throws(() => c.authority.releaseReservation({ ...c.proof(next), stopped: true }), code('invalid-transition'));
  assert.equal(c.authority.resolveReservation({ id: r.id, operator: 'alice', evidence: 'machine restarted' }).state,
    'released');
});

test('queue: priority then age, bounded, cancellable, with a deadline', async (t) => {
  const c = await make(t, { policy: { queue: { max: 3, perOwner: 2 } } });
  const holder = await c.active('h');
  const wait = (key, extra = {}) => c.authority.requestReservation(request(key, { ifUnavailable: 'queue', ...extra }));
  const low = await wait('low');
  const high = await wait('high', { priority: 5 });
  assert.equal((await wait('third')).reasons[0], 'queue-full');
  const other = await wait('o', { owner: 'inference', queueTimeoutMs: 1000 });
  assert.equal(other.state, 'queued');
  c.advance(2000);
  assert.equal(c.authority.inspectReservation(other.id, { owner: 'inference' }).state, 'expired');
  c.authority.releaseReservation({ ...c.proof(holder), stopped: true });
  assert.equal(c.authority.inspectReservation(high.id, { owner: 'training' }).state, 'reserved');
  assert.equal(c.authority.inspectReservation(low.id, { owner: 'training' }).state, 'queued');
  assert.equal(c.authority.cancelRequest({ id: low.id, owner: 'training' }).state, 'cancelled');
});

test('a large old request is not starved by small later ones', async (t) => {
  const c = await make(t, { policy: { queue: { starveMs: 10_000 }, leaseMs: 100_000 } });
  const holder = await c.active('h', { demands: { ram: { min: 500 } } });
  const large = await c.authority.requestReservation(request('large',
    { demands: { ram: { min: 900 } }, ifUnavailable: 'queue' }));
  const small = (key) => c.authority.requestReservation(request(key, { demands: { ram: { min: 100 } } }));
  assert.equal((await small('before')).state, 'reserved');
  c.advance(11_000);
  assert.deepEqual((await small('after')).reasons, ['behind-an-older-request']);
  assert.ok(holder && large);
});

test('priority is limited per owner, withheld capacity is respected, preemption frees nothing', async (t) => {
  const c = await make(t, { policy: { priority: { perOwner: { training: 2 } },
    reserved: [{ resource: 'ram', amount: 500, minPriority: 5 }] } });
  await assert.rejects(c.authority.requestReservation(request('a', { priority: 3 })), code('not-authorised'));
  assert.equal((await c.authority.requestReservation(request('a'))).state, 'rejected');
  const urgent = await c.authority.requestReservation(request('u', { owner: 'inference', priority: 5 }));
  assert.equal(urgent.state, 'reserved');
  await assert.rejects(c.authority.requestReservation(request('x', { owner: 'inference', priority: 11 })),
    code('not-authorised'));
  const asked = c.authority.requestPreemption({ id: urgent.id, operator: 'alice', reason: 'training is waiting' });
  assert.deepEqual([asked.actionRequired, asked.state], ['yield', 'reserved']);
});

test('state survives reopening; another policy cannot open the same store', async (t) => {
  const c = await make(t);
  const r = await c.active('a');
  c.authority.close();
  assert.throws(() => c.open({ policy: policy({ envelope: { ram: 10_000 } }) }), code('policy-mismatch'));
  const again = c.open();
  assert.equal(again.inspectReservation(r.id, { owner: 'training' }).state, 'active');
  assert.equal(again.releaseReservation({ ...c.proof(r), stopped: true }).state, 'released');
});

test('history is immutable, and tampering or damage is detected', async (t) => {
  const c = await make(t);
  await c.active('a');
  const raw = new DatabaseSync(c.path);
  assert.throws(() => raw.exec("UPDATE events SET doc = '{}'"), /history/);
  assert.throws(() => raw.exec('DELETE FROM events'), /history/);
  raw.exec("UPDATE reservations SET doc = replace(doc, '600', '1')");
  assert.throws(() => c.authority.listReservations(), code('corrupt-store'));
  raw.close();
  c.authority.close();
  await writeFile(c.path, 'not a database'.repeat(100));
  assert.throws(() => c.open(), code('corrupt-store'));
});

test('the request size limit is counted in UTF-8 bytes', async (t) => {
  const c = await make(t, { maxRequestBytes: 600 });
  const sized = (metadata) => request('a', { metadata: { note: metadata } });
  let fit = '';
  const length = (s) => Buffer.byteLength(JSON.stringify({ ...sized(s), priority: 0, ifUnavailable: 'reject',
    demands: { ram: { min: 600, desired: 600, max: 600 } } }));
  while (length(`${fit}é`) <= 600) fit += 'é';
  while (length(`${fit}x`) <= 600) fit += 'x';
  await assert.rejects(c.authority.requestReservation(sized(`${fit}é`)), code('request-too-large'));
  assert.equal((await c.authority.requestReservation(sized(fit))).state, 'reserved');
});

test('a full store refuses admissions and keeps releasing', async (t) => {
  const c = await make(t, { storage: { maxPages: 40, reservePages: 40 },
    policy: { retention: { events: 100_000, terminal: 100_000 } } });
  const held = await c.active('held', { demands: { ram: { min: 1 } } });
  // Live reservations fill the store: history alone would be compacted away.
  let refused;
  const kept = [];
  for (let i = 0; !refused && i < 500; i++) {
    try {
      kept.push(await c.authority.requestReservation(request(`k${i}`,
        { demands: { ram: { min: 1 } }, metadata: { pad: 'x'.repeat(3000) } })));
    } catch (error) { refused = error; }
  }
  assert.equal(refused?.code, 'store-full');
  assert.equal(c.authority.releaseReservation({ ...c.proof(held), stopped: true }).state, 'released');
  for (const r of kept.filter((k) => k.token))
    assert.equal(c.authority.releaseReservation({ ...c.proof(r), stopped: true }).state, 'released');
  assert.equal((await c.authority.getAvailableCapacity()).resources.ram.reserved, 0);
  // Once compacted, admissions resume.
  assert.equal((await c.authority.requestReservation(request('later'))).state, 'reserved');
  assert.ok((await readFile(c.path)).length <= 80 * 4096);
  c.authority.close();
  assert.throws(() => c.open({ storage: { maxPages: 2, reservePages: 1 } }), code('store-too-large'));
});

test('an unusable store grants nothing', async (t) => {
  const c = await make(t);
  assert.throws(() => createAllocationAuthority({ path: `${c.path}/nested.db`, policy: policy() }),
    code('store-unavailable'));
});

test('retention bounds history without losing what is held', async (t) => {
  const c = await make(t, { policy: { retention: { events: 10, terminal: 2 } } });
  const held = await c.active('held', { demands: { ram: { min: 1 } } });
  for (let i = 0; i < 8; i++) {
    const r = await c.authority.requestReservation(request(`k${i}`, { demands: { ram: { min: 1 } } }));
    c.authority.releaseReservation({ ...c.proof(r), stopped: true });
  }
  const list = c.authority.listReservations();
  assert.ok(list.length <= 4 && list.some((r) => r.id === held.id));
  assert.ok(c.authority.getAllocationHistory().length <= 14);
  c.authority.verifyHistory();
});

test('events reach a sink once; a failing sink changes no decision', async (t) => {
  const c = await make(t);
  const r = await c.active('a');
  const total = c.authority.getAllocationHistory().length;
  assert.deepEqual(await c.authority.publishEvents(async () => { throw Error('down'); }),
    { published: 0, pending: total });
  assert.ok(c.authority.getAllocationHistory().every((e) => e.anchor === null));
  let n = 0;
  await c.authority.publishEvents(async () => `ref-${++n}`);
  await c.authority.publishEvents(async () => `ref-${++n}`);
  assert.equal(n, total);
  assert.equal(c.authority.inspectReservation(r.id, { owner: 'training' }).state, 'active');
});

test('an inventory of UFD-009 keeps unknown and disputed figures as such', () => {
  const f = (value) => ({ value });
  const got = fromUfd009({ memory: { totalBytes: f(100), availableBytes: f(50) }, cpu: {}, storage: {},
    conflicts: [{ field: 'memory.totalBytes' }], accelerators: [{ model: f('X') }] }, { observedAt: 1 });
  assert.deepEqual(got.resources, { ram: { total: 100, available: 50, contradictory: true }, storage: {} });
  assert.deepEqual(got.devices, {});
});

test('a queued consumer asks again with the same key and is served on a fresh inventory', async (t) => {
  const c = await make(t, { policy: { leaseMs: 3_600_000 } });
  const holder = await c.active('h');
  const asked = request('q', { ifUnavailable: 'queue' });
  assert.equal((await c.authority.requestReservation(asked)).state, 'queued');
  c.advance(60_000);
  c.authority.releaseReservation({ ...c.proof(holder), stopped: true });
  assert.equal(c.authority.listReservations({ state: 'queued' }).length, 1, 'a stale measure grants nothing');
  const served = await c.authority.requestReservation(asked);
  assert.equal(served.state, 'reserved');
  assert.ok(served.token);
});

test('an operator may change the policy; a process holding the former one stops deciding', async (t) => {
  const c = await make(t);
  const r = await c.active('a');
  const changed = policy({ version: '2', envelope: { ram: 2000 } });
  assert.throws(() => c.open({ policy: changed, adoptPolicy: { operator: 'bob' } }), code('policy-mismatch'));
  const next = c.open({ policy: changed, adoptPolicy: { operator: 'alice' } });
  assert.throws(() => c.authority.listReservations(), code('policy-mismatch'));
  assert.equal(next.inspectReservation(r.id, { owner: 'training' }).state, 'active');
  assert.ok(next.getAllocationHistory().some((e) => e.type === 'policy-adopted'));
});
