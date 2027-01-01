// Adapter for the existing Training Manager, through its loopback HTTP API. Nothing is modified.
import { createHash } from 'node:crypto';
import { canonical, ensure } from './core.mjs';
import { datasetBinding } from '../provenance/run-manifest.mjs';

export function loopbackClient(baseUrl) {
  const url = new URL(baseUrl);
  ensure(['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) && url.protocol === 'http:',
    'invalid-engine', 'the Training Manager is only reached on the loopback interface');
  async function call(path, body, binary) {
    const response = await fetch(new URL(`/api/${path}`, url), {
      signal: AbortSignal.timeout(60_000), redirect: 'error',
      ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body) }) });
    if (!response.ok) {
      const message = (await response.json().catch(() => ({}))).error ?? '';
      throw Object.assign(new Error(`Training Manager answered ${response.status}`), {
        status: response.status,
        // A 4xx means nothing was created; a busy manager can be asked again later.
        definite: response.status >= 400 && response.status < 500,
        retryable: /another|already|active|insufficient available system memory/i.test(message) });
    }
    return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
  }
  return { get: (path) => call(path), post: (path, body) => call(path, body), bytes: (path) => call(path, undefined, true) };
}

const states = { complete: 'completed', failed: 'failed', cancelled: 'cancelled', interrupted: 'interrupted',
  preparing: 'running', training: 'running', running: 'running', cancelling: 'running' };

const SETTINGS = ['epochs', 'batchSize', 'learningRate', 'augmentation', 'classBalance', 'abstentionTarget',
  'criticalConfusion', 'inputSize', 'accumulation', 'context', 'rank', 'alpha', 'dropout', 'targetModules'];

/**
 * `target` fixes the dataset side: { folder, splitId, engine, classes, device }.
 * `parameterNames` maps every planned parameter to a Training Manager setting.
 * `architecture` ({ id, version? }) is the only planned architecture this target serves; by default
 * the one named like the engine.
 */
