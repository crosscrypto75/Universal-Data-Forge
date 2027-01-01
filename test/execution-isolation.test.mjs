// Supervision logic. SIMULATED adapter and reservation authority; real journal and files.
import assert from 'node:assert/strict';
import { readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createSandboxManager, sandboxedInferenceEngine, sandboxedTrainingEngine, SECURE_REQUIREMENTS,
  simulatedAdapter } from '../src/execution-isolation/index.mjs';
import { runHost } from '../src/execution-isolation/adapters/host.mjs';
import { qualifyLinux } from '../src/execution-isolation/adapters/qualify-linux.mjs';
import { openJournal } from '../src/execution-isolation/journal.mjs';
import { engine, fakeReservations, request, setup, workspace } from '../test-support/execution-isolation-fixtures.mjs';

const code = (expected) => (error) => { assert.equal(error.code, expected, error.message); return true; };
const tick = () => new Promise((res) => setTimeout(res, 30));

test('the host policy cannot be weakened by a request', async () => {
  const s = await setup({ policy: { limits: { memoryBytes: 1000, wallMs: 5000 }, envAllow: ['LANG'] } });
  await assert.rejects(s.manager.prepare(request('a', { network: 'allow' })), code('invalid-input'));
  await assert.rejects(s.manager.prepare(request('b', { env: { PATH: 'x' } })), code('env-not-allowed'));
  await assert.rejects(s.manager.prepare(request('c', { engine: { id: 'engine', version: '2' } })), code('engine-not-allowed'));
  const { id } = await s.started('d', { limits: { memoryBytes: 10 ** 12, wallMs: 100 } });
  const { restrictions } = s.manager.status(id);
  assert.equal(restrictions.limits.memoryBytes, 1000);
  assert.equal(restrictions.limits.wallMs, 100);
  for (const name of SECURE_REQUIREMENTS) assert.ok(restrictions.required.includes(name), name);
  await s.manager.close();
});

test('a missing mandatory capability refuses the execution; a declared one is not enough', async () => {
  const adapter = simulatedAdapter({ capabilities: SECURE_REQUIREMENTS.filter((n) => n !== 'network-deny') });
  const s = await setup({ adapter });
  await assert.rejects(s.manager.prepare(request('a')), code('capability-unavailable'));
  const strict = await setup({ policy: { acceptSimulated: false } });
  await assert.rejects(strict.manager.prepare(request('a')), code('capability-unavailable'));
  // A request may require more than the host does.
  const more = await setup({ adapter: simulatedAdapter({ capabilities: [...SECURE_REQUIREMENTS] }) });
  await assert.rejects(more.manager.prepare(request('a', { require: ['temp-quota'] })), code('capability-unavailable'));
  await assert.rejects(more.manager.prepare(request('b', { limits: { cpuPercent: 10 } })), code('capability-unavailable'));
  assert.equal(adapter.launched.length, 0);
});

// Review finding 3: the format is the caller's own word; anything not declared safe by the host is untrusted.
test('an untrusted model needs verified isolation whatever it calls its format and whatever the host requires', async () => {
  const adapter = simulatedAdapter({ capabilities: ['process-tree-kill', 'wall-time', 'memory-limit'] });
  const parsers = (dataFormats) => [{ ...engine, command: ['x'], dataFormats }];
  const s = await setup({ adapter, policy: { require: [], network: 'allow', limits: { memoryBytes: 1000 },
    engines: parsers(['json']) } });
  for (const format of ['pickle', 'pkl', 'pytorch', 'PICKLE.', 'safetensors', 'onnx'])
    await assert.rejects(s.manager.prepare(request(`f-${format}`, { model: { ...s.model, format } })),
      code('capability-unavailable'), format);
  await s.manager.prepare(request('safe', { model: { ...s.model, format: 'JSON' } }));
  assert.throws(() => createSandboxManager({ ...s.config, dataDir: join(s.root, 'other'),
    policy: { ...s.config.policy, engines: parsers(['Pickle']) } }), code('invalid-input'));
  assert.throws(() => createSandboxManager({ ...s.config, dataDir: join(s.root, 'third'),
    policy: { ...s.config.policy, models: { safeFormats: ['json'] } } }), code('invalid-input'));
});

