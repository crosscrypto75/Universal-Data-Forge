import { availableParallelism, cpus, freemem, totalmem } from 'node:os';
import { check } from './dataset-library.mjs';
import { defaultProviders, deviceEstimate, discover, fromRemoteInventory, planResources } from './resource-planner/index.mjs';

const maxWallSeconds = 3600;
const local = {
  id: 'local', version: '1', category: 'local', available: true,
  resources: [{ id: 'cpu', device: 'cpu', kind: 'cpu' }],
  unavailableKinds: ['gpu'],
  capabilities: {
    execution: 'ufd-local-worker/v1', checkpointStorage: 'local',
    partitions: ['train', 'validation'], remoteTransfer: false,
  },
  limits: { concurrentJobs: 1, maxWallSeconds },
};

const catalog = [
  local,
  { id: 'private-server', category: 'private-server', available: false, resources: [] },
  { id: 'external-gpu', category: 'external-gpu', available: false, resources: [] },
];

export const wallBudgetExceeded = new Error('Compute wall-clock budget exceeded');

export function computeRegistry({ storagePath, engineStatus } = {}) {
  let localInventory;
  return {
    async advice({ providerId, workload, safetyMargin }, { approved, remoteInventory, includePrivate = false }) {
      let snapshot;
      if (providerId === 'local') {
        if (!localInventory || Date.now() - localInventory.at >= 30_000) {
          const at = Date.now();
          const value = discover(defaultProviders({ storagePath, engineStatus })).then(({ providers, ...inventory }) => ({ inventory, providers }));
          localInventory = { at, value };
        }
        snapshot = await localInventory.value;
      } else {
        check(providerId === 'private-server' && remoteInventory, 'The SSH inventory is unavailable');
        snapshot = { inventory: fromRemoteInventory(remoteInventory), providers: [] };
      }
      const { inventory } = snapshot;
      if (includePrivate) return { inventory, approvedResources: approved };
      const plan = workload ? planResources({ inventory, workload, safetyMargin }) : null;
      const accelerators = inventory.accelerators.map(({ stableId, poolId, ...facts }) => facts);
      const { poolId, ...memory } = inventory.memory;
      const contradictions = inventory.conflicts.map(({ field, deviceId, property, reason }) =>
        ({ field, deviceId, property, reason }));
      return { providerId, inventory: { ...inventory, memory, accelerators, conflicts: contradictions },
        approvedResources: approved, probes: snapshot.providers,
        plan: plan ? { ...plan, contradictions,
          devices: plan.assessments.map(({ target }) => ({ ...deviceEstimate(plan, target),
            usableByComputeManager: target === 'cpu' && approved.some(({ device, engines }) => device === 'cpu' && engines?.length) })) } : null };
    },
    providers() {
      return catalog.map((provider) => provider === local ? {
        ...provider,
        resources: local.resources.map((resource) => ({
          ...resource, name: cpus()[0]?.model ?? null, availableThreads: availableParallelism(),
          memory: { totalBytes: totalmem(), freeBytes: freemem() },
        })),
      } : provider);
    },

    select(request = {}, device = 'cpu') {
      check(request && typeof request === 'object' && !Array.isArray(request) &&
        Object.keys(request).every((key) => ['providerId', 'resourceId', 'maxWallSeconds'].includes(key)),
      'Invalid compute selection');
      const { providerId = local.id, resourceId = device, maxWallSeconds: seconds = maxWallSeconds } = request;
      const provider = catalog.find((entry) => entry.id === providerId);
      check(provider?.available, 'The selected compute provider is unavailable');
      const resource = provider.resources.find((entry) => entry.id === resourceId && entry.device === device);
      check(resource, 'Choose a compatible compute resource and device');
      check(Number.isInteger(seconds) && seconds >= 1 && seconds <= provider.limits.maxWallSeconds,
        'Compute wall-clock budget must be between 1 and ' + provider.limits.maxWallSeconds + ' seconds');
      return { providerId, providerVersion: provider.version, resourceId, maxWallSeconds: seconds };
    },

    async run(allocation, controller, execute) {
      const timer = setTimeout(() => controller.abort(wallBudgetExceeded), allocation.maxWallSeconds * 1000);
      timer.unref();
      try {
        controller.signal.throwIfAborted();
        return await execute(controller.signal);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