export function ufdTrainingEngine({ client, target, parameterNames, architecture = { id: target.engine } }) {
  // Two planned names for one setting would silently keep only one value.
  const targets = Object.values(parameterNames);
  ensure(new Set(targets).size === targets.length, 'ambiguous-parameter', 'parameterNames');
  const served = (request) => request.architecture?.id === architecture.id &&
    request.architecture?.version === architecture.version;
  // The Training Manager ignores names it does not know, and the seed comes from the plan.
  for (const name of Object.values(parameterNames))
    ensure(SETTINGS.includes(name), 'unsupported-parameter', name);
  const settings = (request) => {
    const config = { seed: request.seed };
    for (const [name, value] of Object.entries(request.config)) {
      // A parameter the engine would ignore must not be dropped silently.
      ensure(Object.hasOwn(parameterNames, name), 'unsupported-parameter', name);
      config[parameterNames[name]] = value;
    }
    return config;
  };
  const body = (request) => ({ ...target, config: settings(request),
    compute: { providerId: 'local', resourceId: target.device, maxWallSeconds: Math.min(3600, request.maxSeconds) } });
  const matches = (run, request) => {
    const config = settings(request);
    return run.folder === target.folder && run.splitId === target.splitId && run.engine === target.engine &&
      canonical(run.classes) === canonical(target.classes) &&
      Object.entries(config).every(([key, value]) => run.config?.[key] === value);
  };

  return {
    id: 'ufd-training-manager', version: '1',
    binding: Object.freeze({ architecture: Object.freeze({ ...architecture }), engine: target.engine }),
    // No idempotency key exists, and a run list cannot prove that a request was never received.
    capabilities: Object.freeze({ idempotency: false, reliableLookup: false, stop: true, resume: true,
      maxConcurrent: 1, telemetry: Object.freeze({ seconds: 'wall-clock', cost: false, perAttempt: true }) }),
    async validate(request) {
      if (request.device !== target.device) return { ok: false, reason: 'device-not-served' };
      if (!served(request)) return { ok: false, reason: 'architecture-not-served' };
      try { settings(request); } catch (error) { return { ok: false, reason: error.code }; }
      const { engines } = await client.get('training/engines');
      const found = engines.find((e) => e.id === target.engine);
      return found?.runnable && found.devices.includes(target.device)
        ? { ok: true } : { ok: false, reason: 'engine-not-runnable' };
    },
    async submit(request) {
      // Recovery submits without validating first.
      if (!served(request)) throw Object.assign(new Error('architecture-not-served'), { definite: true });
      const run = await client.post('training/runs', body(request));
      return { runId: run.id };
    },
    async find(_key, request, { since, claimed }) {
      const runs = (await client.get('training/runs')).filter((run) => !claimed.includes(run.id) &&
        Date.parse(run.createdAt) >= Date.parse(since) && matches(run, request));
      return runs.length === 1 ? { status: 'found', runId: runs[0].id }
        : { status: runs.length ? 'ambiguous' : 'absent' };
    },
    async status(runId) {
      let run;
      try { run = await client.get(`training/runs/${encodeURIComponent(runId)}`); } catch (error) {
        if (error.definite) return { state: 'unknown' };
        throw error;
      }
      const validation = run.provenance?.dataset.partitions.find((p) => p.partition === 'validation');
      const end = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
      const began = Date.parse(run.provenance?.attempts.at(-1)?.observedAt ?? run.createdAt);
      return {
        state: states[run.status] ?? 'unknown',
        failure: run.status === 'failed' ? 'training-failed' : undefined,
        epochs: (run.metrics ?? []).map((point) => ({ epoch: point.epoch, metrics: Object.fromEntries(
          Object.entries(point.validation).filter(([k, v]) => ['accuracy', 'loss'].includes(k) && Number.isFinite(v))) })),
        evaluationSha256: validation?.sha256,
        // Wall clock of the current attempt. The Training Manager records no cost.
        elapsedSeconds: Math.max(0, (end - began) / 1000),
        checkpointSha256: run.checkpoint?.sha256, artifactSha256: run.artifact?.sha256,
        executed: { config: run.config, engineVersion: run.engineVersion, engine: run.engine,
          datasetVersion: run.datasetVersion },
      };
    },
    async stop(runId) {
      await client.post(`training/runs/${encodeURIComponent(runId)}/cancel`, {});
    },
    async resume(runId, { request } = {}) {
      if (request && !served(request))
        throw Object.assign(new Error('architecture-not-served'), { definite: true });
      const run = await client.post(`training/runs/${encodeURIComponent(runId)}/resume`, {});
      return { runId: run.id };
    },
    async verifyArtifact(runId, sha256) {
      const bytes = await client.bytes(`training/runs/${encodeURIComponent(runId)}/artifact?type=model`);
      return createHash('sha256').update(bytes).digest('hex') === sha256;
    },
  };
}

/**
 * Split authority backed by UFD's locked splits. `selection` returns `splits.trainingSelection(...)`.
 * It offers no final test: that stays with UFD's blind evaluation.
 */
export function ufdSplitAuthority({ selection, classes, splitId, authorize }) {
  return {
    authorize,
    async split(id, role) {
      if (id !== splitId || !['train', 'validation'].includes(role)) return null;
      const source = await selection();
      if (source.splitId !== splitId) return null;
      const partition = datasetBinding(source, source.rows(classes)).partitions.find((p) => p.partition === role);
      return { role, locked: true, digest: partition.sha256, datasetVersion: source.datasetVersion };
    },
  };
}

/** Capacity from a UFD-009 inventory. A missing figure stays unknown. */
export function capacityFromInventory(inventory) {
  const value = (fact) => fact?.value ?? null;
  return {
    ramBytes: value(inventory.memory?.availableBytes),
    storageBytes: value(inventory.storage?.availableBytes),
    accelerators: (inventory.accelerators ?? []).map((a) => ({ id: a.id, vramBytes: value(a.availableBytes) })),
  };
}
