import { parentPort, workerData } from 'node:worker_threads';
import { setImmediate as yieldThread } from 'node:timers/promises';
import { samplePng } from './png-sampling.mjs';

const SIDE = 12;
const FEATURES = SIDE * SIDE * 3;
const STRIDE = FEATURES + 1;
const { classes, config, checkpoint } = workerData;
const weights = checkpoint ? Float64Array.from(checkpoint.weights) : new Float64Array(classes.length * STRIDE);
let cancelled = false;
let pending;
parentPort.on('message', (message) => {
  if (message.type === 'stop') {
    cancelled = true;
    pending?.(null);
  } else if (message.type === 'reply') pending?.(message.sample);
});

function ask(type, fields = {}) {
  if (cancelled) return Promise.resolve(null);
  return new Promise((resolve) => {
    pending = (value) => { pending = null; resolve(value); };
    parentPort.postMessage({ type, ...fields });
  });
}

function randomFor(epoch) {
  let state = (config.seed ^ Math.imul(epoch, 0x9e3779b9)) >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function probability(x) {
  const scores = weightsFor(x);
  const top = Math.max(...scores);
  let sum = 0;
  for (let c = 0; c < scores.length; c++) sum += (scores[c] = Math.exp(scores[c] - top));
  return scores.map((score) => score / sum);
}

function weightsFor(x) {
  const scores = new Float64Array(classes.length);
  for (let c = 0; c < classes.length; c++) {
    const base = c * STRIDE;
    let score = weights[base + FEATURES];
    for (let k = 0; k < FEATURES; k++) score += weights[base + k] * x[k];
    scores[c] = score;
  }
  return scores;
}

async function measure(set, epoch, phase) {
  let correct = 0, loss = 0;
  const byClass = classes.map((name) => ({ name, count: 0, correct: 0 }));
  for (const [index, { x, y }] of set.entries()) {
    const result = probability(x);
    const predicted = result.indexOf(Math.max(...result));
    const hit = Number(predicted === y);
    correct += hit;
    loss -= Math.log(Math.max(1e-12, result[y]));
    byClass[y].count++;
    byClass[y].correct += hit;
    if ((index + 1) % 32 === 0 || index + 1 === set.length) {
      parentPort.postMessage({ type: 'progress', phase, epoch, completed: index + 1, total: set.length });
      await yieldThread();
      if (cancelled) return null;
    }
  }
  return { count: set.length, loss: loss / set.length, accuracy: correct / set.length, byClass };
}

async function run() {
  const train = [], validation = [];
  let sample;
  while ((sample = await ask('sample'))) {
    const decoded = samplePng(Buffer.from(sample.bytes), SIDE, SIDE);
    if (!decoded) throw new Error('Unsupported PNG dimensions, encoding or structure for item ' + sample.id);
    const data = { x: Float32Array.from(decoded.pixels, (p) => (p - 127.5) / 127.5), y: classes.indexOf(sample.category) };
    if (data.y < 0) throw new Error('Unknown class in approved samples');
    (sample.partition === 'train' ? train : validation).push(data);
    parentPort.postMessage({ type: 'progress', phase: 'loading', completed: train.length + validation.length,
      total: workerData.expectedFiles });
  }
  if (cancelled) return;
  if (!train.length || !validation.length || train.length + validation.length !== workerData.expectedFiles)
    throw new Error('Approved samples are incomplete');
  const order = train.map((_, index) => index);
  const gradient = new Float64Array(weights.length);
  for (let epoch = (checkpoint?.epoch ?? 0) + 1; epoch <= config.epochs; epoch++) {
    const random = randomFor(epoch);
    for (let n = 0; n < order.length; n++) order[n] = n;
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (let start = 0; start < train.length; start += config.batchSize) {
      gradient.fill(0);
      const end = Math.min(start + config.batchSize, train.length);
      for (let n = start; n < end; n++) {
        const { x, y } = train[order[n]];
        const result = probability(x);
        for (let c = 0; c < classes.length; c++) {
          const error = result[c] - Number(c === y);
          const base = c * STRIDE;
          for (let k = 0; k < FEATURES; k++) gradient[base + k] += error * x[k];
          gradient[base + FEATURES] += error;
        }
      }
      const scale = config.learningRate / (end - start);
      for (let k = 0; k < weights.length; k++) weights[k] -= scale * gradient[k];
      parentPort.postMessage({ type: 'progress', phase: 'training', epoch, completed: end, total: train.length });
      await yieldThread();
      if (cancelled) return;
    }
    const training = await measure(train, epoch, 'trainingMetrics');
    if (!training) return;
    const evaluation = await measure(validation, epoch, 'validation');
    if (!evaluation) return;
    const metrics = { epoch, training, validation: evaluation };
    await ask('checkpoint', { epoch, weights: Array.from(weights), metrics });
    if (cancelled) return;
  }
}

try {
  await run();
  parentPort.postMessage({ type: cancelled ? 'cancelled' : 'complete' });
} catch (error) {
  parentPort.postMessage({ type: 'failure', message: error.message });
} finally {
  parentPort.close();
}
