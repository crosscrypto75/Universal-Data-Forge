import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { freemem } from 'node:os';
import { check } from './dataset-library.mjs';
import { visionWeights } from './vision-weights.mjs';
import { engineRegistry } from './training-engines.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const running = new Set(['preparing', 'running', 'cancelling']);
const hash = (data) => createHash('sha256').update(data).digest('hex');

async function missing(read) {
  try { return await read(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
async function directory(path) {
  const info = await lstat(path);
  check(info.isDirectory() && !info.isSymbolicLink(), 'Training storage directory is invalid');
}
async function trustedRead(path, maxBytes) {
  const info = await lstat(path);
  check(info.isFile() && !info.isSymbolicLink() && info.size <= maxBytes, 'Invalid training artifact');
  return readFile(path);
}
async function publish(path, value) {
  const bytes = Buffer.isBuffer(value) ? value : JSON.stringify(value) + '\n';
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return { bytes: Buffer.byteLength(bytes), sha256: hash(bytes) };
}

function settings(input = {}) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'Invalid training settings');
  const { epochs = 12, batchSize = 8, learningRate = 0.02, seed = 31 } = input;
  check(Number.isInteger(epochs) && epochs >= 1 && epochs <= 30, 'Epochs must be between 1 and 30');
  check(Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 64, 'Batch size must be between 1 and 64');
  check(Number.isFinite(learningRate) && learningRate >= 0.0001 && learningRate <= 0.2,
    'Learning rate must be between 0.0001 and 0.2');
  check(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'Invalid training seed');
  return { epochs, batchSize, learningRate, seed };
}

function log(run, message, details = {}) {
  run.logs.push({ date: new Date().toISOString(), message, ...details });
  run.logs = run.logs.slice(-80);
}

function checkedClasses(source, selected, adapter, config) {
  check(Array.isArray(selected) && selected.length >= 2 && selected.length <= adapter.maxClasses &&
    selected.every((name) => typeof name === 'string') && new Set(selected).size === selected.length,
  'Choose between 2 and ' + adapter.maxClasses + ' distinct classes');
  const chosen = source.classes.filter(({ name }) => selected.includes(name));
  check(chosen.length === selected.length && chosen.every((item) => item.train && item.validation),
    'Each chosen class needs a verified compatible image in training and validation');
  const counts = {
    train: chosen.reduce((n, item) => n + item.train, 0),
    validation: chosen.reduce((n, item) => n + item.validation, 0),
  };
  const total = counts.train + counts.validation;
  check(total <= adapter.maxExamples && total * chosen.length * adapter.features * config.epochs <= 300_000_000,
    'Reduce examples, classes or epochs for this CPU adapter');
  return { classes: chosen.map(({ name }) => name), counts, total };
}

export function trainingService(dataDir, splits, fetchImpl) {
  const root = join(dataDir, '.ufd-training');
  const engines = engineRegistry();
  const weights = visionWeights(dataDir, fetchImpl);
  let active;
  let dispatches = 0;
  let closed = false;
  let stateWrites = Promise.resolve();
  const runPath = (id) => join(root, id);

  async function storage(id) {
    check(typeof id === 'string' && uuid.test(id), 'Invalid training run');
    await directory(root);
    const path = runPath(id);
    await directory(path);
    return path;
  }

  async function save(run) {
    const copied = structuredClone(run);
    const task = stateWrites.then(async () => {
      const path = await storage(copied.id);
      await publish(join(path, 'run.json'), copied);
    });
    stateWrites = task.catch(() => {});
    await task;
  }

  async function get(id) {
    if (active?.run.id === id) return structuredClone(active.run);
    const path = await storage(id);
    const stored = JSON.parse(await trustedRead(join(path, 'run.json'), 1024 ** 2));
    if (running.has(stored.status)) {
      stored.status = 'interrupted';
      stored.progress = null;
      log(stored, 'interrupted');
      await save(stored);
    }
    return stored;
  }

  async function list() {
    const entries = await missing(async () => { await directory(root); return readdir(root, { withFileTypes: true }); });
    const runs = [];
    for (const entry of entries ?? []) {
      if (entry.isDirectory() && uuid.test(entry.name)) {
        const run = await missing(() => get(entry.name));
        if (run) runs.push(run);
      }
    }
    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function summary(folder, engine = 'ufd-cpu-png') {
    const adapter = engines.adapter(engine);
    check(adapter, 'Choose a supported training engine');
    const { samples, ...data } = await splits.trainingSelection(folder, adapter);
    return data;
  }

  async function runEngine(ticket, adapter, source, expectedFiles, checkpoint, pretrained) {
    const { run, controller } = ticket;
    const path = runPath(run.id);
    try {
      run.status = 'running';
      log(run, checkpoint ? 'resumed' : 'started', { epoch: run.completedEpoch });
      await save(run);
      const result = await adapter.run({
        classes: run.classes, config: run.config, checkpoint, weights: pretrained,
        device: run.device, counts: run.counts,
        samples: source.samples(run.classes, controller.signal),
        expectedFiles, signal: controller.signal,
        onProgress: ({ type, ...progress }) => { run.progress = progress; },
        onCheckpoint: async ({ epoch, weights, metrics }) => {
          const file = 'checkpoint-' + epoch + '.json';
          const state = {
            schemaVersion: 1, engine: run.engine, engineVersion: run.engineVersion,
            datasetVersion: run.datasetVersion, splitId: run.splitId,
            classes: run.classes, feature: adapter.needsWeights ? 'resnet18-rgb160-imagenet' : 'rgb-12x12-nearest',
            ...(adapter.needsWeights ? { pretrained: run.pretrained, runtime: run.runtime, device: run.device } : {}),
            config: run.config, epoch, weights,
          };
          const integrity = await publish(join(path, file), state);
          run.checkpoint = { epoch, ...integrity };
          run.completedEpoch = epoch;
          run.metrics.push({ ...metrics, checkpointSha256: integrity.sha256 });
          log(run, 'epoch', { epoch });
          await save(run);
        },
      });
      if (result.cancelled || controller.signal.aborted) {
        run.status = 'cancelled';
        log(run, 'cancelled');
      } else {
        check(run.completedEpoch === run.config.epochs, 'Training stopped before the requested epoch count');
        const weights = await trustedRead(join(path, 'checkpoint-' + run.completedEpoch + '.json'), 1024 ** 2);
        check(hash(weights) === run.checkpoint.sha256, 'Checkpoint failed integrity verification');
        const parsed = JSON.parse(weights);
        const { config, ...model } = parsed;
        const artifact = adapter.artifact ? adapter.artifact(parsed) : { name: 'model.json', data: model };
        const integrity = await publish(join(path, artifact.name), artifact.data);
        run.artifact = adapter.artifact ? { ...integrity, name: artifact.name } : integrity;
        run.status = 'complete';
        log(run, 'complete');
      }
    } catch (error) {
      run.status = controller.signal.aborted ? 'cancelled' : 'failed';
      if (!controller.signal.aborted) run.error = error.message;
      log(run, run.status);
    } finally {
      run.progress = null;
      run.finishedAt = new Date().toISOString();
      try { await save(run); } finally { if (active === ticket) active = undefined; }
    }
  }

  async function launch(input, resumeId) {
    check(!closed && !active, 'Another local training run is active');
    const ticket = { controller: new AbortController(), run: {} };
    const previous = resumeId ? await get(resumeId) : null;
    check(!closed && !active, 'Another local training run is active');
    active = ticket;
    dispatches++;
    try {
      const adapter = engines.adapter(previous?.engine ?? input.engine);
      const device = previous?.device ?? input.device;
      check(adapter, 'Choose an approved training adapter');
      const status = adapter.needsWeights ? (await engines.status()).engines.find((item) => item.id === adapter.id) : null;
      check(adapter.needsWeights ? status?.runnable && status.devices.includes(device) : device === 'cpu',
        'Choose a detected compatible training device');
      const runtime = adapter.needsWeights ? status.runtime : null;
      const pretrained = adapter.needsWeights ? await weights.verified(previous?.pretrained?.id ?? input.weightsId) : null;
      check(freemem() >= adapter.minFreeMemory, 'Insufficient available system memory for training');
      const config = previous?.config ?? settings(input.config);
      check(!adapter.maxBatch || config.batchSize <= adapter.maxBatch, 'Batch size exceeds this adapter limit');
      const source = await splits.trainingSelection(previous?.folder ?? input.folder, adapter);
      check(source.splitId === (previous?.splitId ?? input.splitId), 'Confirm the currently locked dataset split');
      const chosen = checkedClasses(source, previous?.classes ?? input.classes, adapter, config);
      let checkpoint;
      if (previous) {
        check(adapter.resume && adapter.version === previous.engineVersion &&
          ['interrupted', 'cancelled'].includes(previous.status) &&
          previous.checkpoint && previous.completedEpoch <= previous.config.epochs &&
          previous.datasetVersion === source.datasetVersion, 'This run has no compatible checkpoint to resume');
        const bytes = await trustedRead(join(await storage(resumeId),
          'checkpoint-' + previous.completedEpoch + '.json'), 1024 ** 2);
        check(hash(bytes) === previous.checkpoint.sha256, 'Checkpoint failed integrity verification');
        checkpoint = JSON.parse(bytes);
        if (pretrained) check(checkpoint.pretrained?.sha256 === pretrained.item.sha256 &&
          checkpoint.device === device && JSON.stringify(checkpoint.runtime) === JSON.stringify(runtime),
          'PyTorch runtime, device or pretrained weights changed since the checkpoint');
        check(checkpoint.epoch === previous.completedEpoch && checkpoint.engine === adapter.id &&
          checkpoint.splitId === source.splitId && JSON.stringify(checkpoint.classes) === JSON.stringify(chosen.classes) &&
          checkpoint.weights.length === chosen.classes.length * (adapter.features + 1) &&
          checkpoint.weights.every(Number.isFinite), 'Incompatible checkpoint');
      } else {
        await mkdir(root, { recursive: true });
        await directory(root);
      }
      const now = new Date().toISOString();
      const run = previous ?? {
        schemaVersion: 1, id: randomUUID(), createdAt: now, engine: adapter.id, engineVersion: adapter.version,
        task: adapter.task, device, folder: source.folder, splitId: source.splitId,
        ...(pretrained ? { pretrained: pretrained.item, runtime } : {}),
        datasetVersion: source.datasetVersion, classes: chosen.classes, counts: chosen.counts,
        ignoredOutsideAdapter: source.excluded, config,
        completedEpoch: 0, metrics: [], logs: [],
      };
      if (!previous) await mkdir(runPath(run.id), { mode: 0o700 });
      Object.assign(run, { status: 'preparing', progress: null, finishedAt: null, error: null });
      ticket.run = run;
      await save(run);
      void runEngine(ticket, adapter, source, chosen.total, checkpoint, pretrained).catch((error) => {
        // Keeping in-memory failure evidence does not claim the run was persisted.
        run.status = 'failed';
        run.error = 'Could not persist training state: ' + error.message;
      });
      return structuredClone(run);
    } catch (error) {
      if (active === ticket) active = undefined;
      throw error;
    }
  }

  async function cancel(id) {
    check(active?.run.id === id && running.has(active.run.status), 'Training run is not active');
    const { run, controller } = active;
    if (!controller.signal.aborted) {
      run.status = 'cancelling';
      log(run, 'cancelRequested');
      const saved = save(run);
      controller.abort();
      await saved;
    }
    return structuredClone(run);
  }

  async function artifact(id, type, epoch) {
    const run = await get(id);
    let file;
    let expected;
    if (type === 'model') {
      check(run.status === 'complete' && run.artifact, 'No trained model artifact');
      file = run.artifact.name === 'model.safetensors' ? 'model.safetensors' : 'model.json';
      expected = run.artifact.sha256;
    } else {
      check(type === 'checkpoint' && Number.isInteger(epoch) && epoch > 0 && epoch <= run.completedEpoch,
        'Unknown training checkpoint');
      file = 'checkpoint-' + epoch + '.json';
      expected = run.metrics.find((item) => item.epoch === epoch)?.checkpointSha256 ??
        (epoch === run.checkpoint?.epoch ? run.checkpoint.sha256 : null);
    }
    const bytes = await trustedRead(join(await storage(id), file), 1024 ** 2);
    check(expected && expected === hash(bytes), 'Training artifact failed integrity verification');
    return { name: file, bytes };
  }

  async function revalidate(id) {
    check(!closed && !active, 'Another local training run is active');
    const ticket = { controller: new AbortController(), run: {} };
    const run = await get(id);
    check(!closed && !active, 'Another local training run is active');
    const adapter = engines.adapter(run.engine);
    check(run.status === 'complete' && adapter?.needsWeights && run.checkpoint, 'Choose a completed PyTorch run');
    active = ticket;
    try {
      const engine = (await engines.status()).engines.find((entry) => entry.id === adapter.id);
      check(engine?.runnable && engine.devices.includes(run.device) &&
        JSON.stringify(engine.runtime) === JSON.stringify(run.runtime), 'The recorded PyTorch runtime or device is unavailable');
      const pretrained = await weights.verified(run.pretrained.id);
      const path = await storage(id);
      const bytes = await trustedRead(join(path, 'checkpoint-' + run.completedEpoch + '.json'), 1024 ** 2);
      check(hash(bytes) === run.checkpoint.sha256, 'Checkpoint failed integrity verification');
      const checkpoint = JSON.parse(bytes);
      check(checkpoint.pretrained?.sha256 === pretrained.item.sha256 && checkpoint.splitId === run.splitId,
        'The checkpoint is incompatible with the recorded pretrained weights');
      const exported = await artifact(id, 'model');
      check(hash(adapter.artifact(checkpoint).data) === hash(exported.bytes),
        'The model artifact does not match the trained checkpoint');
      const source = await splits.trainingSelection(run.folder, adapter);
      check(source.splitId === run.splitId && source.datasetVersion === run.datasetVersion,
        'The recorded validation partition is unavailable');
      const result = await adapter.run({
        checkpoint, weights: pretrained, classes: run.classes, config: run.config, device: run.device,
        counts: { train: 0, validation: run.counts.validation }, validationOnly: true,
        samples: source.samples(run.classes, ticket.controller.signal, 'validation'),
        signal: ticket.controller.signal,
      });
      check(!result.cancelled && result.validation, 'Validation replay was interrupted');
      run.validationReplay = { date: new Date().toISOString(), metrics: result.validation, artifact: run.artifact.sha256 };
      log(run, 'validationReplay');
      await save(run);
      return run.validationReplay;
    } finally {
      if (active === ticket) active = undefined;
    }
  }

  return {
    activity: () => ({ active: Boolean(active), dispatches }),
    engines: engines.status, weights: weights.list, verifyWeights: weights.verified, downloadWeights: weights.download, summary, list, get, start: (input) => launch(input),
    resume: (id) => launch({}, id), cancel, artifact, revalidate,
    shutdown() { closed = true; active?.controller.abort(); },
  };
}