test('a reservation that does not match the execution is refused and nothing starts', async () => {
  const s = await setup();
  const cases = [
    ['fence', { fence: 1 }, 'stale-reservation'],
    ['state', { state: 'queued' }, 'reservation-not-ready'],
    ['engine', { binding: { engine: { id: 'other', version: '1' }, architecture: { id: 'linear', revision: 'r1' } } }, 'reservation-mismatch'],
    ['model', { binding: { engine: { id: 'engine', version: '1' }, architecture: { id: 'linear', revision: 'r1' }, reference: 'model:other@1:x' } }, 'reservation-mismatch'],
    ['ram', { grants: {} }, 'reservation-mismatch'],
    ['gpu', { devices: ['gpu0'] }, 'capability-unavailable'],
  ];
  const noGpu = await setup({ adapter: simulatedAdapter({ capabilities: SECURE_REQUIREMENTS }) });
  for (const [key, extra, expected] of cases) {
    const host = key === 'gpu' ? noGpu : s;
    const held = host.reservations.add(`res-${key}`, host.model, extra);
    const { id } = await host.manager.prepare(request(key, { model: host.model }));
    await assert.rejects(host.manager.start(id, { token: held.token }), code(expected), key);
    assert.equal(host.manager.status(id).state, 'prepared');
  }
  assert.equal(s.adapter.launched.length + noGpu.adapter.launched.length, 0);
  // A stale token is refused by the authority itself.
  s.reservations.add('res-token');
  const { id } = await s.manager.prepare(request('token'));
  await assert.rejects(s.manager.start(id, { token: 'old' }), code('not-owner'));
  assert.equal(s.adapter.launched.length, 0);
});

test('a changed model or input file is refused', async () => {
  const s = await setup();
  const held = s.reservations.add('res-a', s.model);
  const { id } = await s.manager.prepare(request('a', { model: s.model }));
  await writeFile(s.model.files[0].path, '{"w":2}');
  await assert.rejects(s.manager.start(id, { token: held.token }), code('digest-mismatch'));
  assert.equal(s.reservations.calls.includes('activate'), false);
});

test('paths outside the host roots, through links, or reaching the supervisor are refused', async () => {
  const s = await setup();
  const outside = join(s.root, 'secret.txt');
  await writeFile(outside, 'x');
  const held = s.reservations.add('res-a');
  const attempt = async (extra, expected) => {
    const { id } = await s.manager.prepare(request(`a${Math.random().toString(36).slice(2)}`,
      { reservation: { id: 'res-a', owner: 'training', fence: 0 }, ...extra }));
    await assert.rejects(s.manager.start(id, { token: held.token }), code(expected));
  };
  await attempt({ inputs: [{ name: 'f', path: outside }] }, 'path-not-allowed');
  await attempt({ read: [s.root] }, 'path-not-allowed');
  await attempt({ write: [join(s.root, 'data')] }, 'path-not-allowed');
  await symlink(s.root, join(s.root, 'data', 'up'), 'junction');
  await attempt({ inputs: [{ name: 'f', path: join(s.root, 'data', 'up', 'secret.txt') }] }, 'path-not-allowed');
  const inside = await setup({ policy: { acceptSimulated: true } });
  inside.config.policy.readRoots.push(inside.root);
  await inside.manager.close();
  const widened = createSandboxManager(inside.config);
  inside.reservations.add('res-b');
  const { id } = await widened.prepare(request('b', { read: [inside.dataDir] }));
  await assert.rejects(widened.start(id, { token: 'token-res-b' }), code('path-not-allowed'));
});

test('a normal end is confirmed, then released once', async () => {
  const s = await setup();
  const { id, held, handle } = await s.started('a', { model: s.model });
  assert.equal(s.manager.status(id).state, 'running');
  handle.exit();
  await s.manager.wait(id);
  const end = s.manager.status(id);
  assert.deepEqual([end.state, end.release, end.confirmed], ['stopped', 'done', true]);
  assert.equal(s.reservations.table.get(held.id).state, 'released');
  await s.manager.reconcile();
  assert.equal(s.reservations.calls.filter((c) => c === 'release').length, 1);
});

