// REAL Windows Job Objects and processes. The reservation authority is SIMULATED.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSandboxManager, windowsAdapter } from '../src/execution-isolation/index.mjs';
import { fakeReservations, request, sha, workspace } from '../test-support/execution-isolation-fixtures.mjs';
import { windowsPolicy } from '../test-support/sandbox-programs.mjs';

const skip = process.platform !== 'win32' && 'Windows only';
const code = (expected) => (error) => { assert.equal(error.code, expected, error.message); return true; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (check, what, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((res) => setTimeout(res, 50));
  }
};
const adapter = windowsAdapter();

async function sandbox(t, extra, key = 'a') {
  const space = await workspace();
  const reservations = fakeReservations();
  const manager = createSandboxManager({ dataDir: space.dataDir, policy: windowsPolicy(space.root, extra), adapter, reservations });
  t.after(() => manager.close());
  const lines = [];
  const held = reservations.add(`res-${key}`);
  const start = async (more = {}) => {
    const { id } = await manager.prepare(request(key, more));
    await manager.start(id, { token: held.token, onOutput: (l) => lines.push(l) });
    const say = (command) => manager.send(id, JSON.stringify(command));
    const line = (prefix) => until(() => lines.find((l) => l.startsWith(prefix)), prefix);
    return { id, say, line, pid: Number((await line('pid ')).slice(4)) };
  };
  return { ...space, manager, reservations, held, start, lines };
}

test('qualification: what is verified, and what a Job Object does not do', { skip, timeout: 300_000 }, async () => {
  const found = await adapter.qualify();
  for (const name of ['process-tree-kill', 'wall-time', 'env-allowlist', 'process-count', 'memory-limit', 'cpu-rate'])
    assert.equal(found[name].status, 'verified', `${name}: ${found[name].detail}`);
  // Review finding 2: a descendant can be started outside the job (WMI), so containment is not claimed.
  for (const name of ['process-containment', 'filesystem-read', 'filesystem-write', 'network-deny', 'device-deny', 'temp-quota'])
    assert.equal(found[name].status, 'unavailable');
});

test('the default secure policy is refused on Windows', { skip, timeout: 300_000 }, async (t) => {
  const s = await sandbox(t, { require: undefined, network: 'deny' });
  await assert.rejects(s.manager.prepare(request('a')), (error) => {
    assert.equal(error.code, 'capability-unavailable');
    assert.match(error.message, /filesystem-read.*network-deny.*process-containment/);
    return true;
  });
});

test('an untrusted model is refused on Windows, even under the trusted-code policy', { skip, timeout: 300_000 }, async (t) => {
  const s = await sandbox(t);
  await assert.rejects(s.manager.prepare(request('a', { model: s.model })), code('capability-unavailable'));
});

test('real run: verified inputs, private output, confirmed exit', { skip, timeout: 120_000 }, async (t) => {
  const s = await sandbox(t);
  await writeFile(join(s.root, 'data', 'in.txt'), 'hello');
  const run = await s.start({ inputs: [{ name: 'in.txt', path: join(s.root, 'data', 'in.txt'), sha256: sha('hello') }] });
  run.say({ op: 'echo' });
  await run.line('done');
  run.say({ op: 'exit' });
  const end = await s.manager.wait(run.id);
  assert.deepEqual([end.state, end.exit.evidence, end.release], ['stopped', 'job-empty', 'done']);
  assert.equal(end.restrictions.containment, 'boundary-only');
  const [file] = await s.manager.results(run.id);
  assert.equal(await readFile(file.path, 'utf8'), 'HELLO');
});

test('a busy process and its descendant are ended and observed gone', { skip, timeout: 120_000 }, async (t) => {
  const s = await sandbox(t);
  const run = await s.start();
  run.say({ op: 'spawn' });
  const child = Number((await run.line('child ')).slice(6));
  assert.ok(alive(child));
  run.say({ op: 'busy' });
  const end = await s.manager.requestStop(run.id, { timeoutMs: 30_000 });
  assert.deepEqual([end.state, end.confirmed, end.release], ['stopped', true, 'done']);
  await until(() => !alive(child) && !alive(run.pid), 'processes gone', 10_000);
});

