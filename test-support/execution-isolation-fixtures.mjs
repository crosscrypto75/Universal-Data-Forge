// Light fixtures. `setup` uses the SIMULATED adapter unless another is given; the journal and files are real.
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandboxManager, modelReference, simulatedAdapter } from '../src/execution-isolation/index.mjs';

export const sha = (text) => createHash('sha256').update(text).digest('hex');
export const engine = { id: 'engine', version: '1' };
export const architecture = { id: 'linear', revision: 'r1' };

/** SIMULATED reservation authority with the shape of UFD-014. */
export function fakeReservations({ grants = { ram: 256 * 1024 ** 2, cpu: 1000 } } = {}) {
  const table = new Map();
  const calls = [];
  const fail = (code) => { throw Object.assign(Error(code), { code }); };
  const find = (id) => table.get(id) ?? fail('unknown-reservation');
  const owned = ({ id, owner, token }) => {
    const r = find(id);
    if (r.owner !== owner || r.token !== token) fail('not-owner');
    return r;
  };
  const port = {
    calls, table, down: new Set(),
    add(id, model, extra = {}) {
      const r = { id, owner: 'training', token: `token-${id}`, fence: 0, state: 'reserved', grants: { ...grants },
        devices: [], leaseUntil: Date.now() + 60_000,
        binding: { engine, architecture, reference: model ? modelReference(model) : null }, ...extra };
      table.set(id, r);
      return r;
    },
  };
  const op = (name, run) => async (...args) => {
    calls.push(name);
    if (port.down.has(name)) fail('store-busy');
    return structuredClone(run(...args));
  };
  port.inspectReservation = op('inspect', (id, { owner }) => {
    const { token, ...r } = find(id);
    return { ...r, ...(owner === r.owner ? { token } : {}) };
  });
  port.activateReservation = op('activate', (p) => Object.assign(owned(p), { state: 'activating' }));
  port.confirmActivation = op('confirm', (p) => Object.assign(owned(p), { state: 'active' }));
  port.renewReservation = op('renew', (p) => owned(p));
  port.releaseReservation = op('release', ({ stopped, ...p }) => Object.assign(owned(p), { state: stopped ? 'released' : 'releasing' }));
  return port;
}

export const basePolicy = (root, extra = {}) => ({ version: '1', engines: [{ ...engine, command: [process.execPath, '-e', '0'] }],
  readRoots: [join(root, 'data')], writeRoots: [join(root, 'work')], ...extra });

export async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'ufd-sandbox-'));
  await mkdir(join(root, 'data'), { recursive: true });
  await mkdir(join(root, 'work'), { recursive: true });
  await writeFile(join(root, 'data', 'weights.json'), '{"w":1}');
  const model = { id: 'model', revision: '3', format: 'json',
    files: [{ name: 'weights.json', path: join(root, 'data', 'weights.json'), sha256: sha('{"w":1}') }] };
  return { root, model, dataDir: join(root, 'supervisor') };
}

export const request = (key, extra = {}) => ({ owner: 'training', key, engine, architecture,
  reservation: { id: `res-${key}`, owner: 'training', fence: 0 }, ...extra });

export async function setup({ policy, adapter = simulatedAdapter(), reservations = fakeReservations(), manager: options } = {}) {
  const space = await workspace();
  const config = { dataDir: space.dataDir, policy: basePolicy(space.root, { acceptSimulated: true, ...policy }),
    adapter, reservations, isOperator: (n) => n === 'alice', ...options };
  const manager = createSandboxManager(config);
  /** Reserved, prepared and started. */
  async function started(key, extra = {}) {
    const held = reservations.add(`res-${key}`, extra.model);
    const prepared = await manager.prepare(request(key, extra));
    await manager.start(prepared.id, { token: held.token });
    return { id: prepared.id, held, handle: adapter.launched?.at(-1) };
  }
  return { ...space, manager, adapter, reservations, config, started };
}
