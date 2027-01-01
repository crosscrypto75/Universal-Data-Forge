// REAL independent Node processes on one SQLite store. The capacity figures are synthetic.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { createAllocationAuthority } from '../src/resource-allocation/index.mjs';
import { consumer, killAll } from '../test-support/processes.mjs';

afterEach(killAll);

const ram = { total: 1000, available: 1000 };
const config = async (extra = {}) => ({ ram,
  path: join(await mkdtemp(join(tmpdir(), 'ufd-alloc-mp-')), 'allocation.db'),
  policy: { version: '1', envelope: { ram: 1000 }, margins: { ram: 0 }, ...extra } });
const open = (c) => createAllocationAuthority({ path: c.path, policy: c.policy,
  inventory: async () => ({ observedAt: Date.now(), source: 'test', resources: { ram } }) });

test('processes started together on a new store: one of two incompatible requests is admitted', async () => {
  for (let round = 0; round < 3; round++) {
    const c = await config();
    const all = await Promise.all(['training', 'inference', 'benchmark', 'quantization'].map(() => consumer(c)));
    const answers = await Promise.all(all.map((p, i) => p.send('request', { owner: `o${i}`, key: 'k', bytes: 600 })));
    assert.deepEqual(answers.map((a) => a.state).sort(), ['rejected', 'rejected', 'rejected', 'reserved'],
      JSON.stringify(answers));
    await Promise.all(all.map((p) => p.end()));
  }
});

test('the same key sent by two processes at once reserves once', async () => {
  const c = await config();
  const [a, b] = await Promise.all([consumer(c), consumer(c)]);
  const [x, y] = await Promise.all([a, b].map((p) => p.send('request', { owner: 'training', key: 'same', bytes: 600 })));
  assert.equal(x.id, y.id);
  const authority = open(c);
  assert.equal((await authority.getAvailableCapacity()).resources.ram.reserved, 600);
  authority.close();
  await Promise.all([a.end(), b.end()]);
});

test('under contention the envelope is never exceeded and the history stays consistent', { timeout: 120_000 },
  async () => {
    const c = await config();
    const all = await Promise.all([1, 2, 3].map(() => consumer(c)));
    const results = await Promise.all(all.map((p, i) => p.send('churn', { owner: `o${i}`, rounds: 20, bytes: 400 })));
    assert.ok(results.every((r) => r.worst <= 800 && !r.error), JSON.stringify(results));
    assert.ok(results.reduce((n, r) => n + r.admitted, 0) > 0);
    await Promise.all(all.map((p) => p.end()));
    const authority = open(c);
    assert.equal((await authority.getAvailableCapacity()).resources.ram.reserved, 0);
    authority.verifyHistory();
    authority.close();
  });

test('a consumer that dies keeps its share until there is evidence', async () => {
  const c = await config({ leaseMs: 1000 });
  const [lost, other] = await Promise.all([consumer(c), consumer(c)]);
  await lost.send('request', { owner: 'training', key: 'run', bytes: 600 });
  await lost.send('start', { key: 'run' });
  const waiting = await other.send('request', { owner: 'inference', key: 'serve', bytes: 600, ifUnavailable: 'queue' });
  assert.equal(waiting.state, 'queued');
  await lost.kill();
  await wait(1200);
  assert.equal((await other.send('inspect', { key: 'serve' })).state, 'queued');
  const authority = open(c);
  assert.deepEqual(authority.listReservations({ owner: 'training' }).map((r) => r.state), ['unknown']);
  // The host knows the process is gone; a missed lease alone would not say so.
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await authority.reconcile({ probe: async () => (alive(lost.pid) ? 'running' : 'stopped') });
  assert.equal(authority.listReservations({ owner: 'inference' })[0].state, 'reserved');
  authority.close();
  // The one that waited obtains its token and proceeds.
  assert.deepEqual(await other.send('start', { key: 'serve' }), { state: 'active' });
  await other.end();
});

test('a process killed in the middle of writing leaves a readable store with nothing half granted', async () => {
  const c = await config();
  open(c).close();
  const script = `
    import { openDatabase } from ${JSON.stringify(new URL('../src/resource-allocation/db.mjs', import.meta.url).href)};
    const db = openDatabase(${JSON.stringify(c.path)});
    db.transaction(() => {
      db.save({ id: 'half', requester: 'x', key: 'k', state: 'reserved', grants: { ram: 1000 } });
      process.stdout.write('inside');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    });`;
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '--eval', script],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok) => child.stdout.once('data', ok));
  child.kill('SIGKILL');
  await new Promise((ok) => child.once('close', ok));
  const authority = open(c);
  assert.deepEqual(authority.listReservations(), []);
  authority.close();
});
