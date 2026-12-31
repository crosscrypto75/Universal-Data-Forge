import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { check, sha } from './dataset-library.mjs';
import { referenceVault } from './blind-vault.mjs';
import { inferBlind, protocol } from './blind-inference.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function missing(fn) {
  try { return await fn(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function directory(dir) {
  const info = await lstat(dir);
  check(info.isDirectory() && !info.isSymbolicLink(), 'Invalid evaluation storage');
}

export function blindEvaluation(dataDir, library, training) {
  const root = join(dataDir, '.ufd-evaluation');
  const vault = referenceVault(library);
  let active;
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

  async function models() {
    return (await training.list()).filter((run) =>
      run.status === 'complete' && run.engine === protocol.engine &&
      run.engineVersion === protocol.engineVersion && run.artifact?.sha256)
      .map((run) => ({
        id: run.id, folder: run.folder, classes: run.classes,
        engine: run.engine, sha256: run.artifact.sha256, splitId: run.splitId,
        datasetVersion: run.datasetVersion, finishedAt: run.finishedAt,
      }));
  }

  async function execute(ticket, model, session) {
    const { run, controller } = ticket;
    const outcome = {};
    try {
      const predictions = await inferBlind({
        weights: model.weights, outputs: model.classes.length, inputs: session.inputs(),
        signal: controller.signal, onProgress: (completed) => { run.completed = completed; },
      });
      outcome.metrics = session.finish(predictions);
      outcome.status = 'complete';
    } catch (error) {
      outcome.status = controller.signal.aborted ? 'interrupted' : 'failed';
      outcome.error = error.code ? 'Evaluation storage or process error (' + error.code + ')' : error.message;
    } finally {
      const final = { ...run, ...outcome, finishedAt: new Date().toISOString() };
      try { await save(final); } finally { if (active === ticket) active = undefined; }
    }
  }

  async function start(input) {
    check(!closed && !active, 'Another blind evaluation is active');
    const ticket = { controller: new AbortController() };
    active = ticket;
    try {
      check(typeof input.modelSha256 === 'string' && /^[a-f0-9]{64}$/.test(input.modelSha256),
        'Confirm the model fingerprint');
      const trained = await training.get(input.modelId);
      check(trained.status === 'complete' && trained.engine === protocol.engine &&
        trained.engineVersion === protocol.engineVersion && trained.artifact?.sha256 === input.modelSha256,
      'Choose a completed, compatible model and confirm its fingerprint');
      const artifact = await training.artifact(trained.id, 'model');
      const model = JSON.parse(artifact.bytes);
      check(model.schemaVersion === 1 && model.engine === protocol.engine &&
        model.engineVersion === protocol.engineVersion && model.feature === protocol.feature &&
        model.splitId === trained.splitId && model.datasetVersion === trained.datasetVersion &&
        Array.isArray(model.classes) && model.classes.length >= 2 && model.classes.length <= 32 &&
        model.classes.every((name) => typeof name === 'string' && name.length > 0 && name.length <= 160) &&
        new Set(model.classes).size === model.classes.length &&
        JSON.stringify(model.classes) === JSON.stringify(trained.classes) &&
        Array.isArray(model.weights) && model.weights.length === model.classes.length * 433 &&
        model.weights.every((weight) => Number.isFinite(weight) && Math.abs(weight) <= 1e6),
      'The stored artifact does not match the approved CPU model format or training lineage');
      const session = await vault.authorize(input.folder, model);
      const identity = { ...protocol, splitId: session.splitId, datasetVersion: session.datasetVersion,
        referenceSha256: session.referenceSha256, classes: model.classes };
      const run = {
        schemaVersion: 1, id: randomUUID(), status: 'running', startedAt: new Date().toISOString(),
        folder: session.folder, protocol: identity, comparisonId: sha(JSON.stringify(identity)),
        model: { id: trained.id, sha256: trained.artifact.sha256 },
        total: session.count, completed: 0, runtime: { node: process.versions.node, arch: process.arch },
      };
      ticket.run = run;
      await save(run);
      void execute(ticket, model, session).catch((error) => {
        run.status = 'failed';
        run.error = 'Could not persist evaluation history: ' + (error.code ?? 'storage error');
      });
      return structuredClone(run);
    } catch (error) {
      if (active === ticket) active = undefined;
      throw error;
    }
  }

  return { get, list, start, models, shutdown() { closed = true; active?.controller.abort(); } };
}