test('memory, wall time and output bounds are applied', { skip, timeout: 200_000 }, async (t) => {
  const s = await sandbox(t);
  const run = await s.start();
  run.say({ op: 'grow' });
  assert.equal(await run.line('refused'), 'refused');
  run.say({ op: 'exit' });
  // The reported peak may include the refused request: a margin of one block.
  assert.ok((await s.manager.wait(run.id)).exit.measured.peakMemoryBytes <= (256 + 16) * 1024 ** 2);

  const timed = await sandbox(t, {}, 'b');
  const late = await timed.start({ limits: { wallMs: 1500 } });
  const end = await timed.manager.wait(late.id);
  assert.deepEqual([end.exit.reason, end.violations], ['wall-time', ['wall-time']]);

  const loud = await sandbox(t, {}, 'c');
  const noisy = await loud.start();
  noisy.say({ op: 'flood' });
  const stopped = await loud.manager.wait(noisy.id);
  assert.deepEqual([stopped.state, stopped.violations], ['stopped', ['output-limit']]);
  assert.ok(loud.manager.output(noisy.id).length <= 262_144);
});

test('the process limit refuses a child', { skip, timeout: 120_000 }, async (t) => {
  const s = await sandbox(t, { limits: { memoryBytes: 256 * 1024 ** 2, processes: 1 } });
  const run = await s.start();
  run.say({ op: 'spawn' });
  run.say({ op: 'exit' });
  const end = await s.manager.wait(run.id);
  assert.equal(end.state, 'stopped');
  assert.deepEqual(s.lines.filter((l) => /^child \d+$/.test(l)), [], 'a second process was started');
});

test('a launch the system refuses leaves nothing running and releases', { skip, timeout: 120_000 }, async (t) => {
  const s = await sandbox(t, { engines: [{ id: 'engine', version: '1', command: ['C:\\ufd-does-not-exist.exe'] }] });
  const { id } = await s.manager.prepare(request('a'));
  await assert.rejects(s.manager.start(id, { token: s.held.token }), code('not-started'));
  assert.deepEqual([s.manager.status(id).state, s.manager.status(id).release], ['failed', 'done']);
});

test('killing the supervisor ends the sandbox; the next one finds the host receipt', { skip, timeout: 200_000 }, async (t) => {
  const space = await workspace();
  const child = spawn(process.execPath, [fileURLToPath(new URL('../test-support/sandbox-supervisor.mjs', import.meta.url)),
    space.dataDir, space.root], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const pid = Number((await until(() => /pid (\d+)/.exec(out), 'sandbox pid'))[1]);
  child.kill('SIGKILL');
  await until(() => !alive(pid), 'sandbox ended with its supervisor', 30_000);
  const reservations = fakeReservations();
  reservations.add('res-a', undefined, { state: 'active' });
  const next = createSandboxManager({ dataDir: space.dataDir, policy: windowsPolicy(space.root), adapter, reservations });
  t.after(() => next.close());
  const [record] = next.list();
  await until(() => { void next.reconcile(); return next.status(record.id).state === 'stopped'; }, 'receipt', 20_000);
  assert.equal(next.status(record.id).exit.evidence, 'host-receipt');
  await next.reconcile();
  assert.equal(next.status(record.id).release, 'done');
});

test('a host that dies itself takes the tree with it, but that is not claimed as observed', { skip, timeout: 120_000 }, async (t) => {
  let handle;
  const spy = { ...adapter, launch: async (spec) => (handle = await adapter.launch(spec)) };
  const space = await workspace();
  const reservations = fakeReservations();
  const manager = createSandboxManager({ dataDir: space.dataDir, policy: windowsPolicy(space.root), adapter: spy, reservations });
  t.after(() => manager.close());
  const held = reservations.add('res-a');
  const { id } = await manager.prepare(request('a'));
  const lines = [];
  await manager.start(id, { token: held.token, onOutput: (l) => lines.push(l) });
  const pid = Number((await until(() => lines[0], 'pid')).slice(4));
  handle.abandon();
  const end = await manager.wait(id);
  assert.deepEqual([end.state, end.confirmed, end.release], ['unknown', false, 'none']);
  assert.equal(reservations.table.get(held.id).state, 'active');
  await until(() => !alive(pid), 'killed on job close', 15_000);
});
