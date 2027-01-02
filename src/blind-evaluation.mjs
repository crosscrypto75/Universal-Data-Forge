import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { availableParallelism, cpus, freemem, release, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { check, sha } from './dataset-library.mjs';
import { RetentionError } from './rights/service.mjs';
import { blindSeal, referenceVault } from './blind-vault.mjs';
import { inferVisionBlind, visionProtocol, visionAbstentionProtocol, visionBlindStatus } from './vision-blind.mjs';
import { visionFeature } from './torch-vision.mjs';
import { inferBlind, protocol } from './blind-inference.mjs';
import { inferLanguageBlind, languageBlindStatus, languageProtocol } from './language-blind.mjs';
import { authorizeLanguageTest } from './language-blind-vault.mjs';
import { languageAdapter } from './language-engine.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const matchingLanguageRuntime = (actual, recorded) => actual && recorded &&
  Object.keys(actual).every((key) => actual[key] === recorded[key]);

async function missing(fn) {
  try { return await fn(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function directory(dir) {
  const info = await lstat(dir);
  check(info.isDirectory() && !info.isSymbolicLink(), 'Invalid evaluation storage');
}

export const evaluationDigest = ({ resultSha256, ...record }) => sha(JSON.stringify(record));

function conditions() {
  return {
    cpu: cpus()[0]?.model ?? null, threads: availableParallelism(),
    platform: process.platform, osRelease: release(), arch: process.arch, node: process.versions.node,
    ramBytes: totalmem(), freeRamBytesAtStart: freemem(), device: 'cpu', concurrency: 1,
  };
}

export function blindEvaluation(dataDir, library, training, rights) {
  const root = join(dataDir, '.ufd-evaluation');
  const vault = referenceVault(library, rights);
  let active;
  let owner;
  let closed = false;

  async function save(run) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await directory(root);
    const path = join(root, run.id + '.json');
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, JSON.stringify(run, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(tmp, path);
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  async function get(id) {
    check(typeof id === 'string' && uuid.test(id), 'Invalid evaluation run');
    if (active?.run?.id === id) return structuredClone(active.run);
    const record = await missing(async () => {
      await directory(root);
      const path = join(root, id + '.json');
      const stat = await lstat(path);
      check(stat.isFile() && !stat.isSymbolicLink() && stat.size < 1024 ** 2, 'Invalid evaluation history');
      return JSON.parse(await readFile(path, 'utf8'));
    });
    check(record, 'Unknown evaluation run');
    if (record.status === 'running') {
      record.status = 'interrupted';
      record.finishedAt = new Date().toISOString();
      record.error = 'Evaluation interrupted before metrics were recorded';
      await save(record);
    }
    return record;
  }

  async function list() {
    const names = await missing(async () => { await directory(root); return readdir(root); });
    const runs = [];
    for (const name of names ?? [])
      if (name.endsWith('.json') && uuid.test(name.slice(0, -5))) runs.push(await get(name.slice(0, -5)));
    return runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async function resultInputs({ folder, protocol, model }) {
    const state = await library.state();
    const plan = state.splits['folder:' + folder.toLowerCase()];
    const keys = state.answerKeys?.[protocol?.splitId];
    if (!plan?.lockedAt || plan.id !== protocol?.splitId || plan.version !== protocol.datasetVersion ||
      !Array.isArray(keys) || blindSeal(plan, keys) !== protocol.referenceSha256 ||
      (plan.blindSeal && plan.blindSeal !== protocol.referenceSha256))
      throw new RetentionError('Result retention requires the recorded locked test identity');
    return [await training.resultInputs(model.id, model.sha256),
      { folder, rows: plan.rows.filter((row) => row.partition === 'test') }];
  }

  async function retained(run) {
    if (run.resultSha256) check(evaluationDigest(run) === run.resultSha256, 'Evaluation result fingerprint has changed');
    await rights.outputRights(await resultInputs(run), { inProcess: active?.run?.id === run.id && run.status === 'running' });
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

  async function models() {
    const runs = await training.retainedList();
    const vision = runs.some((run) => run.status === 'complete' && run.engine === visionProtocol.engine)
      ? await visionBlindStatus() : null;
    const text = runs.some((run) => run.status === 'complete' && run.engine === languageProtocol.engine)
      ? await languageBlindStatus() : null;
    return runs.filter((run) => run.status === 'complete' && run.artifact?.sha256 &&
      ((run.engine === languageProtocol.engine && run.engineVersion === languageProtocol.engineVersion &&
        matchingLanguageRuntime(text, run.runtime)) ||
      (run.engine === protocol.engine && run.engineVersion === protocol.engineVersion) ||
      (vision && run.engine === visionProtocol.engine && run.engineVersion === visionProtocol.engineVersion &&
        (run.config?.abstentionTarget == null || run.metrics.at(-1)?.validation.confidencePolicy?.status === 'selected'))))
      .map((run) => ({
        id: run.id, folder: run.folder, classes: run.classes,
        engine: run.engine, sha256: run.artifact.sha256, splitId: run.splitId,
        datasetVersion: run.datasetVersion, finishedAt: run.finishedAt,
        protocolId: run.engine === languageProtocol.engine ? languageProtocol.id : run.engine === visionProtocol.engine
          ? (run.metrics.at(-1)?.validation.confidencePolicy?.status === 'selected' ? visionAbstentionProtocol.id : visionProtocol.id)
          : protocol.id,
      }));
  }

  async function execute(ticket, model, session, vision, language) {
    const { run, controller } = ticket;
    const outcome = {};
    const started = performance.now();
    try {
      const options = { inputs: session.inputs(), signal: controller.signal,
        onProgress: (completed) => { run.completed = completed; } };
      const observed = language ? await inferLanguageBlind({ ...options, ...language }) : vision
        ? await inferVisionBlind({ ...options, model, ...vision })
        : await inferBlind({ ...options, weights: model.weights, outputs: model.classes.length });
      outcome.metrics = session.finish(observed.predictions);
      outcome.measurements = {
        ...observed.resources, evaluationWallMs: performance.now() - started,
        trainingActive: run.trainingAtStart.active || training.activity().active ||
          training.activity().dispatches !== run.trainingAtStart.dispatches,
      };
      outcome.status = 'complete';
    } catch (error) {
      outcome.status = controller.signal.aborted ? 'interrupted' : 'failed';
      outcome.error = error.code ? 'Evaluation storage or process error (' + error.code + ')' : error.message;
    }
    let final = { ...run, ...outcome, finishedAt: new Date().toISOString() };
    if (final.status === 'complete') {
      try {
        await rights.outputRights(await resultInputs(final));
        final.resultSha256 = evaluationDigest(final);
      } catch (error) {
        final = { ...run, finishedAt: final.finishedAt, status: 'failed',
          error: error instanceof RetentionError ? error.message : 'Could not verify retention before recording results' };
      }
    }
    try { await save(final); } finally { if (active === ticket) active = undefined; }
    return final;
  }

  async function prepareLanguage(input, trained) {
    const runtime = await languageBlindStatus();
    check(runtime, 'Restricted text inference is unavailable');
    check(matchingLanguageRuntime(runtime, trained.runtime), 'The recorded language runtime is unavailable in the sandbox');
    check(trained.engineVersion === languageProtocol.engineVersion && trained.base?.architecture === 'gpt2' &&
      trained.checkpoint?.epoch === trained.completedEpoch && trained.completedEpoch === trained.config?.epochs &&
      trained.checkpoint.sha256 === trained.artifact.sha256, 'LoRA checkpoint lineage is incompatible');
    const base = await training.verifyTextBase(trained.base.id);
    check(base.item.sha256 === trained.base.sha256, 'Language base fingerprint changed');
    const artifact = await training.artifact(trained.id, 'model');
    const checkpoint = await training.artifact(trained.id, 'checkpoint', trained.completedEpoch);
    check(artifact.bytes.equals(checkpoint.bytes), 'LoRA adapter does not match its final checkpoint');
    const size = artifact.bytes.length >= 8 ? Number(artifact.bytes.readBigUInt64LE()) : 0;
    check(size > 0 && size <= Math.min(256 * 1024, artifact.bytes.length - 8), 'Invalid LoRA Safetensors header');
    const header = JSON.parse(artifact.bytes.subarray(8, 8 + size));
    const config = languageAdapter.settings(trained.config, base.item);
    const saved = JSON.parse(header.__metadata__?.ufd_lora ?? '{}');
    check(header.__metadata__?.ufd_base === base.item.sha256 && Object.keys(saved).length === Object.keys(config).length &&
      Object.keys(config).every((key) => JSON.stringify(config[key]) === JSON.stringify(saved[key])),
    'LoRA adapter metadata does not match its recorded base and settings');
    const session = await authorizeLanguageTest(library, input.folder, trained, rights);
    const identity = { ...languageProtocol, context: config.context, runtime, sandbox: 'bubblewrap-cpu',
      baseSha256: base.item.sha256, splitId: session.splitId, datasetVersion: session.datasetVersion,
      referenceSha256: session.referenceSha256 };
    const language = { base, config, artifact: artifact.bytes, artifactSha256: trained.artifact.sha256 };
    return { trained, session, identity, language, comparisonId: sha(JSON.stringify(identity)) };
  }

  async function prepare(input) {
    check(typeof input.modelSha256 === 'string' && /^[a-f0-9]{64}$/.test(input.modelSha256),
      'Confirm the model fingerprint');
    const trained = await training.get(input.modelId);
    await rights.outputRights([await training.resultInputs(input.modelId, input.modelSha256)]);
    if (trained.engine === languageProtocol.engine) {
      check(trained.status === 'complete' && trained.artifact?.sha256 === input.modelSha256,
        'Choose a completed, compatible LoRA model and confirm its fingerprint');
      return prepareLanguage(input, trained);
    }
    let profile = trained.engine === visionProtocol.engine ? visionProtocol : protocol;
    check(trained.status === 'complete' && trained.engine === profile.engine &&
      trained.engineVersion === profile.engineVersion && trained.artifact?.sha256 === input.modelSha256,
    'Choose a completed, compatible model and confirm its fingerprint');
    const artifact = await training.artifact(trained.id, 'model');
    let model, vision;
    if (profile === visionProtocol) {
      const runtime = await visionBlindStatus();
      check(runtime, 'Restricted PyTorch inference is unavailable');
      check(runtime.preprocess.pillow === trained.runtime?.pillow, 'The recorded image preprocessing runtime is unavailable');
      check(artifact.bytes.length >= 8, 'Invalid Safetensors artifact');
      const length = Number(artifact.bytes.readBigUInt64LE());
      check(length > 0 && length <= artifact.bytes.length - 8, 'Invalid Safetensors header');
      const header = JSON.parse(artifact.bytes.subarray(8, 8 + length));
      model = JSON.parse(header.__metadata__.ufd);
      const weights = await training.verifyWeights(trained.pretrained?.id);
      const tensorShape = trained.classes.length;
      check(model.format === 'ufd-resnet18-head-v1' && model.pretrained?.sha256 === weights.item.sha256 &&
        header['fc.weight']?.dtype === 'F32' && JSON.stringify(header['fc.weight'].shape) === JSON.stringify([tensorShape, 512]) &&
        header['fc.bias']?.dtype === 'F32' && JSON.stringify(header['fc.bias'].shape) === JSON.stringify([tensorShape]),
      'Incompatible ResNet-18 Safetensors artifact');
      check(JSON.stringify(model.config) === JSON.stringify(trained.config), 'The checkpoint options are incompatible');
      model.blindThreshold = null;
      if (trained.config?.abstentionTarget != null) {
        const selected = model.confidencePolicy;
        check(selected?.status === 'selected' && selected.method === 'validation-softmax-operating-point-v1' &&
          selected.targetSelectiveAccuracy === trained.config.abstentionTarget && selected.total === trained.counts.validation &&
          Number.isFinite(selected.threshold) && selected.threshold >= 0.5 && selected.threshold < 1 &&
          JSON.stringify(selected) === JSON.stringify(trained.metrics.at(-1)?.validation.confidencePolicy),
        'This model did not establish a validation operating point for abstention');
        model.blindThreshold = selected.threshold;
        profile = visionAbstentionProtocol;
      }
      model.vision = true;
      model.inputSize = model.config?.inputSize ?? 160;
      check([32, 160].includes(model.inputSize) && model.inputSize === (trained.config?.inputSize ?? 160),
        'The model image profile is incompatible');
      profile = { ...profile, feature: visionFeature(model.inputSize) };
      model.artifactSha256 = trained.artifact.sha256;
      vision = { runtime, weights, artifact: artifact.bytes };
    } else model = JSON.parse(artifact.bytes);
    check(model.schemaVersion === 1 && model.engine === profile.engine &&
      model.engineVersion === profile.engineVersion && model.feature === profile.feature &&
      model.splitId === trained.splitId && model.datasetVersion === trained.datasetVersion &&
      Array.isArray(model.classes) && model.classes.length >= 2 && model.classes.length <= 32 &&
      model.classes.every((name) => typeof name === 'string' && name.length > 0 && name.length <= 160) &&
      new Set(model.classes).size === model.classes.length &&
      JSON.stringify(model.classes) === JSON.stringify(trained.classes) &&
      (vision || (Array.isArray(model.weights) && model.weights.length === model.classes.length * 433 &&
      model.weights.every((weight) => Number.isFinite(weight) && Math.abs(weight) <= 1e6))),
    'The stored artifact does not match the approved CPU model format or training lineage');
    const session = await vault.authorize(input.folder, model);
    const identity = { ...profile, ...(vision ? { sandbox: 'bubblewrap-cpu', runtime: vision.runtime,
      backboneSha256: vision.weights.item.sha256 } : {}),
      ...(profile.abstention === true ? { threshold: model.blindThreshold } : {}),
      ...(model.config?.criticalConfusion ? { criticalConfusion: model.config.criticalConfusion } : {}), splitId: session.splitId, datasetVersion: session.datasetVersion,
      referenceSha256: session.referenceSha256, classes: model.classes };
    return { trained, model, session, identity, vision, comparisonId: sha(JSON.stringify(identity)) };
  }

  async function inspect(input) {
    const { comparisonId, identity } = await prepare(input);
    return { comparisonId, protocolId: identity.id,
      reference: { splitId: identity.splitId, datasetVersion: identity.datasetVersion, referenceSha256: identity.referenceSha256 } };
  }

  function claim() {
    check(!closed && !active && !owner, 'Another blind evaluation is active');
    const token = Symbol();
    owner = token;
    return { token, release() { if (owner === token) owner = undefined; } };
  }

  async function wait(id) {
    return active?.run?.id === id ? active.task : get(id);
  }

  async function start(input, token) {
    check(!closed && !active && (!owner || owner === token), 'Another blind evaluation is active');
    const ticket = { controller: new AbortController() };
    active = ticket;
    try {
      const { trained, model, session, identity, comparisonId, vision, language } = await prepare(input);
      const run = {
        schemaVersion: 1, id: randomUUID(), status: 'running', startedAt: new Date().toISOString(),
        folder: session.folder, protocol: identity, comparisonId,
        model: { id: trained.id, sha256: trained.artifact.sha256, config: trained.config },
        hardware: conditions(), trainingAtStart: training.activity(),
        total: session.count, completed: 0, runtime: { node: process.versions.node, arch: process.arch },
      };
      ticket.run = run;
      await save(run);
      ticket.task = execute(ticket, model, session, vision, language).catch((error) => ({ ...run, status: 'failed',
        error: 'Could not persist evaluation history: ' + (error.code ?? 'storage error') }));
      return structuredClone(run);
    } catch (error) {
      if (active === ticket) active = undefined;
      throw error;
    }
  }

  return { get, list, retained, retainedList, resultInputs, start, models, inspect, claim, wait, shutdown() { closed = true; active?.controller.abort(); } };
}