test('a stop that is not observed is unknown, releases nothing, and a late answer is reconciled', async () => {
  const s = await setup({ adapter: simulatedAdapter({ behaviour: { ignoreStop: true } }) });
  const { id, held, handle } = await s.started('a');
  const answer = await s.manager.requestStop(id, { timeoutMs: 50 });
  assert.deepEqual([answer.state, answer.confirmed], ['unknown', false]);
  assert.equal(s.reservations.table.get(held.id).state, 'active');
  assert.equal(s.manager.probe({ id: held.id, fence: 0 }), 'unknown');
  await s.manager.reconcile();
  assert.equal(s.manager.status(id).state, 'unknown');
  handle.exit();
  await s.manager.wait(id);
  assert.equal(s.manager.status(id).state, 'stopped');
  assert.equal(s.reservations.table.get(held.id).state, 'released');
  assert.equal(s.manager.probe({ id: held.id, fence: 0 }), 'stopped');
  assert.equal(s.manager.probe({ id: held.id, fence: 1 }), 'unknown');
});

test('a host lost without observation is unknown even though it ended', async () => {
  const s = await setup();
  const { id, held, handle } = await s.started('a');
  handle.exit({ reason: 'host-lost', stopped: false, evidence: null });
  await s.manager.wait(id);
  assert.equal(s.manager.status(id).state, 'unknown');
  assert.equal(s.reservations.table.get(held.id).state, 'active');
  await assert.rejects(s.manager.resolveUnknown(id, { operator: 'bob', evidence: 'looked at the host' }), code('not-authorised'));
  await s.manager.resolveUnknown(id, { operator: 'alice', evidence: 'no such process on the host' });
  assert.equal(s.reservations.table.get(held.id).state, 'released');
});

