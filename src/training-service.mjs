import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, statfs, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { freemem } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { check } from './dataset-library.mjs';
import { visionWeights } from './vision-weights.mjs';
import { visionFeature } from './torch-vision.mjs';
import { engineRegistry } from './training-engines.mjs';
import { computeRegistry, wallBudgetExceeded } from './compute-providers.mjs';
import { sshCompute, sshProviderId, UnknownRemoteState } from './ssh-compute.mjs';
import { sshLimits } from './ssh-compute-agent.mjs';
import { protocol as cpuBlindProtocol } from './blind-inference.mjs';
import { visionProtocol, visionAbstentionProtocol } from './vision-blind.mjs';
import { languageModels } from './language-models.mjs';
import { codeState } from './provenance/code-state.mjs';
import { RetentionError } from './rights/service.mjs';
import { datasetBinding, trainingHistory } from './provenance/run-manifest.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const artifactProtocols = [cpuBlindProtocol, visionProtocol, visionAbstentionProtocol];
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
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, path);
        break;
      } catch (error) {
        // A reader or antivirus can briefly block a Windows atomic replacement.
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 5) throw error;
        await delay(25 * 2 ** attempt);
      }
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return { bytes: Buffer.byteLength(bytes), sha256: hash(bytes) };
}

function settings(input = {}, vision = false) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'Invalid training settings');
  const { epochs = 12, batchSize = 8, learningRate = 0.02, seed = 31 } = input;
  check(Number.isInteger(epochs) && epochs >= 1 && epochs <= 30, 'Epochs must be between 1 and 30');
  check(Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 64, 'Batch size must be between 1 and 64');
  check(Number.isFinite(learningRate) && learningRate >= 0.0001 && learningRate <= 0.2,
    'Learning rate must be between 0.0001 and 0.2');
  check(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff, 'Invalid training seed');
  const values = { epochs, batchSize, learningRate, seed };
  if (!vision) {
    check(!input.augmentation && !input.classBalance && input.inputSize == null && input.abstentionTarget == null && !input.criticalConfusion,
      'Vision-specific settings require the PyTorch adapter');
    return values;
  }
  const { augmentation = 'none', classBalance = 'none', abstentionTarget = null, criticalConfusion = null, inputSize = 160 } = input;
  check([32, 160].includes(inputSize), 'Choose the 32 or 160 pixel vision profile');
  check(['none', 'horizontal-flip'].includes(augmentation) &&
    ['none', 'inverse-frequency'].includes(classBalance), 'Unknown vision preparation option');
  check(abstentionTarget === null || (Number.isFinite(abstentionTarget) &&
    abstentionTarget >= 0.5 && abstentionTarget <= 1), 'Validation target must be between 50% and 100%');
  check(criticalConfusion === null || (Array.isArray(criticalConfusion) && criticalConfusion.length === 2 &&
    criticalConfusion.every((name) => typeof name === 'string') && criticalConfusion[0] !== criticalConfusion[1]),
  'Choose two distinct classes for critical confusion tracking');
  return { ...values, augmentation, classBalance, abstentionTarget, criticalConfusion, inputSize };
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
  check(!config.criticalConfusion || config.criticalConfusion.every((name) => selected.includes(name)),
    'Critical confusion classes must belong to the selected classes');
  const augmented = config.augmentation === 'horizontal-flip' ? counts.train : 0;
  check(total <= adapter.maxExamples && (total + augmented) * chosen.length * adapter.features * config.epochs <= 300_000_000,
    'Reduce examples, classes or epochs for this CPU adapter');
  return { classes: chosen.map(({ name }) => name), counts, total };
}

