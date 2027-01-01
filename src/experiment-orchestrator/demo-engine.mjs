// SIMULATED engine: nothing is trained. It exists for tests and the demonstration.
import { digest } from './core.mjs';

export function simulatedEngine({ capabilities = {}, epochs = 3, secondsPerEpoch = 10, cost,
  evaluationSha256, score = (request) => 0.5 + (request.seed % 5) / 100 } = {}) {
  const runs = new Map();
  const keys = new Map();
  const faults = [];
  const artifact = (run) => digest(['artifact', run.id, run.request.config, run.request.seed]);
  const engine = {
    id: 'simulated', version: '1', simulated: true,
    capabilities: { idempotency: true, reliableLookup: true, stop: true, resume: true, maxConcurrent: 8,
      ...capabilities },
    runs,
    /** Makes the next call of `operation` fail. `after` means the effect happened, the answer was lost. */
    fail: (operation, options = {}) => faults.push({ operation, ...options }),
    advance(steps = 1) {
      for (const run of runs.values())
        if (run.state === 'running') {
          run.epoch = Math.min(epochs, run.epoch + steps);
          if (run.epoch === epochs) run.state = 'completed';
        }
    },
    async validate(request) {
      const fault = take('validate');
      return fault ? { ok: false, reason: 'unsupported-configuration' } : { ok: true, request };
    },
    async submit(request, { idempotencyKey }) {
      const fault = take('submit');
      if (fault && !fault.after) throw Object.assign(new Error('submit failed'), fault);
      let id = engine.capabilities.idempotency ? keys.get(idempotencyKey) : undefined;
      if (!id) {
        id = `sim-${runs.size + 1}`;
        runs.set(id, { id, key: idempotencyKey, request: structuredClone(request), state: 'running', epoch: 0 });
        keys.set(idempotencyKey, id);
      }
      if (fault) throw Object.assign(new Error('answer lost'), fault);
      return { runId: id };
    },
    async find(key) {
      return keys.has(key) ? { status: 'found', runId: keys.get(key) } : { status: 'absent' };
    },
    async status(id) {
      if (take('status')) throw new Error('unreachable');
      const run = runs.get(id);
      if (!run) return { state: 'unknown' };
      const final = score(run.request);
      return {
        state: run.state, failure: run.failure,
        epochs: Array.from({ length: run.epoch }, (_, i) =>
          ({ epoch: i + 1, metrics: { accuracy: Number((final - (epochs - i - 1) / 100).toFixed(4)) } })),
        evaluationSha256: run.evaluationSha256 ?? evaluationSha256 ??
          run.request.splits.find((s) => s.role === 'validation').digest,
        elapsedSeconds: run.elapsed ?? run.epoch * secondsPerEpoch,
        ...(cost === undefined ? {} : { cost: cost * run.epoch }),
        ...(run.epoch ? { checkpointSha256: digest(['checkpoint', id, run.epoch]) } : {}),
        ...(run.state === 'completed' ? { artifactSha256: artifact(run) } : {}),
        executed: { config: run.request.config, engineVersion: '1' },
      };
    },
    async stop(id) {
      if (take('stop')) return; // The request is accepted and has no effect yet.
      const run = runs.get(id);
      if (run?.state === 'running') run.state = 'cancelled';
    },
    async resume(id) {
      const run = runs.get(id);
      if (!run || !['cancelled', 'interrupted'].includes(run.state))
        throw Object.assign(new Error('not resumable'), { definite: true });
      run.state = 'running';
      return { runId: id };
    },
    async verifyArtifact(id, sha256) {
      const run = runs.get(id);
      return Boolean(run && !run.corrupted && artifact(run) === sha256);
    },
  };
  function take(operation) {
    const index = faults.findIndex((f) => f.operation === operation);
    return index < 0 ? undefined : faults.splice(index, 1)[0];
  }
  return engine;
}
