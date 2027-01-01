// SIMULATED clock and inventory; the store is a real SQLite file in a temporary folder.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAllocationAuthority } from '../src/resource-allocation/index.mjs';

export const GiB = 1024 ** 3;
export const policy = (extra = {}) => ({ version: '1', envelope: { ram: 1000, cpu: 4000, storage: 1000,
  'slots:jobs': 2, 'gpu:a': 2, 'gpu:b': 2, 'vram:a': 8 * GiB, 'vram:b': 24 * GiB }, margins: { ram: 0 }, ...extra });

export const world = (now) => ({ observedAt: now, source: 'simulated', resources: {
  ram: { total: 1000, available: 1000 }, cpu: { total: 4000 }, storage: { total: 1000, available: 1000 },
  'gpu:a': { total: 2 }, 'gpu:b': { total: 2 }, 'vram:a': { total: 8 * GiB, available: 8 * GiB },
  'vram:b': { total: 24 * GiB, available: 24 * GiB } },
devices: { a: { memoryType: 'dedicated', runtimes: ['cuda'] }, b: { memoryType: 'dedicated', runtimes: ['cuda'] } } });

export const binding = { engine: { id: 'engine', version: '1' }, architecture: { id: 'linear', revision: 'r1' } };
export const request = (key, extra = {}) => ({ owner: 'training', key, consumer: 'training', task: 'task',
  workload: 'training', ...binding, demands: { ram: { min: 600 } }, ...extra });

export async function setup({ policy: extra, patch, ...options } = {}) {
  const path = join(await mkdtemp(join(tmpdir(), 'ufd-alloc-')), 'allocation.db');
  let now = Date.parse('2027-01-01T00:00:00Z');
  const state = { patch: patch ?? ((i) => i), down: false };
  const config = { path, policy: policy(extra), clock: () => now, isOperator: (n) => n === 'alice',
    inventory: async () => {
      if (state.down) throw Error('down');
      return state.patch(world(now));
    }, ...options };
  const opened = [];
  const open = (more = {}) => {
    const authority = createAllocationAuthority({ ...config, ...more });
    opened.push(authority);
    return authority;
  };
  const authority = open();
  const advance = (ms) => { now += ms; };
  const proof = (r) => ({ id: r.id, owner: r.owner, token: r.token });
  /** Reserved, activated and confirmed. */
  async function active(key, extra_) {
    const r = await authority.requestReservation(request(key, extra_));
    await authority.activateReservation({ ...proof(r), binding: { ...binding, devices: r.devices } });
    authority.confirmActivation(proof(r));
    return r;
  }
  return { path, state, config, authority, open, advance, proof, active, close: () => opened.forEach((a) => {
    try { a.close(); } catch { /* already closed */ }
  }) };
}
