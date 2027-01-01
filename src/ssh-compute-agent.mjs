import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, readFile, readdir, realpath, rename, rm, statfs, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, cpus, freemem, totalmem } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { codeState } from './provenance/code-state.mjs';
import { cpuPngAdapter } from './training-engines.mjs';

export const sshLimits = Object.freeze({ maxFiles: 256, maxBytes: 64 * 1024 ** 2, maxWallSeconds: 3600 });
export const sshProtocol = 'ufd-ssh-cpu-png/v2';
const exec = promisify(execFile);
const flock = '/usr/bin/flock';
const executionPath = (root, id) => join(root, id + '.execution.lock');
const tombstone = (root, id) => join(root, id + '.removed');
const runnable = new Set(['queued', 'running']);
const self = fileURLToPath(import.meta.url);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const terminal = new Set(['complete', 'cancelled', 'failed']);
const limits = sshLimits;
function requireValue(condition, message) { if (!condition) throw Error(message); }
const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
async function optional(call) {
  try { return await call(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
async function json(path) {
  const info = await lstat(path);
  requireValue(info.isFile() && !info.isSymbolicLink() && info.size <= 3 * 1024 ** 2, 'Invalid remote record');
  return JSON.parse(await readFile(path, 'utf8'));
}
async function publish(path, value) {
  const staged = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(staged, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(staged, path);
  } finally { await unlink(staged).catch(() => {}); }
}

async function discover(root, includeCode = true) {
  const stat = await statfs(root);
  let gpu = null;
  try {
    const { stdout } = await exec('nvidia-smi', [
      '--query-gpu=index,name,memory.total,memory.free', '--format=csv,noheader,nounits',
    ], { timeout: 2000, maxBuffer: 64 * 1024 });
    gpu = stdout.trim().split('\n').flatMap((line) => {
      const [id, name, total, free] = line.split(',').map((part) => part.trim());
      return /^\d+$/.test(id) && name && /^\d+$/.test(total) && /^\d+$/.test(free)
        ? [{ id, name, vramBytes: Number(total) * 1024 ** 2, freeVramBytes: Number(free) * 1024 ** 2 }] : [];
    });
  } catch {}
  const memory = { totalBytes: totalmem(), freeBytes: freemem() };
  return { protocol: sshProtocol, node: process.versions.node, cpu: cpus()[0]?.model ?? null,
    threads: availableParallelism(), memory, storage: { freeBytes: stat.bavail * stat.bsize }, gpu,
    ...(includeCode ? { code: await codeState() } : {}),
    engines: Number(process.versions.node.split('.')[0]) >= 24 && memory.freeBytes >= cpuPngAdapter.minFreeMemory
      ? [cpuPngAdapter.id] : [], limits, topology: 'single-host', quotes: null };
}

function validatedSpec(spec) {
  requireValue(spec && Array.isArray(spec.classes) && integer(spec.classes.length, 2, cpuPngAdapter.maxClasses) &&
    spec.classes.every((name) => typeof name === 'string' && name.length > 0 && name.length <= 160) &&
    new Set(spec.classes).size === spec.classes.length && integer(spec.counts?.train, 1, limits.maxFiles) &&
    integer(spec.counts?.validation, 1, limits.maxFiles) &&
    spec.counts.train + spec.counts.validation <= limits.maxFiles && integer(spec.maxWallSeconds, 1, limits.maxWallSeconds) &&
    integer(spec.maxBytes, 1, limits.maxBytes) && Number.isSafeInteger(spec.authorizedUntil) &&
    spec.authorizedUntil <= Date.now() + 25 * 60 * 60 * 1000, 'Invalid remote training limits');
  const { epochs, batchSize, learningRate, seed } = spec.config ?? {};
  requireValue(integer(epochs, 1, 30) && integer(batchSize, 1, 64) && integer(seed, 0, 0xffffffff) &&
    Number.isFinite(learningRate) && learningRate >= 0.0001 && learningRate <= 0.2 &&
    (spec.counts.train + spec.counts.validation) * spec.classes.length * cpuPngAdapter.features * epochs <= 300_000_000,
  'Invalid remote training settings');
  requireValue(!spec.codeSha256 || /^[a-f0-9]{64}$/.test(spec.codeSha256), 'Invalid SSH worker code fingerprint');
  const checkpoint = spec.checkpoint ?? null;
  if (checkpoint) requireValue(integer(checkpoint.epoch, 1, epochs) && Array.isArray(checkpoint.weights) &&
    checkpoint.weights.length === spec.classes.length * (cpuPngAdapter.features + 1) &&
    checkpoint.weights.every((value) => Number.isFinite(value) && Math.abs(value) <= 1e6), 'Invalid warm start');
  return { classes: spec.classes, counts: { train: spec.counts.train, validation: spec.counts.validation },
    config: { epochs, batchSize, learningRate, seed }, checkpoint, maxWallSeconds: spec.maxWallSeconds, maxBytes: spec.maxBytes, authorizedUntil: spec.authorizedUntil,
    ...(spec.codeSha256 ? { codeSha256: spec.codeSha256 } : {}) };
}

async function jobDir(root, id, create = false) {
  requireValue(typeof id === 'string' && uuid.test(id), 'Invalid remote job identifier');
  const dir = join(root, id);
  if (create) await mkdir(dir, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
  const info = await lstat(dir);
  requireValue(info.isDirectory() && !info.isSymbolicLink() && await realpath(dir) === dir, 'Invalid remote job directory');
  return dir;
}

const meta = (dir) => json(join(dir, 'spec.json'));
const state = (dir) => json(join(dir, 'state.json'));
const isCancelled = (dir) => optional(() => lstat(join(dir, 'cancel')));
const sampleName = (index) => 'sample-' + index + '.json';
const fileNames = (names) => names.filter((name) => /^sample-\d+\.json$/.test(name));
function verifiedSample(row, spec) {
  requireValue(row && typeof row.bytes === 'string' && ['train', 'validation'].includes(row.partition) &&
    integer(row.category, 0, spec.classes.length - 1) && /^[a-f0-9]{64}$/.test(row.sha256 ?? ''), 'Invalid remote sample scope');
  const raw = Buffer.from(row.bytes, 'base64');
  requireValue(raw.length > 0 && raw.length <= cpuPngAdapter.maxBytes &&
    hash(raw) === row.sha256 &&
    raw.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')), 'Remote sample failed integrity or PNG verification');
  return raw;
}

async function worker(root, id) {
  const dir = await jobDir(root, id);
  const spec = await meta(dir);
  const { stdout } = await exec(flock, ['-w', '15', '-o', join(root, 'control.lock'),
    process.execPath, self, 'claim-worker', root, id]);
  if (stdout.trim() !== 'claimed') return;
  const current = await state(dir);
  const controller = new AbortController();
  let expired = false;
  let writes = Promise.resolve();
  let updated = false;
  const save = () => {
    const snapshot = structuredClone(current);
    writes = writes.catch(() => {}).then(() => publish(join(dir, 'state.json'), snapshot));
    return writes;
  };
  const budgetMs = spec.maxWallSeconds * 1000;
  const authorizationMs = Math.max(0, (spec.authorizedUntil ?? 0) - Date.now());
  const timer = setTimeout(() => { expired = true; controller.abort(); }, Math.min(budgetMs, authorizationMs));
  const cancel = setInterval(() => {
    void isCancelled(dir).then((flag) => { if (flag) controller.abort(); }).catch(() => controller.abort());
    if (updated) {
      updated = false;
      void save().catch(() => controller.abort());
    }
  }, 350);
  try {
    if (await isCancelled(dir) || !authorizationMs) {
      current.status = 'cancelled';
      return;
    }
    async function* samples() {
      for (let i = 0; i < spec.counts.train + spec.counts.validation; i++) {
        const row = await json(join(dir, sampleName(i)));
        const bytes = verifiedSample(row, spec);
        // The established CPU adapter also validates the exact bytes immediately before worker decoding.
        const path = join(dir, 'input-' + i + '.png');
        await writeFile(path, bytes, { mode: 0o600 });
        yield { id: String(i), file: { path, digest: row.sha256, bytes: bytes.length },
          category: spec.classes[row.category], partition: row.partition };
      }
    }
    const result = await cpuPngAdapter.run({
      classes: spec.classes, config: spec.config, checkpoint: spec.checkpoint,
      expectedFiles: spec.counts.train + spec.counts.validation, signal: controller.signal, samples: samples(),
      onProgress: (progress) => { current.progress = progress; updated = true; },
      onCheckpoint: async (entry) => {
        const bytes = JSON.stringify({ epoch: entry.epoch, weights: entry.weights, metrics: entry.metrics });
        await writeFile(join(dir, 'checkpoint-' + entry.epoch + '.json'), bytes, { mode: 0o600, flag: 'wx' });
        current.checkpoints.push({ epoch: entry.epoch, sha256: hash(bytes) });
        await save();
      },
    });
    current.status = result.cancelled || controller.signal.aborted ? 'cancelled' : 'complete';
    if (expired) current.stopReason = authorizationMs <= budgetMs ? 'remote-authorization-ended' : 'compute-budget';
  } catch {
    current.status = 'failed';
    current.error = 'Remote CPU worker rejected the input or could not save its state';
  } finally {
    clearTimeout(timer);
    clearInterval(cancel);
    current.progress = null;
    await save();
  }
}

async function reconcile(root, id, dir, current) {
  if (!runnable.has(current.status)) return current;
  const legacy = await optional(() => readFile(join(root, 'active'), 'utf8'));
  if (legacy === id) return current;
  // A launch record may precede the detached worker acquiring its kernel lock.
  if (current.status === 'queued' && Date.now() - (current.queuedAt ?? 0) < 5000) return current;
  try { await exec(flock, ['-n', '-E', '75', executionPath(root, id), '/usr/bin/true']); }
  catch (error) { if (error.code === 75) return current; throw error; }
  const latest = await state(dir);
  if (!runnable.has(latest.status)) return latest;
  latest.status = await isCancelled(dir) ? 'cancelled' : 'failed';
  latest.error = 'Remote worker stopped before publishing a terminal state';
  latest.progress = null;
  await publish(join(dir, 'state.json'), latest);
  return latest;
}

async function rpc(root, input) {
  if (input.op === 'probe') return discover(root);
  requireValue(typeof input.id === 'string' && uuid.test(input.id), 'Invalid remote job identifier');
  if (await optional(() => lstat(tombstone(root, input.id)))) {
    requireValue(['cleanup', 'status', 'cancel'].includes(input.op), 'Remote job was already removed');
    if (input.op === 'cleanup') await rm(join(root, input.id), { recursive: true, force: true });
    return { status: input.op === 'cleanup' ? 'removed' : 'missing' };
  }
  if (input.op === 'create') {
    const spec = validatedSpec(input.spec);
    const dir = await jobDir(root, input.id, true);
    const stored = await optional(() => meta(dir));
    if (stored) requireValue(JSON.stringify(stored) === JSON.stringify(spec), 'Remote idempotency mismatch');
    else await publish(join(dir, 'spec.json'), spec);
    if (!(await optional(() => state(dir))))
      await publish(join(dir, 'state.json'), { status: 'staging', progress: null, checkpoints: [] });
    return state(dir);
  }
  const dir = await optional(() => jobDir(root, input.id));
  if (!dir) return { status: 'missing' };
  const initial = await optional(() => state(dir));
  if (!initial) {
    if (input.op === 'cleanup') {
      await publish(tombstone(root, input.id), { removedAt: new Date().toISOString() });
      await rm(dir, { recursive: true });
      return { status: 'removed' };
    }
    requireValue(input.op === 'status' || input.op === 'cancel', 'Remote creation has not been confirmed');
    return { status: 'missing' };
  }
  const current = await reconcile(root, input.id, dir, initial);
  if (input.op === 'status') return current;
  if (input.op === 'cancel') {
    if (terminal.has(current.status)) return current;
    await writeFile(join(dir, 'cancel'), '', { mode: 0o600 });
    if (current.status === 'staging') {
      current.status = 'cancelled';
      await publish(join(dir, 'state.json'), current);
    }
    return current;
  }
  if (input.op === 'cleanup') {
    requireValue(terminal.has(current.status), 'Remote job is not terminal');
    await publish(tombstone(root, input.id), { removedAt: new Date().toISOString() });
    await rm(dir, { recursive: true });
    await unlink(executionPath(root, input.id)).catch(() => {});
    return { status: 'removed' };
  }
  if (input.op === 'checkpoint') {
    const entry = current.checkpoints.find((item) => item.epoch === input.epoch);
    requireValue(entry, 'Unknown remote checkpoint');
    const path = join(dir, 'checkpoint-' + entry.epoch + '.json');
    await json(path);
    const bytes = await readFile(path);
    requireValue(hash(bytes) === entry.sha256, 'Remote checkpoint checksum changed');
    return { bytes: bytes.toString('base64'), sha256: entry.sha256 };
  }
  const spec = await meta(dir);
  const total = spec.counts.train + spec.counts.validation;
  if (current.status === 'staging')
    requireValue(spec.authorizedUntil > Date.now(), 'Remote transfer authorization expired');
  if (input.op === 'put') {
    requireValue(current.status === 'staging' && integer(input.index, 0, total - 1), 'Remote job is not accepting samples');
    const raw = verifiedSample(input.sample, spec);
    const { bytes, sha256, category, partition } = input.sample;
    const row = { bytes, sha256, category, partition };
    const path = join(dir, sampleName(input.index));
    const prior = await optional(() => json(path));
    if (prior) requireValue(JSON.stringify(row) === JSON.stringify(prior), 'Remote sample idempotency mismatch');
    else {
      let stagedBytes = raw.length;
      for (const name of fileNames(await readdir(dir))) {
        const sample = await json(join(dir, name));
        stagedBytes += Buffer.from(sample.bytes, 'base64').length;
        requireValue(stagedBytes <= spec.maxBytes, 'Remote transfer exceeds the approved byte budget');
      }
      requireValue(stagedBytes <= spec.maxBytes, 'Remote transfer exceeds the approved byte budget');
      await publish(path, row);
    }
    return { sha256 };
  }
  requireValue(input.op === 'start', 'Unknown remote operation');
  if (current.status !== 'staging') return current;
  const observed = await discover(root, Boolean(spec.codeSha256));
  requireValue(!spec.codeSha256 || observed.code?.sourceSha256 === spec.codeSha256, 'SSH worker source code changed');
  requireValue(observed.engines.includes(cpuPngAdapter.id), 'Remote CPU engine unavailable');
  const counts = { train: 0, validation: 0 };
  let bytes = 0;
  for (let i = 0; i < total; i++) {
    const row = await json(join(dir, sampleName(i)));
    bytes += verifiedSample(row, spec).length;
    counts[row.partition]++;
  }
  requireValue(bytes <= spec.maxBytes && counts.train === spec.counts.train && counts.validation === spec.counts.validation &&
    observed.storage.freeBytes >= bytes, 'Remote staged data does not match its authorized scope');
  const legacyLease = join(root, 'active');
  if (await optional(() => lstat(legacyLease))) {
    const owner = await readFile(legacyLease, 'utf8');
    requireValue(uuid.test(owner), 'Legacy SSH worker lease requires operator verification');
    const previous = await optional(async () => state(await jobDir(root, owner)));
    requireValue(terminal.has(previous?.status), 'Legacy SSH worker lease requires operator verification');
    await unlink(legacyLease);
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !uuid.test(entry.name) || entry.name === input.id) continue;
    const other = await jobDir(root, entry.name);
    const previous = await optional(() => state(other));
    if (previous) requireValue(!runnable.has((await reconcile(root, entry.name, other, previous)).status),
      'Remote CPU slot is busy');
  }
  current.status = 'queued';
  current.queuedAt = Date.now();
  await publish(join(dir, 'state.json'), current);
  try {
    const child = spawn(flock, ['-n', '-F', executionPath(root, input.id), process.execPath, self, 'worker', root, input.id],
      { detached: true, stdio: 'ignore' });
    await new Promise((ok, no) => { child.once('spawn', ok); child.once('error', no); });
    child.unref();
  } catch {
    current.status = 'failed';
    await publish(join(dir, 'state.json'), current);
  }
  return current;
}

async function main() {
  const [, , mode, supplied, id] = process.argv;
  requireValue(isAbsolute(supplied ?? '') && resolve(supplied) === supplied, 'Configure an absolute remote job root');
  await mkdir(supplied, { recursive: true, mode: 0o700 });
  const root = await realpath(supplied);
  requireValue(root === supplied, 'Configure a canonical remote job root');
  if (mode === 'worker') return worker(root, id);
  if (mode === 'claim-worker') {
    const dir = await jobDir(root, id);
    const snapshot = await state(dir);
    if (snapshot.status !== 'queued') return;
    snapshot.status = await isCancelled(dir) ? 'cancelled' : 'running';
    await publish(join(dir, 'state.json'), snapshot);
    if (snapshot.status === 'running') console.log('claimed');
    return;
  }
  requireValue(mode === 'rpc' || mode === 'locked-rpc', 'Unknown agent mode');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    requireValue(size <= 3 * 1024 ** 2, 'Oversized remote packet');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (mode === 'locked-rpc') {
    console.log(JSON.stringify({ value: await rpc(root, JSON.parse(bytes)) }));
    return;
  }
  const child = spawn(flock, ['-w', '15', '-o', join(root, 'control.lock'), process.execPath, self, 'locked-rpc', root],
    { stdio: ['pipe', 'inherit', 'ignore'] });
  const exit = new Promise((ok, no) => { child.once('close', ok); child.once('error', no); });
  child.stdin.on('error', () => {});
  child.stdin.end(bytes);
  requireValue(await exit === 0, 'Remote control lock unavailable');
}
if (process.argv[1] && resolve(process.argv[1]) === self) {
  try { await main(); }
  catch (error) {
    const message = error.code ? 'Remote storage or process error' : error.message;
    console.log(JSON.stringify({ error: message }));
  }
}
