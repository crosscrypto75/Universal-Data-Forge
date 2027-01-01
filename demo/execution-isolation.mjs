// Real sandboxes on this machine; the reservation authority is UFD-014 when its worktrees directory is given
// (node demo/execution-isolation.mjs [ufd-worktrees]), otherwise a clearly SIMULATED one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSandboxManager, linuxAdapter, SECURE_REQUIREMENTS, windowsAdapter } from '../src/execution-isolation/index.mjs';
import { architecture, engine, fakeReservations, request, workspace } from '../test-support/execution-isolation-fixtures.mjs';
import { windowsPolicy } from '../test-support/sandbox-programs.mjs';

const show = (title, value) => console.log(`\n## ${title}\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`);
const siblings = process.argv[2];
const MiB = 1024 ** 2;

async function authority(root) {
  if (!siblings) return { port: fakeReservations(), label: 'SIMULATED' };
  const { createAllocationAuthority } = await import(pathToFileURL(join(siblings, 'ufd-014/src/resource-allocation/index.mjs')).href);
  return { label: 'UFD-014', port: createAllocationAuthority({ path: join(root, 'allocation.db'),
    policy: { version: '1', envelope: { ram: 512 * MiB, cpu: 4000 }, margins: { ram: 0 }, maxInventoryAgeMs: 600_000 },
    inventory: async () => ({ observedAt: Date.now(), source: 'simulated',
      resources: { ram: { total: 512 * MiB, available: 512 * MiB }, cpu: { total: 4000 } }, devices: {} }) }) };
}
async function reserve(port, label) {
  if (label === 'SIMULATED') return port.add('res-demo');
  return port.requestReservation({ owner: 'training', key: 'demo', consumer: 'training', task: 'demo',
    workload: 'training', engine, architecture, demands: { ram: { min: 256 * MiB } } });
}

async function run(name, adapter, policy, commands) {
  const space = await workspace();
  await mkdir(join(space.root, 'data'), { recursive: true });
  const { port, label } = await authority(space.root);
  const manager = createSandboxManager({ dataDir: space.dataDir, adapter, reservations: port, policy: policy(space.root) });
  try {
    const found = await manager.capabilities();
    show(`${name}: capabilities`, Object.fromEntries(Object.entries(found).map(([k, v]) => [k, v.status])));
    const held = await reserve(port, label);
    const wanted = request('demo', { reservation: { id: held.id, owner: 'training', fence: held.fence } });
    const { id } = await manager.prepare(wanted);
    await manager.start(id, { token: held.token });
    for (const command of commands) manager.send(id, command);
    await new Promise((res) => setTimeout(res, 1500));
    show(`${name}: output`, manager.output(id).replaceAll('\0', '').trim());
    const end = await manager.requestStop(id, { timeoutMs: 30_000 });
    assert.equal(end.state, 'stopped');
    assert.equal(end.release, 'done');
    show(`${name}: confirmed stop, then release (${label} authority)`, { evidence: end.exit.evidence, release: end.release,
      applied: end.restrictions.limits, network: end.restrictions.network, events: manager.history(id).map((e) => e.type) });
  } finally {
    await manager.close();
    port.close?.();
  }
}

if (process.platform === 'win32') {
  await run('Windows Job Object (files and network NOT restricted)', windowsAdapter(), (root) => windowsPolicy(root),
    [JSON.stringify({ op: 'spawn' })]);
  const space = await workspace();
  const strict = createSandboxManager({ dataDir: space.dataDir, adapter: windowsAdapter(), reservations: fakeReservations(),
    policy: windowsPolicy(space.root, { require: SECURE_REQUIREMENTS, network: 'deny' }) });
  await assert.rejects(strict.prepare(request('refused')), (error) => {
    show('Windows with the secure default requirements: refused', error.message);
    return error.code === 'capability-unavailable';
  });
  await strict.close();
}

let linux = process.platform === 'linux' ? 'native' : null;
if (process.platform === 'win32') {
  try { execFileSync('wsl.exe', ['-e', 'bwrap', '--version'], { stdio: 'ignore', timeout: 60_000 }); linux = 'wsl'; } catch { /* absent */ }
}
if (linux) {
  await run('Linux bubblewrap', linuxAdapter({ transport: linux }), (root) => ({ version: 'demo',
    engines: [{ ...engine, command: ['/bin/sh', '-c', 'while IFS= read -r line; do eval "$line"; done'] }],
    limits: { memoryBytes: 128 * MiB, processes: 16, wallMs: 60_000, tempBytes: 4 * MiB },
    readRoots: [join(root, 'data')], writeRoots: [join(root, 'work')] }),
  ['ls / | tr "\\n" " "; echo', 'echo "network devices: $(tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d " ")"',
    '[ -e /etc/passwd ] || echo "host files are not there"']);
} else console.log('\nLinux: bubblewrap is not available here; nothing is shown.');