export function trainingService(dataDir, splits, fetchImpl, workspaceSnapshot, rights, ledger) {
  const root = join(dataDir, '.ufd-training');
  const history = trainingHistory(ledger, publish);
  const engines = engineRegistry();
  const compute = computeRegistry({ storagePath: dataDir, engineStatus: () => engines.status() });
  const ssh = sshCompute();
  const weights = visionWeights(dataDir, fetchImpl);
  const textBases = languageModels(dataDir);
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
      if (history) await history.save(path, copied);
      else await publish(join(path, 'run.json'), copied);
    });
    stateWrites = task.catch(() => {});
    await task;
  }

  async function get(id) {
    if (active?.run.id === id) return structuredClone(active.run);
    const path = await storage(id);
    const read = async (file) => JSON.parse(await trustedRead(file, 1024 ** 2));
    const stored = history ? await history.load(path, id, read) : await read(join(path, 'run.json'));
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
    const signed = await history?.ids();
    for (const entry of entries ?? []) {
      if (entry.isDirectory() && uuid.test(entry.name)) {
        const run = await missing(() => get(entry.name));
        if (run) { runs.push(run); signed?.delete(entry.name); }
      }
    }
    if (active?.run.id) signed?.delete(active.run.id);
    check(!signed?.size, 'One or more authenticated training runs are missing');
    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function summary(folder, engine = 'ufd-cpu-png') {
    const adapter = engines.adapter(engine);
    check(adapter, 'Choose a supported training engine');
    const { samples, rows, ...data } = await splits.trainingSelection(folder, adapter);
    return data;
  }

  async function computeProviders(refresh = false) {
    const [{ engines: detected }, remote] = await Promise.all([engines.status(), ssh.provider(refresh)]);
    return { schemaVersion: 2, providers: compute.providers().map((provider) => provider.id === sshProviderId ? remote : ({
      ...provider, resources: provider.resources.map((resource) => ({
        ...resource,
        engines: detected.filter((item) => item.runnable && item.devices.includes(resource.device)).map((item) => {
          const adapter = engines.adapter(item.id);
          return {
            id: item.id, version: item.version, task: item.task, resume: item.resume,
            artifactProtocols: artifactProtocols.filter((protocol) =>
              protocol.engine === item.id && protocol.engineVersion === item.version).map(({ id }) => id),
            limits: { minFreeMemoryBytes: adapter.minFreeMemory, maxExamples: adapter.maxExamples,
              maxClasses: adapter.maxClasses, maxSampleBytes: adapter.maxBytes, ...(adapter.maxBatch ? { maxBatch: adapter.maxBatch } : {}) },
          };
        }),
      })),
    })) };
  }

  async function resourceAdvice(input = {}, includePrivate = false) {
    const { providerId = 'local', workload, safetyMargin } = input;
    check(['local', sshProviderId].includes(providerId), 'Choose a supported compute provider');
    const { providers } = await computeProviders();
    const approved = providers.find(({ id }) => id === providerId).resources;
    const remoteInventory = providerId === sshProviderId ? await ssh.inventory() : null;
    await mkdir(dataDir, { recursive: true });
    return compute.advice({ providerId, workload, safetyMargin }, { approved, remoteInventory, includePrivate });
  }

  async function experimentModels() {
    const { engines: status } = await engines.status();
    const runnable = status.filter((engine) => engine.runnable);
    const result = [];
    for (const engine of runnable) {
      const adapter = engines.adapter(engine.id);
      if (adapter.needsWeights) for (const base of await weights.list()) {
        if (base.cached) result.push({ engine: engine.id, id: base.id, revision: base.revision, sha256: base.sha256 });
      } else if (adapter.language) for (const base of await textBases.list()) {
        if (!base.unavailable) result.push({ engine: engine.id, id: base.id, revision: base.revision, sha256: base.sha256 });
      } else if (engine.id === 'ufd-cpu-png') result.push({ engine: engine.id, id: engine.id, revision: String(engine.version) });
    }
    return result;
  }

  async function baseRevision(input) {
    const adapter = engines.adapter(input.engine);
    check(adapter?.language || adapter?.needsWeights, 'Choose a supported external model revision');
    const { item } = adapter.language ? await textBases.verified(input.id) : await weights.verified(input.id);
    check(item.revision === input.revision && item.sha256 === input.sha256, 'The external model revision or fingerprint changed');
    return item;
  }

  async function experimentInputs(input) {
    const adapter = engines.adapter(input.engine);
    const source = await splits.trainingSelection(input.folder, adapter);
    check(input.splitId === source.splitId && input.datasetVersion === source.datasetVersion, 'Confirm the locked dataset version');
    const classes = adapter.language ? [] : (input.classes ?? source.classes.filter((row) => row.train && row.validation).map(({ name }) => name));
    check(Array.isArray(classes) && classes.every((name) => source.classes.some((row) => row.name === name)), 'Unknown training class');
    const rows = source.rows(classes);
    const binding = datasetBinding(source, rows);
    check(binding.partitions.every(({ count }) => count), 'Training and validation require compatible files');
    return { adapter, source, classes, rows, binding };
  }

  async function experimentRights(selection, expected, model) {
    const { source, rows, binding } = await experimentInputs(selection);
    if (expected !== binding.sha256) throw new RetentionError('The recorded planning dataset binding changed');
    const current = await rights.outputRights([{ folder: source.folder, rows, externalModel: model.sha256 ? model : null }],
      { describeTraining: true });
    return { training: current.training, retention: 'allowed', futureExecution: 'requalification-required' };
  }

  async function experimentContext(input) {
    const model = (await experimentModels()).find((item) => item.id === input.modelId && item.engine === input.engine &&
      item.revision === input.revision && (item.sha256 ?? null) === (input.modelSha256 ?? null));
    check(model, 'Select an available model and its exact revision');
    const { adapter, source, classes, rows, binding } = await experimentInputs(input);
    const base = adapter.language ? (await textBases.verified(model.id)).item : null;
    if (adapter.needsWeights) await weights.verified(model.id);
    let receipt;
    try { receipt = await rights.receipt(source.folder, rows, false, true); }
    catch (error) {
      if (!error.message.startsWith('Dataset rights require review for')) throw error;
      return { model, source, rows, classes, binding, rights: 'denied' };
    }
    return { model, source, rows, classes, binding, receipt, rights: 'allowed',
      family: adapter.language ? 'language' : model.engine,
      validate(config) {
        const value = base ? adapter.settings(config, base) : settings(config, adapter.needsWeights);
        check(!adapter.maxBatch || value.batchSize <= adapter.maxBatch, 'Batch size exceeds the engine limit');
        if (!base) checkedClasses(source, classes, adapter, value);
        return value;
      },
      workload(config) {
        const parameters = base?.parameters ?? (adapter.needsWeights ? 11_689_512 : classes.length * (adapter.features + 1));
        const head = adapter.needsWeights ? (512 + 1) * classes.length : parameters;
        return { mode: base ? 'lora' : 'head-training', parameters, weightPrecision: 'fp32',
          batchSize: config.batchSize, datasetBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
          ...(base ? { contextLength: config.context, loraRank: config.rank } :
          { trainableParameters: head, ...(adapter.needsWeights ? { imageSize: config.inputSize } :
            { activationBytesPerSample: adapter.features * 8 }) }) };
      } };
  }

  async function allocationFor(request, device, stored) {
    const candidate = stored ?? request;
    if (candidate?.providerId === sshProviderId) return ssh.select(candidate, device, stored);
    if (!stored) return compute.select(request, device);
    const { providerVersion, ...selection } = stored;
    const allocation = compute.select(selection, device);
    check(providerVersion === allocation.providerVersion, 'The recorded compute provider version is unavailable');
    return allocation;
  }

  async function diskFree() {
    try {
      const free = await statfs(dataDir);
      return free.bavail * free.bsize;
    } catch (error) {
      if (error.code === 'ENOENT') {
        try {
          const free = await statfs(join(dataDir, '..'));
          return free.bavail * free.bsize;
        } catch {}
      }
      return null;
    }
  }

  function forecast(source, chosen, config, device, historical, availableDisk, runtime) {
    const MiB = 1024 ** 2;
    const inputBytes = source.diagnostics.classes.filter((item) => chosen.classes.includes(item.name))
      .reduce((sum, item) => sum + item.inputBytes, 0);
    const rows = chosen.total + (config.augmentation === 'horizontal-flip' ? chosen.counts.train : 0);
    const scratch = rows * 512 * 4;
    const history = historical.find((run) => run.status === 'complete' && run.engine === 'pytorch-resnet18' &&
      run.device === device && JSON.stringify(run.runtime) === JSON.stringify(runtime) &&
      (run.config.augmentation ?? 'none') === config.augmentation &&
      (run.config.inputSize ?? 160) === config.inputSize &&
      run.metrics.at(-1)?.resources?.featureWallMs > 0);
    const observed = history?.metrics.at(-1)?.resources;
    const priorTotal = history ? history.counts.train + history.counts.validation : 0;
    const featureSeconds = observed ? observed.featureWallMs / 1000 * chosen.total / priorTotal : null;
    const epochSeconds = observed ? observed.epochWallMs / 1000 * rows / (observed.scratchBytesWritten / 2048) : null;
    const projected = featureSeconds === null ? null : 20 + featureSeconds + epochSeconds * config.epochs;
    const timeSeconds = projected === null
      ? { lower: Math.ceil(5 + rows * 0.025), upper: Math.ceil(90 + rows * (config.inputSize === 32 ? 0.5 : 9) + config.epochs * rows * 0.003) }
      : { lower: Math.ceil(projected * 0.6), upper: Math.ceil(projected * 2) };
    const reserve = scratch + (config.epochs + 2) * MiB;
    return {
      kind: 'estimate', device, inputs: chosen.total, encodedInputBytes: inputBytes, featureRows: rows,
      timeSeconds, timeBasis: history ? 'prior-local-run' : 'unmeasured-planning-range',
      priorRunId: history?.id ?? null,
      processRamBytes: { lower: 350 * MiB, upper: 1024 * MiB },
      scratchBytes: scratch, storageReserveBytes: reserve, freeStorageBytes: availableDisk,
      freeRamBytes: freemem(), budgetSeconds: 3600,
    };
  }

  async function estimate(input) {
    const adapter = engines.adapter(input.engine);
    check(adapter?.needsWeights, 'Resource estimation is available for the PyTorch vision adapter');
    const allocation = await allocationFor(input.compute, input.device);
    check(allocation.providerId === 'local', 'This adapter estimates local execution only');
    const status = (await engines.status()).engines.find((entry) => entry.id === adapter.id);
    check(status?.runnable && status.devices.includes(input.device), 'Choose a detected device');
    const config = settings(input.config, true);
    check(config.batchSize <= adapter.maxBatch, 'Batch size exceeds this adapter limit');
    const source = await splits.trainingSelection(input.folder, adapter);
    check(input.splitId === source.splitId, 'Confirm the currently locked dataset split');
    const chosen = checkedClasses(source, input.classes, adapter, config);
    const forecasted = forecast(source, chosen, config, input.device, await list(), await diskFree(), status.runtime);
    return { ...forecasted, budgetSeconds: allocation.maxWallSeconds, compute: allocation };
  }

  async function runEngine(ticket, adapter, source, expectedFiles, checkpoint, pretrained, base) {
    const { run, controller } = ticket;
    const path = runPath(run.id);
    const outcome = {};
    try {
      run.status = 'running';
      log(run, checkpoint ? 'resumed' : 'started', { epoch: run.completedEpoch });
      await save(run);
      const work = (signal) => ({
        run,
        classes: run.classes, config: run.config, checkpoint, weights: pretrained, base,
        device: run.device, counts: run.counts, runDir: path,
        samples: source.samples(run.classes, signal),
        expectedFiles, signal,
        onProgress: ({ type, ...progress }) => { run.progress = progress; },
        onCheckpoint: async ({ epoch, weights, metrics, bytes }) => {
          const file = 'checkpoint-' + epoch + (adapter.language ? '.safetensors' : '.json');
          const state = {
            schemaVersion: 1, engine: run.engine, engineVersion: run.engineVersion,
            datasetVersion: run.datasetVersion, splitId: run.splitId,
            classes: run.classes, feature: adapter.needsWeights ? visionFeature(run.config.inputSize) : 'rgb-12x12-nearest',
            ...(adapter.needsWeights ? { pretrained: run.pretrained, runtime: run.runtime, device: run.device } : {}),
            config: run.config, epoch, weights,
            ...(metrics.validation.confidencePolicy ? { confidencePolicy: metrics.validation.confidencePolicy } : {}),
          };
          const integrity = await publish(join(path, file), adapter.language ? bytes : state);
          run.checkpoint = { epoch, ...integrity };
          run.completedEpoch = epoch;
          run.metrics.push({ ...metrics, checkpointSha256: integrity.sha256 });
          log(run, 'epoch', { epoch });
          await save(run);
        },
      });
      const verifyTransfer = async (id, full = false) => {
        const scope = run.remote.authorization;
        const { datasets } = await workspaceSnapshot();
        check(scope.confirmed && scope.expiresAt > Date.now() && scope.datasetVersion === source.datasetVersion &&
          scope.providerBinding === run.compute.binding && datasets.some((entry) => entry.folder === run.folder && entry.project === scope.projectId),
        'SSH authorization expired or its scope changed');
        const selected = source.rows(run.classes);
        const rows = id === undefined ? selected : selected.filter((row) => row.id === id);
        check(rows.length && rows.every((row) => row.partition === 'train' || row.partition === 'validation'),
          'SSH transfer excludes final test data');
        return rights?.receipt(run.folder, rows, true, full);
      };
      const result = run.remote
        ? await ssh.run({ ...work(controller.signal), verifyTransfer, shuttingDown: () => closed,
          observeRemoteCode: async (code) => {
            const attempt = run.provenance?.attempts.at(-1);
            if (!attempt || !code) return;
            check(!attempt.remoteCode || attempt.remoteCode.sourceSha256 === code.sourceSha256,
              'The recorded SSH worker code has changed');
            attempt.remoteCode = code;
            await save(run);
          }, beforeLaunch: async () => {
          const current = await verifyTransfer(undefined, true);
          if (run.provenance && current) run.provenance.attempts.at(-1).dispatchRights = current;
          run.remote.dispatched = true;
          await save(run);
        } })
        : await compute.run(run.compute, controller, (signal) => adapter.run(work(signal)));
      ticket.finalizing = true;
      if (run.remote) {
        run.remote.cancelPending = false;
        if (result.cleanedAt) run.remote.cleanedAt = result.cleanedAt;
      }
      if (result.cancelled || (!run.remote && controller.signal.aborted)) {
        if (result.stopReason) outcome.stopReason = result.stopReason;
        outcome.status = 'cancelled';
        log(run, 'cancelled');
      } else {
        check(run.completedEpoch === run.config.epochs, 'Training stopped before the requested epoch count');
        const extension = adapter.language ? '.safetensors' : '.json';
        const weights = await trustedRead(join(path, 'checkpoint-' + run.completedEpoch + extension), adapter.maxArtifactBytes ?? 1024 ** 2);
        check(hash(weights) === run.checkpoint.sha256, 'Checkpoint failed integrity verification');
        const parsed = adapter.language ? null : JSON.parse(weights);
        const { config, ...model } = parsed ?? {};
        const artifact = adapter.language ? { name: 'adapter_model.safetensors', data: weights } :
          adapter.artifact ? adapter.artifact(parsed) : { name: 'model.json', data: model };
        const integrity = await publish(join(path, artifact.name), artifact.data);
        outcome.artifact = adapter.artifact || adapter.language ? { ...integrity, name: artifact.name } : integrity;
        outcome.status = 'complete';
        log(run, 'complete');
      }
    } catch (error) {
      outcome.status = error instanceof UnknownRemoteState ? 'interrupted'
        : !run.remote && controller.signal.aborted ? 'cancelled' : 'failed';
      if (outcome.status !== 'cancelled') outcome.error = error.message;
      log(run, outcome.status);
    } finally {
      ticket.finalizing = true;
      if (controller.signal.reason === wallBudgetExceeded) {
        outcome.stopReason = 'compute-budget';
        log(run, 'computeBudgetExceeded');
      }
      const final = { ...run, ...outcome, progress: null, finishedAt: new Date().toISOString() };
      try { await save(final); } finally { if (active === ticket) active = undefined; }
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
      const allocation = await allocationFor(input.compute, device, previous?.compute);
      const remote = allocation.providerId === sshProviderId;
      check(!remote || adapter.id === 'ufd-cpu-png', 'Only the CPU PNG engine is approved for SSH');
      const requiresRuntime = adapter.needsWeights || adapter.language;
      const status = requiresRuntime ? (await engines.status()).engines.find((item) => item.id === adapter.id) : null;
      check(requiresRuntime ? status?.runnable && status.devices.includes(device) : device === 'cpu',
        'Choose a detected compatible training device');
      const runtime = requiresRuntime ? status.runtime : null;
      const pretrained = adapter.needsWeights ? await weights.verified(previous?.pretrained?.id ?? input.weightsId) : null;
      const base = adapter.language ? await textBases.verified(previous?.base?.id ?? input.baseId) : null;
      if (!remote) check(freemem() >= adapter.minFreeMemory, 'Insufficient available system memory for training');
      const config = previous?.config ?? (base ? adapter.settings(input.config, base.item) : settings(input.config, adapter.needsWeights));
      check(!adapter.maxBatch || config.batchSize <= adapter.maxBatch, 'Batch size exceeds this adapter limit');
      const source = await splits.trainingSelection(previous?.folder ?? input.folder, adapter);
      check(source.splitId === (previous?.splitId ?? input.splitId), 'Confirm the currently locked dataset split');
      let chosen;
      if (base) {
        const counts = source.textCounts;
        const total = counts.train + counts.validation;
        check(counts.train && counts.validation && total <= adapter.maxExamples,
          'Choose a locked text dataset with 1–256 compatible files across training and validation');
        chosen = { counts, total, classes: [] };
      } else chosen = checkedClasses(source, previous?.classes ?? input.classes, adapter, config);
      const selectedRows = source.rows(chosen.classes);
      const binding = datasetBinding(source, selectedRows);
      let decision;
      if (!remote) {
        decision = await rights?.receipt(source.folder, selectedRows, false, true);
        await rights?.outputRights([{ folder: source.folder, rows: selectedRows, externalModel: base?.item ?? pretrained?.item }]);
      }
      let authorization;
      if (remote) {
        const { datasets } = await workspaceSnapshot();
        const projectId = datasets.find(({ folder }) => folder === source.folder)?.project;
        const consent = previous?.remote?.authorization ?? input.remoteAuthorization;
        if (previous?.status !== 'interrupted') {
          decision = await rights?.receipt(source.folder, selectedRows, true, true);
        }
        const bytes = source.diagnostics.classes.filter(({ name }) => chosen.classes.includes(name))
          .reduce((sum, item) => sum + item.inputBytes, 0);
        check(projectId && consent?.confirmed === true && consent.projectId === projectId &&
          consent.providerBinding === allocation.binding &&
          consent.datasetVersion === source.datasetVersion && Number.isSafeInteger(consent.maxBytes) &&
          consent.maxBytes >= bytes && consent.maxBytes <= sshLimits.maxBytes && chosen.total <= sshLimits.maxFiles,
        'Authorize this SSH provider, project, locked dataset and transfer budget');
        authorization = { confirmed: true, projectId, datasetVersion: source.datasetVersion, providerBinding: allocation.binding,
          maxBytes: consent.maxBytes,
          expiresAt: previous?.remote?.authorization.expiresAt ?? Date.now() + 24 * 60 * 60 * 1000 };
      }
      const reattach = remote && previous?.status === 'interrupted';
      if (previous) await history?.verifiedReceipt(previous);
      const code = ledger ? await codeState() : null;
      if (previous?.provenance) {
        check(previous.provenance.dataset.sha256 === binding.sha256, 'The prepared dataset or partitions changed');
        if (!reattach) check(previous.provenance.attempts.at(-1).code.sourceSha256 === code.sourceSha256,
          'Training code has changed since the checkpoint');
      }
      let checkpoint;
      if (previous) {
        check(adapter.resume && adapter.version === previous.engineVersion &&
          ['interrupted', 'cancelled'].includes(previous.status) &&
          (reattach || previous.checkpoint) && previous.completedEpoch <= previous.config.epochs &&
          previous.datasetVersion === source.datasetVersion, 'This run has no compatible checkpoint to resume');
        if (previous.checkpoint) {
          const extension = base ? '.safetensors' : '.json';
          const bytes = await trustedRead(join(await storage(resumeId),
            'checkpoint-' + previous.completedEpoch + extension), adapter.maxArtifactBytes ?? 1024 ** 2);
          check(hash(bytes) === previous.checkpoint.sha256, 'Checkpoint failed integrity verification');
          if (base) {
            check(base.item.sha256 === previous.base.sha256 && JSON.stringify(runtime) === JSON.stringify(previous.runtime),
              'The recorded language base or runtime changed');
            checkpoint = { epoch: previous.completedEpoch, weights: bytes.toString('base64') };
          } else {
            checkpoint = JSON.parse(bytes);
            if (pretrained) check(checkpoint.pretrained?.sha256 === pretrained.item.sha256 &&
              checkpoint.device === device && JSON.stringify(checkpoint.runtime) === JSON.stringify(runtime),
              'PyTorch runtime, device or pretrained weights changed since the checkpoint');
            check(checkpoint.epoch === previous.completedEpoch && checkpoint.engine === adapter.id &&
              checkpoint.splitId === source.splitId && JSON.stringify(checkpoint.classes) === JSON.stringify(chosen.classes) &&
              checkpoint.weights.length === chosen.classes.length * (adapter.features + 1) &&
              checkpoint.weights.every(Number.isFinite), 'Incompatible checkpoint');
          }
        }
      } else {
        await mkdir(root, { recursive: true });
        await directory(root);
      }
      const now = new Date().toISOString();
      const run = previous ?? {
        schemaVersion: 1, id: randomUUID(), createdAt: now, engine: adapter.id, engineVersion: adapter.version,
        task: adapter.task, device, folder: source.folder, splitId: source.splitId,
        ...(pretrained ? { pretrained: pretrained.item, runtime } : {}),
        ...(base ? { base: base.item, runtime } : {}),
        datasetVersion: source.datasetVersion, classes: chosen.classes, counts: chosen.counts,
        ignoredOutsideAdapter: source.excluded, config,
        completedEpoch: 0, metrics: [], logs: [],
      };
      if (adapter.needsWeights) {
        const budget = forecast(source, chosen, config, device, [], await diskFree(), runtime);
        check(budget.freeStorageBytes === null || budget.freeStorageBytes >= budget.storageReserveBytes,
          'Insufficient storage for scratch features and checkpoints');
        run.budget = { ...budget, budgetSeconds: allocation.maxWallSeconds };
      }
      if (base) {
        const freeStorageBytes = await diskFree();
        const storageReserveBytes = (config.epochs + 1) * adapter.maxArtifactBytes;
        check(freeStorageBytes === null || freeStorageBytes >= storageReserveBytes,
          'Insufficient space for language checkpoints');
        run.budget = { kind: 'estimate', storageReserveBytes, freeStorageBytes,
          processRamBytes: base.item.estimates.processRamBytes, budgetSeconds: allocation.maxWallSeconds };
      }
      if (!previous) await mkdir(runPath(run.id), { mode: 0o700 });
      if (remote && !reattach) {
        check(authorization.expiresAt >= Date.now(), 'SSH transfer authorization expired');
        run.remote = { attempts: [...(run.remote?.attempts ?? []), randomUUID()], authorization, dispatched: false,
          sourceLineage: { kind: 'locked-split', splitId: source.splitId, fingerprint: source.datasetVersion } };
      }
      if (code) {
        run.provenance ??= { schemaVersion: 1, dataset: binding, attempts: [], legacyStart: Boolean(previous) };
        if (!reattach || !run.provenance.attempts.length)
          run.provenance.attempts.push({ code, observedAt: now,
            executor: remote ? 'ssh-controller' : 'local', ...(decision ? { rights: decision } : {}) });
      }
      Object.assign(run, { compute: allocation, stopReason: null, status: 'preparing', progress: null, finishedAt: null, error: null });
      ticket.run = run;
      await save(run);
      void runEngine(ticket, adapter, source, chosen.total, checkpoint, pretrained, base).catch((error) => {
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
    check(active?.run.id === id && !active.finalizing && running.has(active.run.status), 'Training run is not active');
    const { run, controller } = active;
    if (!controller.signal.aborted) {
      run.status = 'cancelling';
      if (run.remote) run.remote.cancelPending = true;
      log(run, 'cancelRequested');
      const saved = save(run);
      controller.abort();
      await saved;
      if (run.remote) {
        // Deliver cancellation independently of the checkpoint retrieval loop.
        // A failed delivery leaves the recorded intent for the monitor or reconnection.
        void ssh.requestCancel(run).catch(() => {});
      }
    }
    return structuredClone(run);
  }

  async function cleanupRemote(id, confirmed) {
    const run = await get(id);
    check(confirmed === true && run.remote && ['complete', 'cancelled', 'failed'].includes(run.status),
      'Confirm cleanup of a terminal SSH run');
    check(!closed && !active, 'Another training operation is active');
    const ticket = { run, controller: new AbortController(), finalizing: true };
    active = ticket;
    try {
      await ssh.cleanup(run);
      run.remote.cleanedAt = new Date().toISOString();
      await save(run);
      return run;
    } finally { if (active === ticket) active = undefined; }
  }

  async function provenanceRun(id) {
    const run = await get(id);
    check(!running.has(run.status), 'Wait for a persisted terminal or interrupted run');
    const receipt = await history?.verifiedReceipt(run);
    let dataset = 'unknown';
    if (run.provenance) {
      try {
        const source = await splits.trainingSelection(run.folder, engines.adapter(run.engine));
        dataset = datasetBinding(source, source.rows(run.classes)).sha256 === run.provenance.dataset.sha256
          ? 'matching-locked-manifest' : 'changed';
      } catch { dataset = 'unavailable'; }
    }
    return { run, receipt, dataset };
  }

  async function metricInputs(run) {
    if (!run.provenance?.dataset) throw new RetentionError('Result retention requires authenticated dataset provenance');
    const source = await splits.trainingSelection(run.folder, engines.adapter(run.engine));
    const rows = source.rows(run.classes);
    if (datasetBinding(source, rows).sha256 !== run.provenance.dataset.sha256)
      throw new RetentionError('The prepared dataset or partitions changed; result retention is unverified');
    return { folder: source.folder, rows, externalModel: run.base ?? run.pretrained };
  }

  async function retained(run) {
    await rights.outputRights([await metricInputs(run)], { inProcess: active?.run.id === run.id && running.has(run.status) });
    return run;
  }

  async function retainedList() {
    const visible = [];
    for (const run of await list()) {
      try { visible.push(await retained(run)); }
      catch (error) { if (!(error instanceof RetentionError)) throw error; }
    }
    return visible;
  }

  async function resultInputs(id, expectedSha256) {
    const run = await get(id);
    if (!run.provenance || run.status !== 'complete' || run.artifact?.sha256 !== expectedSha256)
      throw new RetentionError('Result retention requires the recorded model revision and artifact');
    return metricInputs(run);
  }

  async function publication(id) {
    const run = await get(id);
    await history?.verifiedReceipt(run);
    check(run.status === 'complete' && run.artifact, 'A completed model is required');
    check(!run.base && !run.pretrained, 'A separate rights verification is required for the base model');
    const source = await splits.trainingSelection(run.folder, engines.adapter(run.engine));
    check(source.splitId === run.splitId && source.datasetVersion === run.datasetVersion,
      'The recorded training dataset lineage is unavailable');
    const rows = source.rows(run.classes);
    check(rows.length && rows.length === run.counts.train + run.counts.validation, 'Incomplete model lineage');
    check(!run.provenance || datasetBinding(source, rows).sha256 === run.provenance.dataset.sha256,
      'The prepared dataset or partitions changed');
    const decisions = await rights?.requireRows(run.folder, rows, 'publish-model', { attribution: false });
    check(decisions, 'The model rights registry is unavailable');
    return { modelId: id, modelSha256: run.artifact.sha256, splitId: run.splitId, datasetVersion: run.datasetVersion };
  }

  async function artifact(id, type, epoch) {
    const run = await get(id);
    if (!running.has(run.status)) await history?.verifiedReceipt(run);
    const adapter = engines.adapter(run.engine);
    let file;
    let expected;
    if (type === 'adapter-config') {
      check(adapter?.language && run.status === 'complete' && run.artifact, 'No exported LoRA adapter configuration');
      const { rank, alpha, dropout, targetModules } = run.config;
      const data = { peft_type: 'LORA', task_type: 'CAUSAL_LM', r: rank, lora_alpha: alpha,
        lora_dropout: dropout, target_modules: targetModules, fan_in_fan_out: true, bias: 'none',
        inference_mode: true, base_model_name_or_path: null, revision: null };
      return { name: 'adapter_config.json', bytes: Buffer.from(JSON.stringify(data, null, 2) + '\n') };
    }
    if (type === 'model') {
      check(run.status === 'complete' && run.artifact, 'No trained model artifact');
      file = adapter?.language ? 'adapter_model.safetensors' : run.artifact.name === 'model.safetensors' ? 'model.safetensors' : 'model.json';
      expected = run.artifact.sha256;
    } else {
      check(type === 'checkpoint' && Number.isInteger(epoch) && epoch > 0 && epoch <= run.completedEpoch,
        'Unknown training checkpoint');
      file = 'checkpoint-' + epoch + (adapter?.language ? '.safetensors' : '.json');
      expected = run.metrics.find((item) => item.epoch === epoch)?.checkpointSha256 ??
        (epoch === run.checkpoint?.epoch ? run.checkpoint.sha256 : null);
    }
    const bytes = await trustedRead(join(await storage(id), file), adapter?.maxArtifactBytes ?? 1024 ** 2);
    check(expected && expected === hash(bytes), 'Training artifact failed integrity verification');
    return { name: file, bytes };
  }

  async function preview(id, { prompt }) {
    check(typeof prompt === 'string' && prompt.trim() && Buffer.byteLength(prompt) <= 1024, 'Use a short text prompt');
    const run = await get(id);
    const adapter = engines.adapter(run.engine);
    check(run.status === 'complete' && adapter?.language && run.artifact, 'Choose a completed LoRA run');
    check(!closed && !active, 'Another local training run is active');
    const ticket = { controller: new AbortController(), run: {} };
    active = ticket;
    try {
      const available = (await engines.status()).engines.find((item) => item.id === adapter.id);
      check(available?.runnable && JSON.stringify(available.runtime) === JSON.stringify(run.runtime), 'Language runtime changed');
      const base = await textBases.verified(run.base.id);
      check(base.item.sha256 === run.base.sha256, 'Language base fingerprint changed');
      const { bytes } = await artifact(id, 'model');
      const allocation = await allocationFor(undefined, run.device, run.compute);
      const result = await compute.run(allocation, ticket.controller, (signal) => adapter.run({
        config: run.config, checkpoint: { epoch: run.completedEpoch, weights: bytes.toString('base64') },
        base, signal, prompt,
      }));
      check(!result.cancelled && typeof result.output === 'string', 'Language preview did not complete');
      return { output: result.output, sha256: run.artifact.sha256 };
    } finally { if (active === ticket) active = undefined; }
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
      check(!run.provenance || datasetBinding(source, source.rows(run.classes)).sha256 === run.provenance.dataset.sha256,
        'The prepared dataset or partitions changed');
      const allocation = await allocationFor(undefined, run.device, run.compute);
      const result = await compute.run(allocation, ticket.controller, (signal) => adapter.run({
        checkpoint, weights: pretrained, classes: run.classes, config: run.config, device: run.device,
        counts: { train: 0, validation: run.counts.validation }, validationOnly: true, runDir: path,
        samples: source.samples(run.classes, signal, 'validation'), signal,
      }));
      check(ticket.controller.signal.reason !== wallBudgetExceeded, 'Validation replay exceeded the compute wall-clock budget');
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
    computeProviders, engines: engines.status, weights: weights.list, verifyWeights: weights.verified, downloadWeights: weights.download, summary, estimate, list, get, start: (input) => launch(input),
    resume: (id) => launch({}, id), cancel, artifact, revalidate, preview, cleanupRemote, publication, provenanceRun, metricInputs, resultInputs, retained, retainedList, resourceAdvice, baseRevision, experimentModels, experimentContext, experimentRights,
    textBases: textBases.list, verifyTextBase: textBases.verified,
    shutdown() { closed = true; active?.controller.abort(); },
  };
}
