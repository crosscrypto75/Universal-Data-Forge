// Reference form of the reservation authority contract: reserve(request) and release(leaseId), atomic.
// It only hands out a budget the host has explicitly set aside for it. Training does not use it yet, so
// that budget must be left out of what training may take.
import { ensure, positive, token } from './core.mjs';
import { memoryStore } from './store.mjs';

export function budgetResourceAuthority({ budget, store = memoryStore(() => ({ leases: {} })) } = {}) {
  const limits = { ramBytes: budget?.ramBytes, vramBytes: budget?.vramBytes ?? {} };
  return {
    async reserve({ leaseId, owner, ramBytes, device = 'cpu', vramBytes }) {
      token(leaseId, 'leaseId');
      // An unknown figure is never treated as zero.
      if (!positive(limits.ramBytes)) return { granted: false, reason: 'unknown-capacity' };
      if (!positive(ramBytes)) return { granted: false, reason: 'unknown-requirement' };
      if (device !== 'cpu' && (!positive(vramBytes) || !positive(limits.vramBytes[device])))
        return { granted: false, reason: 'unknown-accelerator' };
      return store.transaction((s) => {
        const existing = s.leases[leaseId];
        if (existing) return { granted: existing.owner === owner, reason: 'lease-taken', lease: existing };
        const held = Object.values(s.leases);
        if (held.reduce((a, l) => a + l.ramBytes, 0) + ramBytes > limits.ramBytes)
          return { granted: false, reason: 'insufficient-ram' };
        // One holder per accelerator: memories of devices are never added.
        if (device !== 'cpu' && (held.some((l) => l.device === device) || vramBytes > limits.vramBytes[device]))
          return { granted: false, reason: 'accelerator-busy' };
        const lease = { owner, ramBytes, device, ...(device === 'cpu' ? {} : { vramBytes }) };
        s.leases[leaseId] = lease;
        return { granted: true, lease };
      });
    },
    async release(leaseId, owner) {
      return store.transaction((s) => {
        if (!s.leases[leaseId]) return false;
        ensure(s.leases[leaseId].owner === owner, 'not-authorised', 'the lease belongs to another owner');
        delete s.leases[leaseId];
        return true;
      });
    },
    held: async () => (await store.read()).leases,
  };
}
