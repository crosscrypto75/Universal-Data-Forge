// Adapter for a UFD-012 registry instance. Nothing of that registry is kept here.
import { ensure } from './core.mjs';

export function ufdRegistryPort(registry) {
  return {
    /** A channel reference alone authorises nothing: the registry re-runs its gates in resolve(). */
    async describe(revisionId, channel) {
      const r = await registry.show(revisionId);
      let approval = ['approved'].includes(r.state) ? 'approved'
        : ['qualifying', 'qualified', 'unverified', 'registered'].includes(r.state) ? 'pending' : r.state;
      if (approval === 'approved') {
        if (!channel) approval = 'no-channel';
        else {
          const resolved = await registry.resolve(r.modelId, channel);
          // The gates of the channel apply to the revision it points to.
          approval = resolved.revisionId !== revisionId ? 'not-current'
            : resolved.usable ? 'approved' : 'stale';
        }
      }
      return { revisionId: r.id, modelId: r.modelId, approval, restrictions: r.restrictions,
        artifacts: r.artifacts, declared: r.declared };
    },
    async resolve(modelId, channel) {
      const resolved = await registry.resolve(modelId, channel);
      ensure(resolved.usable, 'not-authorised', resolved.reasons.join(', '));
      return resolved.revisionId;
    },
  };
}
