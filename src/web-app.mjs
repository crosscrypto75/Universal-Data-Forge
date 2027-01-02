import { benchmarkService } from './benchmark-service.mjs';
import { aiConnections } from './ai-connections.mjs';
import { blindEvaluation } from './blind-evaluation.mjs';
import { isSealedDigest } from './blind-vault.mjs';
import { trainingService } from './training-service.mjs';
import { experimentService } from './experiment-service.mjs';
import { splitService } from './dataset-splits.mjs';
import { annotationService } from './dataset-annotations.mjs';
import { datasetLibrary } from './dataset-library.mjs';
import { createImporter } from './dataset-import/importer.mjs';
import { datasetQuality } from './dataset-quality.mjs';
import { zipLimits } from './dataset-import/zip.mjs';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { localConnector } from './connectors/local.mjs';
import { descriptors, mediaTypes, matchesMediaHeader } from './collection/types.mjs';
import { datasetRights, RetentionError } from './rights/service.mjs';
import { provenanceLedger } from './provenance/ledger.mjs';
import { loadProvenance, manifestFromUfd, provenanceReport, verifyArtifacts } from './provenance/index.mjs';
import { classifyRecordLicense } from './collection/rights.mjs';
import { largeDownload } from './connectors/hugging-face.mjs';
import { maxCodeBytes } from './connectors/github.mjs';
import { registryFor } from './connectors/registry.mjs';
import { datasetRoot, workspace, manifest, InputError } from './workspace.mjs';
import { createServer } from 'node:http';
import { mkdir, readFile, rename, unlink, writeFile, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GbifOccurrenceConnector, classifyLicense } from './connectors/gbif.mjs';
import { collect } from './collection/pipeline.mjs';
import {
  downloadEligible,
  createSha256Deduper,
  recoverCompletedDownload,
} from './collection/download.mjs';

const MAX = 50;
const asset = (file) => readFile(new URL('./web/' + file, import.meta.url), 'utf8');
const styles = await asset('style.css'),
  client =
    (await asset('client.js')) +
    '\n' +
    (await asset('local.js')) +
    '\n' +
    (await asset('dataset-library.js')) + '\n' +
    (await asset('experiment-view.js')) + '\n' +
    (await asset('training-view.js')) + '\n' +
    (await asset('ai-connections-view.js')) + '\n' +
    (await asset('blind-view.js')) + '\n' +
    (await asset('benchmark-view.js')) + '\n' +
    (await asset('views.js'));
const html = (await asset('index.html'))
  .replace('/*styles*/', () => styles)
  .replace('/*client*/', () => client);

function accepts(filter, license) {
  if (filter === 'all') return true;
  if (classifyLicense(license) !== 'eligible') return false;
  const kind = /zero|cc0/i.test(license) ? 'cc0' : /sa/i.test(license) ? 'by-sa' : 'by';
  return filter === 'eligible' || kind === filter;
}

function json(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(value));
}
async function body(req, maximum = 100_000) {
  req.setEncoding('utf8');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > maximum) throw new RangeError('request body too large');
  }
  const value = text ? JSON.parse(text) : {};
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new InputError('Expected object');
  return value;
}
const nameFor = (record) =>
  createHash('sha256').update(String(record.photoId)).digest('hex').slice(0, 40) +
  (record.extension ? '.' + record.extension : '.img');

