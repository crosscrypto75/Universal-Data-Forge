import { availableParallelism, cpus, freemem, totalmem } from 'node:os';
import { check } from './dataset-library.mjs';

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

export function computeRegistry() {
  return {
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
