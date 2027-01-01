// Reference form of the reservation authority contract: reserve(request) and release(leaseId), atomic.
// It only hands out a budget the host has explicitly set aside for it. Training does not use it yet, so
// that budget must be left out of what training may take.
import { digest, ensure, positive, token } from './core.mjs';
import { memoryStore } from './store.mjs';

export function budgetResourceAuthority({ budget, store = memoryStore(() => ({ leases: {} })) } = {}) {
  const limits = { ramBytes: budget?.ramBytes, vramBytes: budget?.vramBytes ?? {} };
  const print = ({ owner, ramBytes, device = 'cpu', vramBytes, identity }) =>
    digest({ owner, ramBytes, device, vramBytes: vramBytes ?? null, identity: identity ?? null });
  return {
    /** Read only: true while exactly this request is held under this key. */
    async confirm(request) {
      return (await store.read()).leases[request.leaseId]?.fingerprint === print(request);
    },
    async reserve({ leaseId, owner, ramBytes, device = 'cpu', vramBytes, identity }) {
      token(leaseId, 'leaseId');
      // An unknown figure is never treated as zero.
      if (!positive(limits.ramBytes)) return { granted: false, reason: 'unknown-capacity' };
      if (!positive(ramBytes)) return { granted: false, reason: 'unknown-requirement' };
      if (device !== 'cpu' && (!positive(vramBytes) || !positive(limits.vramBytes[device])))
        return { granted: false, reason: 'unknown-accelerator' };
      // The same key with the same request is a replay; with any other request it is a conflict.
      const fingerprint = print({ owner, ramBytes, device, vramBytes, identity });
      return store.transaction((s) => {
        const existing = s.leases[leaseId];
        if (existing) {
          if (existing.fingerprint === fingerprint) return { granted: true, reason: 'lease-replayed', lease: existing };
          return { granted: false, reason: existing.owner === owner ? 'lease-conflict' : 'lease-taken' };
        }
        // A key already given back is closed: a request arriving late does not take capacity again.
        if (s.closed?.includes(leaseId)) return { granted: false, reason: 'lease-closed' };
        const held = Object.values(s.leases);
        if (held.reduce((a, l) => a + l.ramBytes, 0) + ramBytes > limits.ramBytes)
          return { granted: false, reason: 'insufficient-ram' };
        // One holder per accelerator: memories of devices are never added.
        if (device !== 'cpu' && (held.some((l) => l.device === device) || vramBytes > limits.vramBytes[device]))
          return { granted: false, reason: 'accelerator-busy' };
        const lease = { owner, ramBytes, device, ...(device === 'cpu' ? {} : { vramBytes }), fingerprint,
          ...(identity ? { identity } : {}) };
        s.leases[leaseId] = lease;
        return { granted: true, lease };
      });
    },
    async release(leaseId, owner) {
      return store.transaction((s) => {
        const lease = s.leases[leaseId];
        ensure(!lease || lease.owner === owner, 'not-authorised', 'the lease belongs to another owner');
        s.closed = [...(s.closed ?? []).filter((id) => id !== leaseId), leaseId].slice(-10_000);
        delete s.leases[leaseId];
        return Boolean(lease);
      });
    },
    held: async () => (await store.read()).leases,
  };
}
