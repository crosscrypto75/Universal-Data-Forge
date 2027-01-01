import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { check, sha } from './dataset-library.mjs';
import { InputError } from './workspace.mjs';
import { benchmarkProtocol, benchmarkRegistry } from './benchmark-registry.mjs';
import { comparisonReport, comparisonCsv } from './benchmark-report.mjs';
import { compareModels, fromUfdBlindComparison, fromUfdTrainingRuns } from './model-comparison/index.mjs';
import { blindSeal, protectedEvaluationSets } from './blind-vault.mjs';
import { verifyEnvelope } from './provenance/ledger.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function directory(root) {
  const stat = await lstat(root);
  check(stat.isDirectory() && !stat.isSymbolicLink(), 'Invalid benchmark history directory');
}

export function benchmarkService(dir, evaluation, { training, library, ledger, rights } = {}) {
  const root = join(dir, '.ufd-benchmarks');
  const recipes = join(root, 'recipes');
  const fingerprint = /^[a-f0-9]{64}$/;
  let active;
  let closed = false;

  async function save(run, folder = root) {
    if (folder !== root) await directory(root);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await directory(folder);
    const path = join(folder, run.id + '.json');
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify(run, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(temporary, path);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  async function get(id) {
    check(typeof id === 'string' && uuid.test(id), 'Invalid benchmark run');
    if (active?.run?.id === id) return structuredClone(active.run);
    let run;
    try {
      await directory(root);
      const path = join(root, id + '.json');
      const stat = await lstat(path);
      check(stat.isFile() && !stat.isSymbolicLink() && stat.size < 128 * 1024, 'Invalid benchmark history');
      run = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    check(run, 'Unknown benchmark run');
    if (run.report || run.reportSha256 || (run.status === 'complete' && run.benchmark?.domain === 'text-exact-match'))
      check(run.report?.schemaVersion === 1 &&
      run.reportSha256 === sha(JSON.stringify(run.report)), 'Stored benchmark report fingerprint changed');
    if (run.status === 'running') {
      run.status = 'interrupted';
      run.finishedAt = new Date().toISOString();
      await save(run);
    }
    return run;
  }

  async function archived(run) {
    if (!run.report) return run;
    await rights.metricRights([finalMetricInputs(run.folder, run.report.dataset, await library.state())], { consult: true });
    return run;
  }

  async function list() {
    let entries;
    try {
      await directory(root);
      entries = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return (await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json') &&
      uuid.test(entry.name.slice(0, -5))).map(async (entry) => {
        const run = await get(entry.name.slice(0, -5));
        try { return await archived(run); }
        catch (error) {
          if (!(error instanceof InputError)) throw error;
          const { report, reportSha256, ...metadata } = run;
          return { ...metadata, reportAccess: 'unavailable' };
        }
      })))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async function storedEvaluations(ids) {
    check(Array.isArray(ids) && ids.length >= 2 && ids.length <= 8 &&
      new Set(ids).size === ids.length && ids.every((id) => typeof id === 'string' && uuid.test(id)),
    'Select 2 to 8 distinct completed evaluations');
    return Promise.all(ids.map((id) => evaluation.get(id)));
  }

  function finalMetricInputs(folder, identity, state) {
    const { splitId, version, referenceSha256 } = identity;
    const plan = state.splits['folder:' + folder.toLowerCase()];
    const keys = state.answerKeys?.[splitId];
    check(plan?.lockedAt && plan.id === splitId && plan.version === version && Array.isArray(keys) &&
      blindSeal(plan, keys) === referenceSha256 && (!plan.blindSeal || plan.blindSeal === referenceSha256),
    'The recorded final test identity is unavailable');
    return { folder, rows: plan.rows.filter((row) => row.partition === 'test') };
  }

  async function compare(ids) {
    const evaluations = await storedEvaluations(ids);
    const { folder, protocol } = evaluations[0];
    check(protocol && evaluations.every((run) => run.status === 'complete' && run.folder === folder &&
      run.protocol?.splitId === protocol.splitId && run.protocol?.datasetVersion === protocol.datasetVersion &&
      run.protocol?.referenceSha256 === protocol.referenceSha256), 'The recorded final test identities differ');
    const inputs = [finalMetricInputs(folder, { ...protocol, version: protocol.datasetVersion }, await library.state())];
    for (const run of evaluations) {
      const evidence = await training.provenanceRun(run.model.id);
      check(evidence.receipt && evidence.run.artifact?.sha256 === run.model.sha256,
        'Historical metrics require the recorded model provenance');
      inputs.push(await training.metricInputs(evidence.run));
    }
    await rights.metricRights(inputs);
    return comparisonReport(evaluations);
  }

  async function recipeOptions() {
    const runs = (await training.list()).filter((run) => run.status === 'complete' && run.artifact && run.provenance);
    const files = await (async () => { await directory(root); await directory(recipes);
      return readdir(recipes, { withFileTypes: true }); })().catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return [];
    });
    return { runs: runs.map(({ id, folder, engine, config, splitId, artifact, finishedAt }) =>
      ({ id, folder, engine, seed: config.seed, splitId, sha256: artifact.sha256, finishedAt })),
    reports: files.filter((file) => file.isFile() && file.name.endsWith('.json'))
      .map((file) => file.name.slice(0, -5)).filter((id) => fingerprint.test(id)).sort() };
  }

  async function compareRecipes(input) {
    check(input && Object.keys(input).every((key) => ['ids', 'acceptance', 'hardware', 'criteria'].includes(key)) &&
      Array.isArray(input.ids) && input.ids.length >= 2 && input.ids.length <= 16 &&
      new Set(input.ids).size === input.ids.length && input.ids.every((id) => typeof id === 'string' && uuid.test(id)),
    'Select 2 to 16 distinct signed training runs');
    const runs = [];
    const receipts = [];
    const inputs = [];
    for (const id of [...input.ids].sort()) {
      const { run, receipt, dataset } = await training.provenanceRun(id);
      check(run.status === 'complete' && run.artifact && run.provenance && receipt && dataset === 'matching-locked-manifest',
        'Recipe comparison requires an authenticated training run and an unchanged validation partition');
      inputs.push(await training.metricInputs(run));
      await training.artifact(id, 'model');
      runs.push(run);
      receipts.push({ id, ...receipt, artifactSha256: run.artifact.sha256 });
    }
    const analysisRights = await rights.metricRights(inputs);
    const { protocol, results } = fromUfdTrainingRuns(runs);
    check(results.every((row) => row.evaluationSha256 === protocol.evaluationSha256 && row.protocol.id === protocol.id),
      'Choose runs with the same verified validation partition and modality');
    check(new Set(runs.map(({ base }) => Boolean(base))).size === 1, 'Incompatible validation modalities');
    if (input.acceptance !== undefined) protocol.acceptance = input.acceptance;
    if (input.hardware !== undefined) protocol.hardware = input.hardware;
    const lockedEvaluationSets = (await protectedEvaluationSets(library)).map(({ digest }) => digest).filter(Boolean);
    const report = compareModels({ protocol, results, lockedEvaluationSets,
      ...(input.criteria === undefined ? {} : { selection: { criteria: input.criteria } }) });
    const id = sha(JSON.stringify({ reportId: report.reportId, receipts, analysisRights }));
    const value = { id, report, receipts, analysisRights };
    const { manifest } = await ledger.signedManifest(value);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await save({ id, manifest }, recipes);
    return value;
  }

  async function recipeReport(id) {
    check(fingerprint.test(id), 'Invalid comparison identifier');
    const path = join(recipes, id + '.json');
    const stat = await (async () => { await directory(root); await directory(recipes); return lstat(path); })()
      .catch((error) => { if (error.code !== 'ENOENT') throw error; });
    check(stat, 'Unknown comparison report');
    check(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 32 * 1024 ** 2, 'Invalid comparison history');
    const { manifest } = JSON.parse(await readFile(path, 'utf8'));
    const { publicKey } = await ledger.snapshot({ full: true });
    check(verifyEnvelope(manifest, publicKey) && manifest.body.value?.id === id, 'Comparison history authentication failed');
    const value = manifest.body.value;
    const inputs = [];
    for (const receipt of value.receipts) {
      const evidence = await training.provenanceRun(receipt.id);
      check(evidence.receipt && evidence.run.artifact?.sha256 === receipt.artifactSha256,
        'The archived comparison sources cannot be authenticated');
      inputs.push(await training.metricInputs(evidence.run));
    }
    return { ...value, currentRights: await rights.metricRights(inputs, { consult: true }) };
  }

  async function describeFinal(ids) {
    const existing = await compare(ids);
    const sealed = await protectedEvaluationSets(library);
    check(sealed.some(({ digest, id, version }) => digest === existing.dataset.referenceSha256 &&
      id === existing.dataset.splitId && version === existing.dataset.version),
    'The protected evaluation identity is unavailable');
    const input = fromUfdBlindComparison(existing);
    return compareModels({ ...input, lockedEvaluationSets: sealed.map(({ digest }) => digest).filter(Boolean) });
  }

  async function exportReport(ids, format) {
    check(['json', 'csv'].includes(format), 'Choose JSON or CSV');
    const report = await compare(ids);
    return format === 'json' ? JSON.stringify(report, null, 2) + '\n' : comparisonCsv(report);
  }

  async function execute(ticket, lease) {
    const { run } = ticket;
    const outcome = {};
    try {
      for (const model of run.models) {
        if (closed) throw Error('Benchmark interrupted');
        const evaluationRun = await evaluation.start({ folder: run.folder, ...model }, lease.token);
        run.evaluations.push(evaluationRun.id);
        await save(run);
        const result = await evaluation.wait(evaluationRun.id);
        check(result.status === 'complete', result.error ?? 'Evaluation did not complete');
        check(result.comparisonId === run.comparisonId, 'Locked benchmark version changed');
        run.completed++;
        await save(run);
      }
      const report = comparisonReport(await storedEvaluations(run.evaluations));
      outcome.status = 'complete';
      outcome.comparability = report.comparability;
      outcome.report = report;
      outcome.reportSha256 = sha(JSON.stringify(report));
    } catch (error) {
      outcome.status = closed ? 'interrupted' : 'failed';
      outcome.error = error.code ? 'Benchmark process or storage error (' + error.code + ')' : error.message;
    } finally {
      try { await save({ ...run, ...outcome, finishedAt: new Date().toISOString() }); }
      finally {
        lease.release();
        if (active === ticket) active = undefined;
      }
    }
  }

  async function start(input) {
    check(!closed && !active, 'Another benchmark is running');
    const spec = benchmarkProtocol(input.protocolId);
    check(spec, 'This benchmark protocol has no compatible engine');
    check(input.acknowledgeFinalTest === true, 'Confirm the independence limit of repeated final-test consultation');
    check(Array.isArray(input.models) && input.models.length >= 2 && input.models.length <= 8 &&
      input.models.every((model) => typeof model?.modelId === 'string' && uuid.test(model.modelId) &&
        /^[a-f0-9]{64}$/.test(model.modelSha256 ?? '')) &&
      new Set(input.models.map((model) => model.modelId)).size === input.models.length &&
      new Set(input.models.map((model) => model.modelSha256)).size === input.models.length,
    'Select 2 to 8 models with distinct verified fingerprints');

    const lease = evaluation.claim();
    const ticket = {};
    active = ticket;
    try {
      const models = input.models.map(({ modelId, modelSha256 }) => ({ modelId, modelSha256 }));
      const identities = [];
      for (const model of models) {
        const result = await evaluation.inspect({ folder: input.folder, ...model });
        check(result.protocolId === spec.blindProtocol, 'Selected model is incompatible with this benchmark protocol');
        identities.push(result.comparisonId);
      }
      check(new Set(identities).size === 1, 'Selected models do not share the same locked comparison protocol');
      const run = {
        id: randomUUID(), schemaVersion: 1, folder: input.folder, status: 'running',
        startedAt: new Date().toISOString(), benchmark: spec, comparisonId: identities[0],
        models, evaluations: [], completed: 0,
      };
      ticket.run = run;
      await save(run);
      void execute(ticket, lease).catch(() => {
        // If storage failed, keep the last record for recovery as interrupted after restart.
      });
      return structuredClone(run);
    } catch (error) {
      lease.release();
      active = undefined;
      throw error;
    }
  }

  return { registry: benchmarkRegistry, start, list, async get(id) { return archived(await get(id)); }, compare, exportReport, recipeOptions, compareRecipes, recipeReport, describeFinal, shutdown() { closed = true; } };
}
