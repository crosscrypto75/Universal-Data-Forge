// node demo/resource-allocation.mjs [directory of the UFD worktrees, to use the discovery of UFD-009]
// Two real processes share one store. Only reservations are made: nothing allocates that memory.
import { mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism, freemem, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { createAllocationAuthority, fromUfd009 } from '../src/resource-allocation/index.mjs';
import { consumer, killAll } from '../test-support/processes.mjs';

const siblings = process.argv[2] ?? process.env.UFD_SIBLINGS;
const MiB = 1024 ** 2;
const say = (kind, text) => console.log(`[${kind}] ${text}`);
/** The demonstration stops rather than describe something that did not happen. */
const expect = (got, wanted) => {
  if (got !== wanted) throw Error(`expected ${wanted}, got ${got}`);
  return got;
};

let ram = { total: totalmem(), available: freemem() };
if (siblings) {
  const planner = await import(pathToFileURL(join(siblings, 'ufd-009/src/resource-planner/index.mjs')).href);
  const found = await planner.discover(planner.defaultProviders());
  ram = fromUfd009(found.inventory ?? found, { observedAt: Date.now() }).resources.ram;
}
say('REAL', `host RAM seen by ${siblings ? 'UFD-009' : 'Node'}: ${Math.round(ram.available / MiB)} MiB free of ` +
  `${Math.round(ram.total / MiB)} MiB, ${availableParallelism()} threads`);

const directory = await mkdtemp(join(tmpdir(), 'ufd-alloc-demo-'));
// A deliberately small envelope: 128 MiB, whatever the machine has.
const config = { ram, path: join(directory, 'allocation.db'),
  policy: { version: 'demo', envelope: { ram: 128 * MiB }, leaseMs: 2000 } };
const open = () => createAllocationAuthority({ path: config.path, policy: config.policy,
  inventory: async () => ({ observedAt: Date.now(), source: 'demo', resources: { ram } }) });

try {
  const [training, inference] = await Promise.all([consumer(config), consumer(config)]);
  say('REAL', `two processes: training ${training.pid}, inference ${inference.pid}`);
  const ask = (process_, owner, extra) => process_.send('request', { owner, key: owner, bytes: 96 * MiB, ...extra });
  const [a, b] = await Promise.all([ask(training, 'training', { ifUnavailable: 'queue' }),
    ask(inference, 'inference', { ifUnavailable: 'queue' })]);
  say('REAL', `asked at once, 96 MiB each: training ${a.state}, inference ${b.state}`);
  const [first, second, one, two] = a.state === 'reserved'
    ? [training, inference, 'training', 'inference'] : [inference, training, 'inference', 'training'];
  expect((await first.send('start', { key: one })).state, 'active');
  say('REAL', `${one}: active; release without confirmed stop -> ` +
    expect((await first.send('release', { key: one })).state, 'releasing'));
  say('REAL', `${two} is still ${expect((await second.send('inspect', { key: two })).state, 'queued')}`);
  expect((await first.send('release', { key: one, stopped: true })).state, 'released');
  say('REAL', `${one}: stop confirmed and released; ${two} -> ` +
    expect((await second.send('inspect', { key: two })).state, 'reserved'));

  expect((await second.send('start', { key: two })).state, 'active');
  await second.kill();
  await wait(2500);
  const again = `${one}-again`;
  expect((await ask(first, one, { key: again, ifUnavailable: 'queue' })).state, 'queued');
  let authority = open();
  say('REAL', `${two} killed without releasing; after its lease: ` +
    expect(authority.listReservations({ owner: two })[0].state, 'unknown') + ', and the new request stays queued');
  authority.close();

  authority = open();
  say('REAL', `authority reopened: ${authority.listReservations().map((r) => `${r.owner}=${r.state}`).join(' ')}`);
  authority.verifyHistory();
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const report = await authority.reconcile({ probe: async (r) =>
    (r.owner === two && !alive(second.pid) ? 'stopped' : 'unknown') });
  say('REAL', `reconciled with evidence (process ${second.pid} is gone): ` +
    `${expect(report.released.length, 1)} released`);
  say('REAL', `waiting request now: ${expect((await first.send('inspect', { key: again })).state, 'reserved')}`);
  const counted = (await authority.getAvailableCapacity()).resources.ram.reserved;
  say('REAL', `reserved: ${expect(counted, 96 * MiB) / MiB} MiB; history: ` +
    `${authority.getAllocationHistory().length} chained events, all local (none anchored)`);
  say('PREPARED', 'GPU, parallel strategies, remote resources: represented, not executed');
  authority.close();
  await first.end();
} finally {
  killAll();
  await rm(directory, { recursive: true, force: true }).catch(() => {});
}
