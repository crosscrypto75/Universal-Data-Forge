// Metric registry. A metric has one unit and one direction; values are never converted.
import { ensure } from './errors.mjs';

const define = (unit, better, { min = 0, max = null, hardware = false } = {}) =>
  Object.freeze({ unit, better, min, max, hardware });
const ratio = define('ratio', 'higher', { max: 1 });
const errorRate = define('ratio', 'lower', { max: null });
const timed = (unit, better = 'lower') => define(unit, better, { hardware: true });

const builtin = {
  accuracy: ratio, precision: ratio, recall: ratio, f1: ratio, balanced_accuracy: ratio,
  loss: define('nats', 'lower'),
  mae: define('target', 'lower'), mse: define('target^2', 'lower'), rmse: define('target', 'lower'),
  r2: define('ratio', 'higher', { min: null, max: 1 }),
  training_time_s: timed('s'), latency_mean_ms: timed('ms'), latency_p50_ms: timed('ms'),
  latency_p95_ms: timed('ms'), throughput_per_s: timed('items/s', 'higher'),
  ram_peak_bytes: timed('bytes'), vram_peak_bytes: timed('bytes'), energy_j: timed('J'),
  model_size_bytes: define('bytes', 'lower'),
  // The currency has no default unit: the protocol must name it.
  cost: define(null, 'lower', { hardware: true }),
  token_accuracy: ratio, exact_match: ratio, bleu: ratio, wer: errorRate, cer: errorRate,
  perplexity: define('ratio', 'lower', { min: 1 }), map_50: ratio, mean_iou: ratio,
};

export function metricRegistry(extensions = {}) {
  const table = new Map(Object.entries(builtin));
  for (const [id, spec] of Object.entries(extensions)) {
    ensure(/^[a-z][a-z0-9_.-]{0,63}$/.test(id) && !table.has(id), 'invalid-metric', id);
    ensure(spec && ['higher', 'lower'].includes(spec.better) && typeof spec.unit === 'string' &&
      spec.unit, 'invalid-metric', id);
    table.set(id, define(spec.unit, spec.better, spec));
  }
  return table;
}

export const inRange = (spec, value) => Number.isFinite(value) &&
  (spec.min === null || value >= spec.min) && (spec.max === null || value <= spec.max);