test('a broken journal never delays a stop; the release is kept pending until the authority answers', async () => {
  const space = { broken: false };
  const base = await setup();
  await base.manager.close();
  const journal = openJournal(base.dataDir);
  const write = journal.write.bind(journal);
  journal.write = (r) => { if (space.broken) throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' }); write(r); };
  const manager = createSandboxManager({ ...base.config, journal });
  const held = base.reservations.add('res-a');
  const { id } = await manager.prepare(request('a'));
  await manager.start(id, { token: held.token });
  space.broken = true;
  base.reservations.down.add('release');
  const answer = await manager.requestStop(id);
  assert.deepEqual([answer.state, answer.release, answer.persisted], ['stopped', 'pending', false]);
  assert.equal(base.reservations.table.get(held.id).state, 'active');
  space.broken = false;
  base.reservations.down.clear();
  assert.deepEqual(await manager.reconcile(), { unknown: [], releasePending: [], unsaved: [] });
  assert.equal(base.reservations.table.get(held.id).state, 'released');
  // Nothing new is launched when it could not be recorded.
  const second = base.reservations.add('res-b');
  const prepared = await manager.prepare(request('b'));
  space.broken = true;
  await assert.rejects(manager.start(prepared.id, { token: second.token }), code('persistence-unavailable'));
  assert.equal(base.adapter.launched.length, 1);
});

test('an old generation never releases a reassigned reservation', async () => {
  const s = await setup();
  const { id, held, handle } = await s.started('a');
  Object.assign(s.reservations.table.get(held.id), { fence: 1, owner: 'training', token: 'new' });
  handle.exit();
  await s.manager.wait(id);
  assert.equal(s.manager.status(id).release, 'superseded');
  assert.equal(s.reservations.table.get(held.id).state, 'active');
});

test('one reservation generation has one execution, and one start', async () => {
  const s = await setup();
  const held = s.reservations.add('res-a');
  const one = await s.manager.prepare(request('a'));
  const two = await s.manager.prepare(request('z', { reservation: { id: 'res-a', owner: 'training', fence: 0 } }));
  const both = await Promise.allSettled([s.manager.start(one.id, { token: held.token }),
    s.manager.start(one.id, { token: held.token }), s.manager.start(two.id, { token: held.token })]);
  assert.equal(s.adapter.launched.length, 1);
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
  await assert.rejects(s.manager.prepare(request('a', { limits: { wallMs: 5 } })), code('idempotency-conflict'));
  assert.equal((await s.manager.prepare(request('a'))).id, one.id);
});

test('a stop asked while starting stops the process', async () => {
  let open, reached;
  const gate = new Promise((res) => { open = res; });
  const launching = new Promise((res) => { reached = res; });
  const s = await setup({ adapter: simulatedAdapter({ behaviour: { launch: () => { reached(); return gate; } } }) });
  const held = s.reservations.add('res-a');
  const { id } = await s.manager.prepare(request('a'));
  const starting = s.manager.start(id, { token: held.token });
  // The stop must arrive while the launch is in progress, not merely 30 ms later.
  await launching;
  const stopping = s.manager.requestStop(id);
  open();
  await Promise.all([starting, stopping]);
  assert.equal(s.manager.status(id).state, 'stopped');
  assert.equal(s.reservations.table.get(held.id).state, 'released');
});

test('after a restart an execution without evidence stays unknown; a matching receipt or reboot ends it', async () => {
  const space = await workspace();
  const first = openJournal(space.dataDir);
  const s = await setup({ manager: { dataDir: space.dataDir, journal: first } });
  const a = await s.started('a'), b = await s.started('b'), c = await s.started('c');
  assert.throws(() => createSandboxManager(s.config.journal ? { ...s.config, journal: undefined } : s.config),
    code('supervisor-active'));
  // The supervisor dies: the system drops its lock, nothing is stopped or written.
  first.close();
  const journal = openJournal(s.config.dataDir);
  const records = journal.load();
  const nonceOf = (id) => s.adapter.launched.find((h) => h.spec.receipt.endsWith(`${id}.json`)).spec.nonce;
  await writeFile(journal.receiptPath(a.id), JSON.stringify({ nonce: nonceOf(a.id), reason: 'supervisor-gone' }));
  await writeFile(journal.receiptPath(b.id), JSON.stringify({ nonce: 'forged', reason: 'exited' }));
  const rebooted = records.find((r) => r.id === c.id);
  journal.write({ ...rebooted, startedUptime: rebooted.startedUptime + 10 ** 7 });
  journal.close();
  const next = createSandboxManager({ ...s.config, journal: undefined, adapter: simulatedAdapter() });
  await next.reconcile();
  assert.equal(next.status(a.id).state, 'stopped');
  assert.equal(next.status(a.id).exit.evidence, 'host-receipt');
  assert.equal(next.status(b.id).state, 'unknown');
  assert.equal(next.status(c.id).exit.evidence, 'host-restart');
  assert.equal(s.reservations.table.get(b.held.id).state, 'active');
  assert.equal(s.reservations.table.get(a.held.id).state, 'released');
  await next.close();
});

test('unpublished events are never dropped: a full journal refuses new work but still stops', async () => {
  const s = await setup({ policy: { maxRecords: 1 } });
  const { id } = await s.started('a');
  await s.manager.requestStop(id);
  await assert.rejects(s.manager.prepare(request('b')), code('store-full'));
  const seen = [];
  await s.manager.publishEvents((e) => seen.push(e));
  assert.deepEqual(seen.map((e) => e.type), ['prepared', 'starting', 'running', 'stop-requested', 'stop-confirmed', 'release']);
  assert.ok(!JSON.stringify(seen).includes('token-res-a'));
  await s.manager.prepare(request('b'));
});

test('output beyond the bound stops the execution', async () => {
  const s = await setup();
  const { id, handle } = await s.started('a');
  handle.violation = 'output-limit';
  handle.exit({ reason: 'requested', stopped: true, evidence: 'simulated' });
  await s.manager.wait(id);
  assert.deepEqual(s.manager.status(id).violations, ['output-limit']);
});

// Review finding 4: a protection listed as required must have a value behind it.
test('a required limit without a value refuses; the process count has a default', async () => {
  const s = await setup({ manager: { reservations: undefined }, policy: { requireReservation: false } });
  await assert.rejects(s.manager.prepare({ ...request('a'), reservation: undefined }), code('limit-missing'));
  const other = await setup();
  const { id } = await other.started('a');
  assert.equal(other.manager.status(id).restrictions.limits.processes, 16);
});

// Review finding 11: nothing the host states is dropped in silence.
test('a host denial or limit that cannot be applied refuses the execution', async () => {
  const noNetwork = simulatedAdapter({ capabilities: SECURE_REQUIREMENTS.filter((n) => n !== 'network-deny') });
  const open = await setup({ adapter: noNetwork, policy: { require: [], limits: { memoryBytes: 1000 } } });
  await assert.rejects(open.manager.prepare(request('a')), code('capability-unavailable'));
  const cpu = await setup({ adapter: simulatedAdapter({ capabilities: SECURE_REQUIREMENTS }), policy: { limits: { cpuSeconds: 5 } } });
  await assert.rejects(cpu.manager.prepare(request('a')), code('capability-unavailable'));
});

// Review finding 10.
test('environment values are never written; a restart needs them again', async () => {
  const space = await workspace();
  const first = openJournal(space.dataDir);
  const s = await setup({ policy: { envAllow: ['API_TOKEN'] }, manager: { dataDir: space.dataDir, journal: first } });
  const held = s.reservations.add('res-a');
  const wanted = request('a', { env: { API_TOKEN: 'sekret-value-42' } });
  const { id } = await s.manager.prepare(wanted);
  assert.ok(!(await readFile(join(space.dataDir, 'records', `${id}.json`), 'utf8')).includes('sekret'));
  await assert.rejects(s.manager.prepare(request('a', { env: { API_TOKEN: 'another' } })), code('idempotency-conflict'));
  first.close();
  const next = createSandboxManager({ ...s.config, journal: undefined });
  await assert.rejects(next.start(id, { token: held.token }), code('env-unavailable'));
  await next.prepare(wanted);
  await next.start(id, { token: held.token });
  assert.equal(s.adapter.launched.at(-1).spec.env.API_TOKEN, 'sekret-value-42');
  await next.close();
});

// Review finding 6: a crash between the activation and the launch.
test('a crash after activation and before launch gives the capacity back', async () => {
  const space = await workspace();
  const first = openJournal(space.dataDir);
  const reservations = fakeReservations();
  const activate = reservations.activateReservation;
  let crashed;
  const reached = new Promise((res) => { crashed = res; });
  reservations.activateReservation = async (p) => { await activate(p); crashed(); return new Promise(() => {}); };
  const s = await setup({ reservations, manager: { dataDir: space.dataDir, journal: first } });
  const held = reservations.add('res-a');
  const { id } = await s.manager.prepare(request('a'));
  s.manager.start(id, { token: held.token }).catch(() => {});
  await reached;
  first.close();
  const next = createSandboxManager({ ...s.config, journal: undefined });
  await next.reconcile();
  assert.deepEqual([next.status(id).state, next.status(id).release], ['failed', 'done']);
  assert.equal(reservations.table.get(held.id).state, 'released');
  assert.equal(next.probe({ id: held.id, fence: 0 }), 'stopped');
  assert.equal(s.adapter.launched.length, 0);
  await next.close();
});

// Review finding 7b: a claim left by a crash belongs to its own execution; a replaced reservation is accepted.
test('an orphan claim does not block its own execution', async () => {
  const s = await setup();
  const held = s.reservations.add('res-a');
  const { id } = await s.manager.prepare(request('a'));
  await writeFile(join(s.dataDir, 'claims', 'res-a-0'), id);
  await s.manager.start(id, { token: held.token });
  assert.equal(s.manager.status(id).state, 'running');
  const moved = await s.manager.prepare(request('b'));
  const again = await s.manager.prepare(request('b', { reservation: { id: 'res-b2', owner: 'training', fence: 0 } }));
  assert.equal(again.id, moved.id);
  assert.equal(again.reservation.id, 'res-b2');
});

// Review finding 9.
test('a probe that never ran verifies nothing', async () => {
  const stub = { view: (p) => p, launch: async () => ({ output: 'prlimit: not found',
    done: Promise.resolve({ reason: 'exited', code: 127, stopped: true }) }) };
  const found = await qualifyLinux(stub);
  assert.deepEqual(Object.entries(found).filter(([, v]) => v.status === 'verified'), []);
});

// Review finding 12: a character split across two reads.
test('a line listener receives split characters whole', async () => {
  const program = "const o=process.stderr,b=Buffer.from('caf\\u00e9\\n');process.stdout.write('{\\\"event\\\":\\\"started\\\"}\\n');" +
    'o.write(b.subarray(0,4));setTimeout(()=>o.write(b.subarray(4)),150);setTimeout(()=>{},300)';
  const lines = [];
  const run = runHost({ command: process.execPath, args: ['-e', program], env: process.env, firstLine: 'x',
    encode: { stop: 'stop', input: (d) => d }, detached: false, onOutput: (l) => lines.push(l) });
  await (await run.started).done;
  assert.deepEqual(lines, ['caf\u00e9']);
});

// Counter-review, finding 4: what untrusted models add is subject to the same value checks.
test('a requirement added by an untrusted model still needs its value', async () => {
  const s = await setup({ manager: { reservations: undefined },
    policy: { requireReservation: false, require: ['wall-time'] } });
  await assert.rejects(s.manager.prepare({ ...request('a', { model: { ...s.model, format: 'pickle' } }),
    reservation: undefined }), code('limit-missing'));
});

// Counter-review: a shared network leaves a way out of the boundary.
test('containment implies no network', async () => {
  const s = await setup({ adapter: simulatedAdapter({ capabilities: SECURE_REQUIREMENTS.filter((n) => n !== 'network-deny') }),
    policy: { require: ['process-containment'], network: 'allow' } });
  await assert.rejects(s.manager.prepare(request('a')), code('capability-unavailable'));
});

// N2 and N3.
test('close returns even when the authority never answers, and nothing is launched afterwards', async () => {
  const reservations = fakeReservations();
  const activate = reservations.activateReservation;
  let answer;
  reservations.activateReservation = async (p) => { await new Promise((res) => { answer = res; }); return activate(p); };
  const s = await setup({ reservations });
  const held = reservations.add('res-a');
  const { id } = await s.manager.prepare(request('a'));
  const starting = s.manager.start(id, { token: held.token });
  for (let i = 0; i < 100 && !answer; i += 1) await tick();
  await s.manager.close({ timeoutMs: 100 });
  answer();
  await assert.rejects(starting, code('cancelled'));
  assert.equal(s.adapter.launched.length, 0);
  assert.equal(reservations.table.get(held.id).state, 'released');
});

test('a request without environment values can start after a restart', async () => {
  const space = await workspace();
  const first = openJournal(space.dataDir);
  const s = await setup({ manager: { dataDir: space.dataDir, journal: first } });
  const held = s.reservations.add('res-a');
  const { id } = await s.manager.prepare(request('a'));
  first.close();
  const next = createSandboxManager({ ...s.config, journal: undefined });
  await next.start(id, { token: held.token });
  assert.equal(next.status(id).state, 'running');
  await next.close();
});

// N1 and N4, on the two engine adapters.
test('a missed renewal does not fail a finished training; reloading an instance leaks no reservation', async () => {
  const reservations = fakeReservations();
  let n = 0;
  reservations.requestReservation = async (r) => {
    const held = reservations.add(`res-${n += 1}`, undefined,
      { owner: r.owner, binding: { engine: r.engine, architecture: r.architecture, reference: r.reference ?? null } });
    return structuredClone(held);
  };
  reservations.renewReservation = async () => { throw Object.assign(Error('busy'), { code: 'store-busy' }); };
  const adapter = simulatedAdapter();
  const s = await setup({ adapter, reservations });
  const scratch = join(s.root, 'data');
  const training = sandboxedTrainingEngine({ manager: s.manager, reservations, engine, scratch,
    architecture: { id: 'linear', revision: 'r1' }, demands: {} });
  reservations.add('unused').leaseUntil = 0;
  const confirm = reservations.confirmActivation;
  reservations.confirmActivation = async (p) => ({ ...await confirm(p), leaseUntil: Date.now() });
  const { runId } = await training.submit({ any: 1 }, { idempotencyKey: 'k' });
  await new Promise((res) => setTimeout(res, 200));
  adapter.launched[0].exit();
  await s.manager.wait(runId);
  assert.deepEqual(s.manager.status(runId).violations, ['reservation-lost:store-busy']);
  assert.notEqual((await training.status(runId)).failure, 'reservation-lost:store-busy');
  assert.equal(await training.verifyArtifact('exe-absent', 'x'), false);

  const inner = { id: engine.id, version: engine.version };
  const inference = sandboxedInferenceEngine({ manager: s.manager, reservations, inner, engine, scratch,
    architecture: { id: 'linear', revision: 'r1' }, demands: {}, loadTimeoutMs: 100 });
  const described = { modelId: 'm', revisionId: 'r', declared: { format: 'json' } };
  const files = [{ role: 'weights', bytes: Buffer.from('{}') }];
  await assert.rejects(inference.load('i1', files, described), code('timeout'));
  const taken = n;
  await assert.rejects(inference.load('i1', files, described), code('already-loaded'));
  assert.equal(n, taken, 'no second reservation was taken');
  await s.manager.close();
});