export function createUfdServer({
  fetchImpl,
  dataDir,
  connector,
  persistWorkspace = !!dataDir || (!connector && !fetchImpl),
  fs = { mkdir, readFile, rename, unlink, writeFile },
  pipeline = collect,
  download = downloadEligible,
  recover = recoverCompletedDownload,
  provenanceTrustDir,
} = {}) {
  dataDir ??= resolve(process.cwd(), 'data');
  const registry = registryFor(
      connector ?? new GbifOccurrenceConnector({ fetchImpl }),
      localConnector(dataDir),
      fetchImpl,
    ),
    catalog = workspace(dataDir, registry, persistWorkspace),
    library = datasetLibrary(dataDir, catalog),
    annotations = annotationService(library),
    provenance = provenanceLedger(dataDir, provenanceTrustDir),
    rights = datasetRights(library, provenance),
    splits = splitService(library, rights),
    training = trainingService(dataDir, splits, fetchImpl, catalog.snapshot, rights, provenance),
    evaluation = blindEvaluation(dataDir, library, training, rights),
    benchmarks = benchmarkService(dataDir, evaluation, { training, library, ledger: provenance, rights }),
    ai = aiConnections(dataDir),
    jobs = new Map(),
    searches = new Map(),
    latestRightsByUrl = new Map();
  async function retainedSource(digest, row, folder) {
    const state = await rights.open(await library.state(), true);
    if (isSealedDigest(state, digest)) throw new InputError('Locked final test files are reserved for blind evaluation');
    if (!rights.sourceRetained(state, folder, row)) throw new RetentionError('Source retention denied');
  }
  let jobQueue = Promise.resolve();
  function commitImport(save) {
    const pending = jobQueue.then(async () => {
      if (!(await catalog.enabled('Local'))) throw new InputError('Local source disabled');
      return library.exclusive(save);
    });
    jobQueue = pending.catch(() => {});
    return pending;
  }
  const bulk = createImporter({ dataDir, library, commit: commitImport });
  // Recover interrupted publications before serving import or quality requests.
  void bulk.prepare().catch(() => {});
  const quality = datasetQuality(library, { dataDir });
  const experiments = experimentService({ library, training, ledger: provenance, quality });
  async function importZip(req, res, params) {
    await bulk.prepare();
    const size = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(size) || size < 22 || size > zipLimits.maxArchiveBytes)
      throw new InputError('Invalid archive size');
    if (req.headers['x-ufd-rights'] !== 'private-use') throw new InputError('Confirm permission for private use');
    await mkdir(dataDir, { recursive: true });
    const temporary = join(dataDir, '.ufd-import-' + randomUUID());
    await mkdir(temporary, { mode: 0o700 });
    const archive = join(temporary, 'upload.zip');
    const stop = new AbortController();
    const abort = () => { if (!res.writableEnded) stop.abort(); };
    res.once('close', abort);
    try {
      let received = 0;
      await streamPipeline(req, async function* (chunks) {
        for await (const chunk of chunks) {
          received += chunk.length;
          if (received > size) throw new InputError('Unexpected archive size');
          yield chunk;
        }
      }, createWriteStream(archive, { flags: 'wx', mode: 0o600 }), { signal: stop.signal });
      if (received !== size) throw new InputError('Incomplete archive');
      const report = await bulk.importArchive({ archive, folder: params.get('folder'),
        manifest: params.get('manifest') || undefined, rights: 'private-use',
        mode: params.get('mode') ?? 'strict', signal: stop.signal });
      if (!res.destroyed) return json(res, 200, report);
    } finally {
      res.removeListener('close', abort);
      await rm(temporary, { recursive: true, force: true });
    }
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (
        !/^127\.0\.0\.1(:\d+)?$/.test(req.headers.host) &&
        !/^localhost(:\d+)?$/.test(req.headers.host)
      )
        return json(res, 403, { error: 'Local access only' });
      if (
        req.method === 'POST' &&
        req.headers.origin &&
        req.headers.origin !== 'http://' + req.headers.host
      )
        return json(res, 403, { error: 'Invalid origin' });
      if (url.pathname.startsWith('/api/local/')) {
        if (!(await catalog.enabled('Local')))
          return json(res, 403, { error: 'Local source disabled' });
        const local = registry.get('Local').client;
        if (req.method === 'POST' && url.pathname === '/api/local/import') {
          if (req.headers['content-type'] !== 'application/octet-stream')
            return json(res, 415, { error: 'Expected binary upload' });
          await bulk.prepare();
          return json(res, 201, await local.ingest(req, url.searchParams, commitImport));
        }
        if (req.method === 'POST' && url.pathname === '/api/local/import-zip') {
          if (req.headers['content-type'] !== 'application/octet-stream')
            return json(res, 415, { error: 'Expected binary upload' });
          return await importZip(req, res, url.searchParams);
        }
        if (req.method === 'GET' && url.pathname === '/api/local/download') {
          return await local.download(url.searchParams, res, (digest, record, folder) =>
            retainedSource(digest, library.describeRecord(folder, record), folder));
        }
        if (
          req.method === 'POST' &&
          url.pathname === '/api/local/search' &&
          req.headers['content-type'] === 'application/json'
        ) {
          return json(res, 200, await local.search(await body(req)));
        }
        return json(res, 404, { error: 'Unknown local operation' });
      }
      if (
        req.method === 'POST' &&
        !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')
      )
        return json(res, 415, { error: 'Expected JSON' });
      if (url.pathname === '/api/workspace' && ['GET', 'POST'].includes(req.method)) {
        if (req.method === 'POST') await catalog.command(await body(req));
        return json(res, 200, { ...(await catalog.snapshot()), types: descriptors });
      }
      if (url.pathname === '/api/benchmarks/recipes') {
        if (req.method === 'GET') return json(res, 200, await benchmarks.recipeOptions());
        if (req.method === 'POST') return json(res, 200, await benchmarks.compareRecipes(await body(req)));
      }
      const recipeReport = /^\/api\/benchmarks\/recipes\/([a-f0-9]{64})$/.exec(url.pathname);
      if (recipeReport && req.method === 'GET') return json(res, 200, await benchmarks.recipeReport(recipeReport[1]));
      if (url.pathname === '/api/benchmarks/describe-final' && req.method === 'POST') {
        const input = await body(req);
        if (!input || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'ids'))
          throw new InputError('The final test is descriptive only');
        return json(res, 200, await benchmarks.describeFinal(input.ids));
      }
      if (url.pathname === '/api/benchmarks/registry' && req.method === 'GET')
        return json(res, 200, await benchmarks.registry());
      if (url.pathname === '/api/benchmarks/runs') {
        if (req.method === 'GET') return json(res, 200, await benchmarks.list());
        if (req.method === 'POST') return json(res, 202, await benchmarks.start(await body(req)));
      }
      const benchmarkRun = /^\/api\/benchmarks\/runs\/([a-f0-9-]+)$/.exec(url.pathname);
      if (req.method === 'GET' && benchmarkRun)
        return json(res, 200, await benchmarks.get(benchmarkRun[1]));
      if (url.pathname === '/api/benchmarks/compare' && req.method === 'POST')
        return json(res, 200, await benchmarks.compare((await body(req)).ids));
      if (url.pathname === '/api/benchmarks/export' && req.method === 'POST') {
        const { ids, format } = await body(req);
        const exported = await benchmarks.exportReport(ids, format);
        res.writeHead(200, {
          'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="ufd-benchmark.' + format + '"',
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        });
        return res.end(exported);
      }
      if (url.pathname === '/api/evaluation/models' && req.method === 'GET')
        return json(res, 200, await evaluation.models());
      if (url.pathname === '/api/evaluation/runs') {
        if (req.method === 'GET') return json(res, 200, await evaluation.retainedList());
        if (req.method === 'POST') return json(res, 202, await evaluation.start(await body(req)));
      }
      const evaluationRun = /^\/api\/evaluation\/runs\/([a-f0-9-]+)$/.exec(url.pathname);
      if (req.method === 'GET' && evaluationRun)
        return json(res, 200, await evaluation.retained(await evaluation.get(evaluationRun[1])));
      if (url.pathname === '/api/ai/connections' && req.method === 'GET') return json(res, 200, await ai.snapshot());
      if (url.pathname.startsWith('/api/ai/') && req.method === 'POST') {
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
          return json(res, 415, { error: 'Expected JSON request' });
        if (url.pathname === '/api/ai/settings') return json(res, 200, await ai.configure(await body(req, 8192)));
        if (url.pathname === '/api/ai/test') return json(res, 200, await ai.test());
        if (url.pathname === '/api/ai/model') return json(res, 200, await ai.inspect(await body(req, 8192)));
        if (url.pathname === '/api/ai/infer') return json(res, 200, await ai.infer(await body(req, 16384)));
        if (url.pathname === '/api/ai/cancel') return json(res, 200, ai.cancel());
      }
      if (url.pathname === '/api/experiments/options' && req.method === 'GET')
        return json(res, 200, await experiments.options());
      if (url.pathname === '/api/experiments' && req.method === 'GET')
        return json(res, 200, await experiments.list());
      if (url.pathname === '/api/experiments' && req.method === 'POST')
        return json(res, 201, await experiments.create(await body(req)));
      const campaign = /^\/api\/experiments\/([a-f0-9-]+)(?:\/(approve|prepare))?$/.exec(url.pathname);
      if (campaign && !campaign[2] && req.method === 'GET')
        return json(res, 200, await experiments.get(campaign[1]));
      if (campaign?.[2] === 'approve' && req.method === 'POST')
        return json(res, 200, await experiments.approve(campaign[1], await body(req)));
      if (campaign?.[2] === 'prepare' && req.method === 'POST')
        return json(res, 200, await experiments.prepare(campaign[1], await body(req)));
      if (url.pathname === '/api/compute/inventory' && req.method === 'GET')
        return json(res, 200, await training.resourceAdvice({ providerId: url.searchParams.get('provider') ?? 'local' }));
      if (url.pathname === '/api/compute/plan' && req.method === 'POST') {
        const request = await body(req);
        if (!request.workload || Array.isArray(request.workload) || typeof request.workload !== 'object')
          throw new InputError('Provide the workload to estimate');
        return json(res, 200, await training.resourceAdvice(request));
      }
      if (url.pathname === '/api/compute/providers' && req.method === 'GET')
        return json(res, 200, await training.computeProviders(url.searchParams.get('refresh') === '1'));
      if (url.pathname === '/api/training/engines' && req.method === 'GET')
        return json(res, 200, await training.engines(url.searchParams.get('refresh') === '1'));
      if (url.pathname === '/api/training/selection' && req.method === 'GET')
        return json(res, 200, await training.summary(url.searchParams.get('folder'), url.searchParams.get('engine') ?? undefined));
      if (url.pathname === '/api/training/estimate' && req.method === 'POST')
        return json(res, 200, await training.estimate(await body(req)));
      if (url.pathname === '/api/training/base-retention' && req.method === 'POST') {
        const input = await body(req, 4096);
        return json(res, 200, await rights.recordBase(await training.baseRevision(input), input));
      }
      if (url.pathname === '/api/training/weights' && req.method === 'GET')
        return json(res, 200, await training.weights());
      if (url.pathname === '/api/training/language-models' && req.method === 'GET')
        return json(res, 200, await training.textBases());
      if (url.pathname === '/api/training/weights' && req.method === 'POST')
        return json(res, 201, await training.downloadWeights(await body(req)));
      if (url.pathname === '/api/training/runs') {
        if (req.method === 'GET') return json(res, 200, await training.retainedList());
        if (req.method === 'POST') return json(res, 202, await training.start(await body(req)));
      }
      const trainingRun = new RegExp('^/api/training/runs/([a-f0-9-]+)(?:/(cancel|resume|artifact|revalidate|preview|cleanup-remote|publication|provenance))?$').exec(url.pathname);
      if (trainingRun) {
        const [, id, action] = trainingRun;
        if (req.method === 'GET' && !action) return json(res, 200, await training.retained(await training.get(id)));
        if (req.method === 'POST' && action === 'cancel') {
          const run = await training.cancel(id);
          return json(res, 202, { id: run.id, status: run.status });
        }
        if (req.method === 'POST' && action === 'cleanup-remote') {
          const run = await training.cleanupRemote(id, (await body(req)).confirmed);
          return json(res, 200, { id: run.id, status: run.status, cleanedAt: run.remote.cleanedAt });
        }
        if (req.method === 'POST' && ['revalidate', 'preview', 'resume'].includes(action))
          await training.retained(await training.get(id));
        if (req.method === 'POST' && action === 'revalidate') return json(res, 200, await training.revalidate(id));
        if (req.method === 'POST' && action === 'preview') return json(res, 200, await training.preview(id, await body(req, 8192)));
        if (req.method === 'POST' && action === 'resume') return json(res, 202, await training.resume(id));
        if (req.method === 'GET' && action === 'provenance') {
          const { run, receipt, dataset } = await training.provenanceRun(id);
          try { await training.retained(run); }
          catch (error) {
            if (!(error instanceof RetentionError) || !receipt) throw error;
            const proof = await provenance.signedManifest({ runId: run.id, trainingReceipt: receipt,
              currentDataset: dataset, access: 'minimal-proof-only' });
            return json(res, 200, proof);
          }
          const manifest = manifestFromUfd({ runs: [run], redacted: true });
          const graph = loadProvenance(manifest);
          const roots = { training: join(dataDir, '.ufd-training'), weights: join(dataDir, '.ufd-vision-weights'),
            bases: process.env.UFD_LANGUAGE_MODELS_DIR || join(dataDir, '.ufd-language-bases') };
          const verification = await verifyArtifacts(graph, { roots });
          const report = provenanceReport(graph, { verification });
          const signed = await provenance.signedManifest({ graph: manifest, report,
            trainingReceipt: receipt, lineage: run.provenance ?? null, currentDataset: dataset });
          res.setHeader('content-disposition', 'attachment; filename="model-provenance.json"');
          return json(res, 200, signed);
        }
        if (action) await training.retained(await training.get(id));
        if (req.method === 'GET' && action === 'publication')
          return json(res, 200, await training.publication(id));
        if (req.method === 'GET' && action === 'artifact') {
          const artifact = await training.artifact(id, url.searchParams.get('type'), Number(url.searchParams.get('epoch')));
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(artifact.bytes.length),
            'content-disposition': 'attachment; filename="' + artifact.name + '"',
            'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
          });
          return res.end(artifact.bytes);
        }
      }
      if (url.pathname === '/api/datasets/split') {
        if (req.method === 'GET') return json(res, 200, await splits.get(url.searchParams.get('folder')));
        if (req.method === 'POST') return json(res, 200, await splits.prepare(await body(req, 1_300_000)));
      }
      if (url.pathname === '/api/datasets/split/lock' && req.method === 'POST')
        return json(res, 200, await splits.lock(await body(req)));
      if (url.pathname === '/api/datasets/split/export' && req.method === 'GET') {
        const data = await splits.exportPartition(url.searchParams.get('folder'), url.searchParams.get('partition'),
          url.searchParams.get('distribution') === 'true');
        res.setHeader('content-disposition', 'attachment; filename="partition.json"');
        return json(res, 200, data);
      }
      if (url.pathname === '/api/datasets/split/blind-index' && req.method === 'GET') {
        const data = await splits.blindIndex(url.searchParams.get('folder'));
        res.setHeader('content-disposition', 'attachment; filename="blind-index.json"');
        return json(res, 200, data);
      }
      if (url.pathname === '/api/datasets/annotation') {
        if (req.method === 'POST') return json(res, 200, await annotations.annotate(await body(req)));
        if (req.method === 'GET') return json(res, 200,
          await annotations.history(url.searchParams.get('folder'), url.searchParams.get('id')));
      }
      if (url.pathname === '/api/datasets/rights') {
        if (req.method === 'GET' && url.searchParams.get('deletion-plan') === '1') {
          const { datasets } = await catalog.snapshot();
          return json(res, 200, await rights.deletionPlan(url.searchParams.get('folder'), datasets.map(({ folder }) => folder), await training.list()));
        }
        if (req.method === 'GET') return json(res, 200, await rights.status(url.searchParams.get('folder')));
        if (req.method === 'POST') return json(res, 200, await rights.record(await body(req)));
      }
      if (url.pathname === '/api/datasets/quality' && req.method === 'GET') {
        await bulk.prepare();
        return json(res, 200, await quality.report(url.searchParams.get('folder')));
      }
      if (url.pathname === '/api/datasets/files' && req.method === 'GET') {
        const folder = url.searchParams.get('folder');
        const state = await rights.open(await library.state(), true);
        return json(res, 200, await library.list(folder, Object.fromEntries(url.searchParams),
          (_state, row) => rights.sourceRetained(state, folder, row)));
      }
      if (url.pathname === '/api/datasets/membership' && req.method === 'POST') {
        return json(res, 200, await library.move(await body(req)));
      }
      if (url.pathname === '/api/datasets/export' && req.method === 'GET') {
        const data = await library.list(url.searchParams.get('folder'), {},
          (state, row) => !isSealedDigest(state, row.sha256));
        const distribution = url.searchParams.get('distribution') === 'true';
        const stored = await library.state();
        const state = await rights.open(stored, true);
        const rows = data.records.filter((row) => !isSealedDigest(state, row.sha256) &&
          rights.sourceRetained(state, data.folder, row));
        const records = distribution ? rows.map((row) => {
          const provenance = row.provenance;
          const decision = rights.enforce(state, data.folder, row, 'redistribute',
            { attribution: Boolean(provenance.creator || provenance.authors?.length) });
          return { ...row, obligations: decision.obligations };
        }) : rows;
        res.setHeader('content-disposition', 'attachment; filename="dataset-manifest.json"');
        return json(res, 200, { ...data, records });
      }
      if (url.pathname === '/api/datasets/file' && req.method === 'GET') {
        const entry = await library.download(url.searchParams.get('folder'), url.searchParams.get('id'), retainedSource);
        res.writeHead(200, {
          'content-type': 'application/octet-stream', 'content-length': String(entry.bytes),
          'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; sandbox",
          'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(entry.title).replaceAll("'", '%27'),
        });
        return await streamPipeline(createReadStream(entry.path), res);
      }
      if (req.method === 'POST' && url.pathname === '/api/connectors/check') {
        const { source } = await body(req);
        const client = registry.get(source)?.client;
        if (!(await catalog.enabled(source)) || typeof client?.probe !== 'function')
          throw new InputError('Unavailable source');
        const started = Date.now();
        try {
          const sample = await client.probe();
          return json(res, 200, { source, sample, elapsedMs: Date.now() - started });
        } catch (error) {
          return json(res, 502, { error: error.message });
        }
      }
      const stop = req.method === 'POST' && url.pathname.match(/^\/api\/jobs\/([\w-]+)\/stop$/);
      if (stop) {
        const job = jobs.get(stop[1]);
        if (!job) return json(res, 404, { error: 'job not found' });
        if (job.status !== 'running' || (!job.queued && job.completed + 1 >= job.total))
          return json(res, 409, { error: 'No pending files' });
        job.stopRequested = true;
        return json(res, 202, job);
      }
      if (req.method === 'GET' && url.pathname === '/api/jobs')
        return json(res, 200, [...jobs.values()].reverse());
      if (req.method === 'GET' && url.pathname === '/api/manifest') {
        const folder = url.searchParams.get('folder');
        const data = await manifest(dataDir, folder);
        if (!data) return json(res, 404, { error: 'No manifest' });
        res.setHeader('content-disposition', 'attachment; filename="manifest.json"');
        const state = await rights.open(await library.state(), true);
        const denied = new Set();
        const records = data.records.filter((record) => {
          const row = library.describeRecord(folder, record);
          const digest = row?.sha256;
          if (isSealedDigest(state, digest) || !rights.sourceRetained(state, folder, row)) {
            if (digest) denied.add(digest);
            return false;
          }
          return true;
        });
        return json(res, 200, { ...data, records,
          ...(data.imports ? { imports: data.imports.map((batch) => ({ ...batch,
            items: batch.items.filter((item) => !denied.has(item.sha256 ?? item.download?.sha256)) })) } : {}) });
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(html);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/models/reference') {
        const { searchId, photoId } = await body(req);
        const search = searches.get(searchId);
        const record = search?.records.find((item) => item.photoId === photoId);
        if (search?.source !== 'Hugging Face' || record?.type !== 'model' || !(await catalog.enabled(search.source)))
          throw new InputError('Select a reviewed Hugging Face model');
        return json(res, 201, await catalog.referenceModel(record));
      }
      if (req.method === 'POST' && url.pathname === '/api/search') {
        const input = await body(req),
          limit = input.limit ?? MAX;
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX)
          return json(res, 400, { error: 'limit must be an integer from 1 to 50' });
        const { query = '', license = 'all', source = 'GBIF', type = 'image' } = input;
        if (
          typeof query !== 'string' ||
          query.length > 250 ||
          !['all', 'eligible', 'cc0', 'by', 'by-sa'].includes(license) ||
          !(await catalog.enabled(source)) ||
          !registry.get(source)?.search ||
          !registry.get(source).types.includes(type) ||
          (source === 'GitHub' && !['all', 'eligible'].includes(license))
        )
          return json(res, 400, { error: 'Invalid search options' });
        const { client: provider, search: searchSource } = registry.get(source);
        const filters = {};
        if (source === 'Hugging Face') {
          for (const key of ['task', 'architecture', 'format', 'licenseId']) {
            const value = input.filters?.[key] ?? '';
            if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]{0,80}$/.test(value.trim()))
              throw new InputError('Invalid Hugging Face filter');
            filters[key] = value.trim();
          }
        }
        const acceptLicense = (value) => {
          if (source === 'GitHub') return classifyRecordLicense({ source, type, license: value }) === 'eligible';
          if (['Hugging Face', 'Zenodo'].includes(source) && license === 'eligible')
            return classifyRecordLicense({ source, type, license: value }) === 'eligible';
          return accepts(license, value);
        };
        const prior = jobQueue;
        let release;
        jobQueue = new Promise((resolve) => {
          release = resolve;
        });
        await prior;
        try {
          if (!(await catalog.enabled(source))) throw new InputError('Source disabled');
          const result = await searchSource(
            query,
            { limit, acceptLicense, license, type, filters },
            input.taxonKey,
          );
          if (result.choices) return json(res, 200, { choices: result.choices });
          const { taxa } = result;
          const records = result.records.filter((r) => acceptLicense(r.license)).slice(0, limit),
            searchId = randomUUID();
          for (const record of records)
            if (record.mediaUrl) latestRightsByUrl.set(record.mediaUrl, record.license);
          await catalog.remember({
            query: query.trim() || taxa.join(' · '),
            sample: !query.trim(),
            source,
            type,
            filters,
            license,
            limit,
            count: records.length,
          });
          searches.set(searchId, {
            records,
            source,
            provider,
            type,
            filters,
            query: query.trim() || taxa.join(' · '),
            sample: !query.trim(),
            limit,
            license,
          });
          while (searches.size > 16) searches.delete(searches.keys().next().value);
          return json(res, 200, {
            searchId,
            records: records
              .filter((r) => acceptLicense(r.license))
              .slice(0, limit)
              .map((r) => ({ ...r, eligibility: classifyRecordLicense(r) })),
            source,
            warning: result.warning,
            maximum: source === 'Openverse' ? 20 : MAX,
            taxa,
          });
        } finally {
          release();
        }
      }
      const preview = req.method === 'GET' && url.pathname.match(/^\/api\/previews\/(.+)$/);
      if (preview) {
        let photoId;
        try {
          photoId = decodeURIComponent(preview[1]);
        } catch {
          return json(res, 400, { error: 'invalid photo id' });
        }
        const search = searches.get(url.searchParams.get('searchId'));
        const provider = search?.provider;
        const record = (search?.records ?? []).find((item) => item.photoId === photoId);
        if (
          !record ||
          !registry.get(search.source)?.operations.includes('preview') ||
          !(await catalog.enabled(search.source)) ||
          classifyRecordLicense(record) !== 'eligible'
        )
          return json(res, 404, { error: 'preview is not eligible' });
        const playbackMime = mediaTypes[record.type]?.[record.extension];
        if (playbackMime && record.size > 10_000_000)
          return json(res, 413, { error: 'Preview exceeds the 10 MB limit' });
        const response = await provider.rateLimitedFetch(
          record.mediaUrl,
          { headers: { accept: playbackMime ? playbackMime + ',application/ogg,application/octet-stream' : 'image/png,image/jpeg,image/gif,image/webp' } },
          (currentUrl, request) => {
            if (request.redirected)
              throw new Error('preview source redirected; refusing unverifiable attribution');
            const assessment = provider.getMediaLicenseAssessment?.(currentUrl);
            if (
              assessment?.eligibility !== 'eligible' ||
              assessment.license !== record.license ||
              latestRightsByUrl.get(record.mediaUrl) !== record.license
            )
              throw new Error('preview rights are unknown or pending');
          },
        );
        const mediaType = response.headers
          .get('content-type')
          ?.split(';', 1)[0]
          .trim()
          .toLowerCase();
        if (
          !response.ok ||
          !(playbackMime
            ? (mediaType?.startsWith(record.type + '/') || ['application/ogg', 'application/octet-stream'].includes(mediaType))
            : ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mediaType))
        ) {
          await response.body?.cancel();
          return json(res, 502, { error: playbackMime ? 'source did not return a supported media format' : 'source did not return a supported raster image' });
        }
        const reader = response.body?.getReader();
        if (!reader) return json(res, 502, { error: 'image response has no body' });
        const chunks = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 10_000_000) {
              await reader.cancel();
              return json(res, 413, { error: 'preview exceeds the 10 MB limit' });
            }
            chunks.push(Buffer.from(value));
          }
        } finally {
          reader.releaseLock();
        }
        const content = Buffer.concat(chunks);
        if (playbackMime && !matchesMediaHeader(record.type, record.extension, content.subarray(0, 64)))
          return json(res, 502, { error: 'media does not match the reviewed format' });
        const range = playbackMime ? /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '') : null;
        const start = range ? Number(range[1]) : 0;
        const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (range && (start >= size || start > end)) {
          res.writeHead(416, { 'content-range': 'bytes */' + size });
          return res.end();
        }
        const payload = range ? content.subarray(start, end + 1) : content;
        res.writeHead(range ? 206 : 200, {
          'content-type': playbackMime ?? response.headers.get('content-type'),
          'content-length': String(payload.length),
          ...(playbackMime ? { 'accept-ranges': 'bytes' } : {}),
          ...(range ? { 'content-range': 'bytes ' + start + '-' + end + '/' + size } : {}),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(payload);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/downloads') {
        const input = await body(req),
          ids = input.photoIds,
          search = searches.get(input.searchId),
          provider = search?.provider,
          searchRecords = search?.records;
        if (search && !(await catalog.enabled(search.source)))
          throw new InputError('Source disabled');
        if (
          !Array.isArray(ids) ||
          ids.length < 1 ||
          ids.length > MAX ||
          new Set(ids).size !== ids.length
        )
          return json(res, 400, { error: 'photoIds must contain 1 to 50 unique searched records' });
        const selected = ids.map((id) => searchRecords?.find((r) => r.photoId === id));
        if (selected.some((r) => !r?.mediaUrl || classifyRecordLicense(r) !== 'eligible'))
          return json(res, 400, {
            error:
              'Every selected record must belong to this reviewed search and have eligible rights',
          });
        if (
          selected.some(
            (record) =>
              latestRightsByUrl.has(record.mediaUrl) &&
              latestRightsByUrl.get(record.mediaUrl) !== record.license,
          )
        )
          return json(res, 409, {
            error:
              'License changed since this search; run a new search and review the current license',
          });
        const totalSize = selected.reduce((total, record) => total + (record.size ?? 0), 0);
        if (['Hugging Face', 'Zenodo'].includes(search.source) && totalSize >= largeDownload && input.confirmedBytes !== totalSize)
          return json(res, 409, { error: 'Large download requires confirmation', totalSize });
        const folder = input.folder ?? '';
        const root = await datasetRoot(dataDir, folder);
        const id = randomUUID(),
          job = {
            id,
            folder,
            query: search.query,
            sample: search.sample,
            limit: search.limit,
            license: search.license,
            stopRequested: false,
            queued: true,
            source: search.source,
            type: search.type,
            filters: search.filters,
            started: new Date().toISOString(),
            status: 'running',
            total: selected.length,
            completed: 0,
            results: [],
            error: null,
          };
        jobs.set(id, job);
        json(res, 202, job);
        void (async () => {
          let release;
          const prior = jobQueue;
          jobQueue = new Promise((resolve) => {
            release = resolve;
          });
          await prior;
          try {
            job.queued = false;
            if (job.stopRequested) {
              job.status = 'stopped';
              return;
            }
            if (!(await catalog.enabled(search.source))) throw new InputError('Source disabled');
            const deduper = createSha256Deduper();
            const currentSelection = structuredClone(selected);
            for (const record of currentSelection) {
              const assessment = provider.getMediaLicenseAssessment?.(record.mediaUrl),
                latestLicense = latestRightsByUrl.get(record.mediaUrl);
              if (
                (latestLicense !== undefined && latestLicense !== record.license) ||
                (typeof provider.getMediaLicenseAssessment === 'function' &&
                  (assessment?.eligibility !== 'eligible' || assessment.license !== record.license))
              )
                throw new Error(
                  'license changed since this search; run a new search and review the current license',
                );
            }
            const selectedIds = new Set(ids),
              guardedConnector = {
                getMediaLicenseAssessment: (mediaUrl) => {
                  const record = currentSelection.find((item) => item.mediaUrl === mediaUrl),
                    assessment = provider.getMediaLicenseAssessment?.(mediaUrl);
                  if (
                    record &&
                    ((latestRightsByUrl.has(mediaUrl) &&
                      latestRightsByUrl.get(mediaUrl) !== record.license) ||
                      (assessment && assessment.license !== record.license))
                  )
                    return {
                      eligibility: 'pending',
                      license: 'PENDING: license changed since user review',
                    };
                  return assessment;
                },
                search: async () => currentSelection,
              };
            const manifestPath = join(root, 'manifest.json');
            let previousManifest = { records: [] };
            try {
              previousManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
            } catch (e) {
              if (e.code !== 'ENOENT') throw e;
            }
            const selectedPrevious = {
              records: previousManifest.records.filter((r) => selectedIds.has(r.photoId)),
            };
            const manifest = await pipeline(guardedConnector, {
              limit: ids.length,
              previousManifest: selectedPrevious,
              shouldStop: () => job.stopRequested,
              persistManifest: async (value) => {
                const merged = new Map(
                  previousManifest.records
                    .filter((r) => !selectedIds.has(r.photoId))
                    .map((r) => [r.photoId, r]),
                );
                for (const record of value.records) merged.set(record.photoId, record);
                await fs.mkdir(root, { recursive: true });
                const staged = manifestPath + '.' + randomUUID() + '.tmp';
                try {
                  await fs.writeFile(
                    staged,
                    JSON.stringify({ ...value, records: [...merged.values()] }, null, 2) + '\n',
                    { flag: 'wx' },
                  );
                  await fs.rename(staged, manifestPath);
                } finally {
                  await fs.unlink(staged).catch(() => {});
                }
              },
              recoverRecord: (record) =>
                recover(record, { destination: join(root, 'downloads', nameFor(record)) }),
              downloadRecord: async (record) => {
                if (
                  !selectedIds.has(record.photoId) ||
                  classifyRecordLicense(record) !== 'eligible'
                )
                  throw new Error('record license is not eligible for download');
                await fs.mkdir(join(root, 'downloads'), { recursive: true });
                const current = provider.getMediaLicenseAssessment?.(record.mediaUrl);
                if (
                  typeof provider.getMediaLicenseAssessment === 'function' &&
                  current?.eligibility !== 'eligible'
                )
                  throw new Error('record license is not eligible for download');
                const result = await download(record, {
                  destination: join(root, 'downloads', nameFor(record)),
                  fetchImpl: (url, options) =>
                    (provider.fetchFile ?? provider.rateLimitedFetch).call(provider, url, options, (currentUrl, request) => {
                      if (request.redirected)
                        throw new Error(
                          'download source redirected; refusing unverifiable attribution',
                        );
                      const assessment = provider.getMediaLicenseAssessment?.(currentUrl);
                      if (assessment?.eligibility !== 'eligible')
                        throw new Error(
                          'record license is unknown or pending and cannot be downloaded',
                        );
                    }),
                  ...(['Hugging Face', 'Zenodo'].includes(record.source) ? { maxBytes: record.size } :
                    record.type === 'code' ? { maxBytes: maxCodeBytes } : {}),
                  deduper,
                });
                return result;
              },
              onRecordComplete: (record) => {
                job.completed++;
                job.results.push({
                  photoId: record.photoId,
                  eligibility: classifyRecordLicense(record),
                  download: record.download ?? null,
                  error: record.downloadError ?? null,
                });
              },
            });
            if (job.stopRequested && job.completed < job.total) {
              job.status = 'stopped';
              return;
            }
            job.results = manifest.records
              .filter((r) => selectedIds.has(r.photoId))
              .map((r) => ({
                photoId: r.photoId,
                eligibility: classifyRecordLicense(r),
                download: r.download ?? null,
                error: r.downloadError ?? null,
              }));
            job.completed = job.results.length;
            job.status = 'complete';
          } catch (e) {
            job.status = 'error';
            job.error = e instanceof Error ? e.message : 'download failed';
          } finally {
            release();
          }
        })();
        return;
      }
      const match = req.method === 'GET' && url.pathname.match(/^\/api\/jobs\/([\w-]+)$/);
      if (match) {
        const job = jobs.get(match[1]);
        return job ? json(res, 200, job) : json(res, 404, { error: 'job not found' });
      }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      json(
        res,
        e instanceof SyntaxError || e instanceof InputError || ['PlannerError', 'ComparisonError', 'ExperimentError', 'OrchestratorError'].includes(e.name) || e.message === 'unknownTaxon'
          ? 400
          : 500,
        {
          error: e instanceof Error ? e.message : 'request failed',
        },
      );
    }
  });
  server.once('close', () => { benchmarks.shutdown(); evaluation.shutdown(); training.shutdown(); ai.shutdown(); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4173);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new RangeError('PORT must be between 1 and 65535');
  const server = createUfdServer();
  server.listen(port, '127.0.0.1', () =>
    console.log(`UFD ready at http://127.0.0.1:${port}/ · data folder: ${resolve('data')}`),
  );
}
