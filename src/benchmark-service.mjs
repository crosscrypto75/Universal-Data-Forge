import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { check, sha } from './dataset-library.mjs';
import { benchmarkProtocol, benchmarkRegistry } from './benchmark-registry.mjs';
import { comparisonReport, comparisonCsv } from './benchmark-report.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function directory(root) {
  const stat = await lstat(root);
  check(stat.isDirectory() && !stat.isSymbolicLink(), 'Invalid benchmark history directory');
}

export function benchmarkService(dir, evaluation) {
  const root = join(dir, '.ufd-benchmarks');
  let active;
  let closed = false;

  async function save(run) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await directory(root);
    const path = join(root, run.id + '.json');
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
      uuid.test(entry.name.slice(0, -5))).map((entry) => get(entry.name.slice(0, -5)))))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  async function compare(ids) {
    check(Array.isArray(ids) && ids.length >= 2 && ids.length <= 8 &&
      new Set(ids).size === ids.length && ids.every((id) => typeof id === 'string' && uuid.test(id)),
    'Select 2 to 8 distinct completed evaluations');
    return comparisonReport(await Promise.all(ids.map((id) => evaluation.get(id))));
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
      const report = await compare(run.evaluations);
      outcome.status = 'complete';
      outcome.comparability = report.comparability;
      if (run.benchmark.domain === 'text-exact-match') {
        outcome.report = report;
        outcome.reportSha256 = sha(JSON.stringify(report));
      }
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

  return { registry: benchmarkRegistry, start, list, get, compare, exportReport, shutdown() { closed = true; } };
}
