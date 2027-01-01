// An engine receives verified bytes, never a path. `simulated` engines run no model.
import { inferBlind, protocol } from '../blind-inference.mjs';
import { samplePng } from '../png-sampling.mjs';
import { digest, ensure, only } from './core.mjs';

const MiB = 1024 ** 2;
const SIDE = 12;
const FEATURES = SIDE * SIDE * 3;

// The one architecture this kernel computes. A model which states none is judged on its shape.
const linear = (m) => [undefined, 'linear', 'ufd-cpu-png'].includes(m.declared.architecture);

/** REAL engine: the restricted CPU process of UFD blind evaluation, for `ufd-cpu-png` models. */
export function cpuPngEngine() {
  const loaded = new Map();
  const model = (instanceId) => {
    ensure(loaded.has(instanceId), 'not-loaded');
    return loaded.get(instanceId);
  };
  return {
    id: 'ufd-cpu-png', version: protocol.engineVersion, simulated: false,
    capabilities: Object.freeze({ formats: ['ufd-json'], modalities: ['image'], devices: ['cpu'],
      isolation: 'restricted-process', maxBatch: 64, maxModelBytes: 2 * MiB, maxItemBytes: 2 * MiB,
      parameters: [], cancel: true, residency: 'process-memory', preprocessing: protocol.feature }),
    // An estimate: one child of at most 48 MiB of heap for each request running at once.
    estimate: ({ concurrency = 1 }) => ({ ramBytes: 128 * MiB * concurrency, basis: 'estimate' }),
    supports: (m) => m.declared.framework === 'ufd-cpu-png' && m.declared.format === 'ufd-json' &&
      String(m.declared.softwareVersion) === protocol.engineVersion && linear(m),
    async load(instanceId, files, model) {
      ensure(!model || linear(model), 'load-failed', 'architecture');
      const weights = files.find((f) => f.role === 'weights');
      ensure(weights, 'load-failed', 'no weights');
      let parsed;
      try { parsed = JSON.parse(weights.bytes.toString('utf8')); } catch { ensure(false, 'load-failed', 'not JSON'); }
      const { classes, weights: values } = parsed;
      ensure(Array.isArray(classes) && classes.length >= 2 && classes.length <= 32 &&
        classes.every((c) => typeof c === 'string') && Array.isArray(values) &&
        values.length === classes.length * (FEATURES + 1) && values.every(Number.isFinite), 'load-failed', 'shape');
      loaded.set(instanceId, { classes, weights: values });
    },
    status: async (instanceId) => (loaded.has(instanceId) ? 'loaded' : 'absent'),
    health: async (instanceId) => loaded.has(instanceId),
    async unload(instanceId) { loaded.delete(instanceId); },
    /** Turns one item into model input, or refuses it. */
    prepare(item) {
      only(item, ['type', 'data'], 'item');
      ensure(item.type === 'image/png' && typeof item.data === 'string', 'invalid-input', 'an image/png in base64');
      ensure(item.data.length <= Math.ceil(2 * MiB / 3) * 4, 'input-too-large');
      let decoded = null;
      try { decoded = samplePng(Buffer.from(item.data, 'base64'), SIDE, SIDE); } catch { /* refused below */ }
      ensure(decoded, 'invalid-input', 'unsupported PNG');
      return Array.from(decoded.pixels);
    },
    async infer(instanceId, prepared, { signal }) {
      const { classes, weights } = model(instanceId);
      const output = await inferBlind({ weights, outputs: classes.length, signal,
        inputs: prepared.map((pixels, i) => ({ id: String(i), pixels })) });
      // The kernel gives a class only: no score is made up.
      return { results: prepared.map((_, i) => ({ kind: 'classification',
        label: classes[output.predictions.get(String(i)).index] })),
      metrics: { sampledPeakRssBytes: output.resources.sampledPeakRssBytes,
        cpuMs: output.resources.inferenceCpuMs } };
    },
  };
}

/** SIMULATED deterministic engine for tests: `behaviour` injects delays and failures. */
export function simulatedEngine({ id = 'simulated', isolation = 'in-process', capabilities = {},
  ramBytes = 10, behaviour = {} } = {}) {
  const loaded = new Set();
  const engine = {
    id, version: '1', simulated: true, loaded, behaviour,
    capabilities: Object.freeze({ formats: ['custom', 'onnx'], modalities: ['text'], devices: ['cpu'], isolation,
      maxBatch: 8, maxModelBytes: MiB, maxItemBytes: 1000, parameters: ['seed'], cancel: true,
      residency: 'process-memory', ...capabilities }),
    estimate: () => ({ ramBytes, basis: 'simulated' }),
    supports: (m) => engine.capabilities.formats.includes(m.declared.format),
    async load(instanceId) {
      await behaviour.load?.();
      loaded.add(instanceId);
    },
    status: async (instanceId) => behaviour.status?.() ?? (loaded.has(instanceId) ? 'loaded' : 'absent'),
    health: async (instanceId) => loaded.has(instanceId),
    async unload(instanceId) {
      await behaviour.unload?.();
      if (!behaviour.stuck) loaded.delete(instanceId);
    },
    prepare(item) {
      only(item, ['type', 'data'], 'item');
      ensure(item.type === 'text/plain' && typeof item.data === 'string', 'invalid-input', 'text/plain');
      ensure(Buffer.byteLength(item.data) <= engine.capabilities.maxItemBytes, 'input-too-large');
      return item.data;
    },
    async infer(instanceId, prepared, { signal, parameters }) {
      await behaviour.infer?.(signal);
      return { results: prepared.map((text) => ({ kind: 'embedding', values: [digest(text).length, text.length],
        ...(parameters.seed === undefined ? {} : { seed: parameters.seed }) })), metrics: {} };
    },
  };
  return engine;
}
