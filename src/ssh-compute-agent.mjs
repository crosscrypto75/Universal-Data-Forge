import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { open, mkdir, lstat, readFile, readdir, realpath, rename, rm, statfs, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, cpus, freemem, totalmem } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cpuPngAdapter } from './training-engines.mjs';

export const sshLimits = Object.freeze({ maxFiles: 256, maxBytes: 64 * 1024 ** 2, maxWallSeconds: 3600 });
export const sshProtocol = 'ufd-ssh-cpu-png/v1';
const exec = promisify(execFile);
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

async function discover(root) {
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
    engines: Number(process.versions.node.split('.')[0]) >= 24 && memory.freeBytes >= cpuPngAdapter.minFreeMemory
      ? [cpuPngAdapter.id] : [], limits, topology: 'single-host', quotes: null };
}

function validatedSpec(spec) {
  requireValue(spec && Array.isArray(spec.classes) && integer(spec.classes.length, 2, cpuPngAdapter.maxClasses) &&
    spec.classes.every((name) => typeof name === 'string' && name.length > 0 && name.length <= 160) &&
    new Set(spec.classes).size === spec.classes.length && integer(spec.counts?.train, 1, limits.maxFiles) &&
    integer(spec.counts?.validation, 1, limits.maxFiles) &&
    spec.counts.train + spec.counts.validation <= limits.maxFiles && integer(spec.maxWallSeconds, 1, limits.maxWallSeconds) &&
    integer(spec.maxBytes, 1, limits.maxBytes), 'Invalid remote training limits');
  const { epochs, batchSize, learningRate, seed } = spec.config ?? {};
  requireValue(integer(epochs, 1, 30) && integer(batchSize, 1, 64) && integer(seed, 0, 0xffffffff) &&
    Number.isFinite(learningRate) && learningRate >= 0.0001 && learningRate <= 0.2 &&
    (spec.counts.train + spec.counts.validation) * spec.classes.length * cpuPngAdapter.features * epochs <= 300_000_000,
  'Invalid remote training settings');
  const checkpoint = spec.checkpoint ?? null;
  if (checkpoint) requireValue(integer(checkpoint.epoch, 1, epochs) && Array.isArray(checkpoint.weights) &&
    checkpoint.weights.length === spec.classes.length * (cpuPngAdapter.features + 1) &&
    checkpoint.weights.every((value) => Number.isFinite(value) && Math.abs(value) <= 1e6), 'Invalid warm start');
  return { classes: spec.classes, counts: { train: spec.counts.train, validation: spec.counts.validation },
    config: { epochs, batchSize, learningRate, seed }, checkpoint, maxWallSeconds: spec.maxWallSeconds, maxBytes: spec.maxBytes };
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
  let current = await state(dir);
  const controller = new AbortController();
  let expired = false;
  let writes = Promise.resolve();
  let updated = false;
  const save = () => {
    const snapshot = structuredClone(current);
    writes = writes.catch(() => {}).then(() => publish(join(dir, 'state.json'), snapshot));
    return writes;
  };
  const timer = setTimeout(() => { expired = true; controller.abort(); }, spec.maxWallSeconds * 1000);
  const cancel = setInterval(() => {
    void isCancelled(dir).then((flag) => { if (flag) controller.abort(); }).catch(() => controller.abort());
    if (updated) {
      updated = false;
      void save().catch(() => controller.abort());
    }
  }, 350);
  try {
    if (await isCancelled(dir)) {
      current.status = 'cancelled';
      return;
    }
    current.status = 'running';
    await save();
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
    if (expired) current.stopReason = 'compute-budget';
  } catch {
    current.status = 'failed';
    current.error = 'Remote CPU worker rejected the input or could not save its state';
  } finally {
    clearTimeout(timer);
    clearInterval(cancel);
    current.progress = null;
    await unlink(join(root, 'active')).catch(() => {});
    await save();
  }
}

async function rpc(root, input) {
  if (input.op === 'probe') return discover(root);
  if (input.op === 'create') {
    const spec = validatedSpec(input.spec);
    const dir = await jobDir(root, input.id, true);
    const stored = await optional(() => meta(dir));
    if (stored) requireValue(JSON.stringify(stored) === JSON.stringify(spec), 'Remote idempotency mismatch');
    else {
      await publish(join(dir, 'spec.json'), spec);
      await publish(join(dir, 'state.json'), { status: 'staging', progress: null, checkpoints: [] });
    }
    return state(dir);
  }
  const dir = await optional(() => jobDir(root, input.id));
  if (!dir) return { status: 'missing' };
  const current = await state(dir);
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
    await rm(dir, { recursive: true });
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
  const observed = await discover(root);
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
  const lease = join(root, 'active');
  const locked = await open(lease, 'wx').catch((error) => {
    if (error.code !== 'EEXIST') throw error;
    return null;
  });
  if (!locked) {
    const latest = await state(dir);
    if (latest.status !== 'staging' || await optional(() => readFile(lease, 'utf8')) === input.id) return latest;
    throw Error('Remote CPU slot is busy');
  }
  try { await locked.writeFile(input.id); } finally { await locked.close(); }
  try {
    // A delayed repeat may have read staging before the first launch finished.
    // The durable state must be checked again under the host's execution lease.
    const latest = await state(dir);
    if (latest.status !== 'staging') {
      await unlink(lease);
      return latest;
    }
    current.status = 'queued';
    await publish(join(dir, 'state.json'), current);
    const child = spawn(process.execPath, [self, 'worker', root, input.id], { detached: true, stdio: 'ignore' });
    await new Promise((ok, no) => { child.once('spawn', ok); child.once('error', no); });
    child.unref();
    return current;
  } catch {
    await unlink(lease).catch(() => {});
    current.status = 'failed';
    await publish(join(dir, 'state.json'), current);
    return current;
  }
}

async function main() {
  const [, , mode, supplied, id] = process.argv;
  requireValue(isAbsolute(supplied ?? '') && resolve(supplied) === supplied, 'Configure an absolute remote job root');
  await mkdir(supplied, { recursive: true, mode: 0o700 });
  const root = await realpath(supplied);
  requireValue(root === supplied, 'Configure a canonical remote job root');
  if (mode === 'worker') return worker(root, id);
  requireValue(mode === 'rpc', 'Unknown agent mode');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    requireValue(size <= 3 * 1024 ** 2, 'Oversized remote packet');
    chunks.push(chunk);
  }
  console.log(JSON.stringify({ value: await rpc(root, JSON.parse(Buffer.concat(chunks))) }));
}
if (process.argv[1] && resolve(process.argv[1]) === self) {
  try { await main(); }
  catch (error) {
    const message = error.code ? 'Remote storage or process error' : error.message;
    console.log(JSON.stringify({ error: message }));
  }
}
