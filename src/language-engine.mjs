import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { check } from './dataset-library.mjs';

const runFile = promisify(execFile);
const script = fileURLToPath(new URL('./language-worker.py', import.meta.url));
const MiB = 1024 ** 2;
const targets = ['c_attn', 'c_proj', 'c_fc'];
const executable = () => {
  const python = process.env.UFD_LANGUAGE_PYTHON;
  check(typeof python === 'string' && isAbsolute(python), 'Configure an absolute UFD_LANGUAGE_PYTHON interpreter');
  return python;
};

function options() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    ['PATH', 'PATHEXT', 'WINDIR', 'SYSTEMROOT', 'LD_LIBRARY_PATH'].includes(name.toUpperCase())));
  Object.assign(env, { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1',
    OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1', TOKENIZERS_PARALLELISM: 'false', USE_TF: '0', USE_FLAX: '0' });
  return { env, windowsHide: true, cwd: process.platform === 'win32' ? process.env.SystemRoot : '/' };
}

async function checkedBytes(file, limit) {
  check(file.bytes > 0 && file.bytes <= limit, 'Text file is too large');
  const handle = await open(file.path, 'r');
  try {
    const info = await handle.stat();
    const buffer = Buffer.alloc(file.bytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    check(info.isFile() && info.size === buffer.length && bytesRead === buffer.length &&
      createHash('sha256').update(buffer).digest('hex') === file.digest, 'Text source changed');
    return buffer.toString('base64');
  } finally { await handle.close(); }
}

export const languageAdapter = {
  id: 'transformers-peft-lora', version: '1', task: 'causal-language-modeling', language: true, devices: ['cpu'],
  resume: true, inputTypes: ['text', 'code', 'structured'], maxBytes: 64 * 1024, maxExamples: 256,
  maxBatch: 4, minFreeMemory: 1280 * MiB, maxArtifactBytes: 4 * MiB,
  async probe() {
    if (!process.env.UFD_LANGUAGE_PYTHON) return null;
    try {
      const { stdout } = await runFile(executable(), ['-I', '-B', script, 'probe'],
        { ...options(), timeout: 180000, maxBuffer: 4096 });
      const runtime = JSON.parse(stdout);
      return runtime?.torch && runtime?.peft && runtime?.transformers ? runtime : null;
    } catch { return null; }
  },
  settings(input, base) {
    const { epochs = 3, batchSize = 2, learningRate = 0.03, seed = 31, accumulation = 1, context = 64,
      rank = 4, alpha = 8, dropout = 0, targetModules = ['c_attn'] } = input ?? {};
    const integer = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
    check(integer(epochs, 1, 12) && integer(batchSize, 1, this.maxBatch) && integer(seed, 0, 0xffffffff) &&
      integer(accumulation, 1, 8) && integer(context, 16, Math.min(128, base.maxContext)) &&
      integer(rank, 1, 16) && integer(alpha, 1, 64) && Number.isFinite(dropout) && dropout >= 0 && dropout <= 0.3 &&
      Number.isFinite(learningRate) && learningRate >= 0.0001 && learningRate <= 0.2 &&
      Array.isArray(targetModules) && targetModules.length && new Set(targetModules).size === targetModules.length &&
      targetModules.every((name) => targets.includes(name)), 'Invalid bounded LoRA settings');
    return { epochs, batchSize, learningRate, seed, accumulation, context, rank, alpha, dropout, targetModules };
  },
  async run({ config, checkpoint, base, counts, signal, samples, onProgress, onCheckpoint, prompt }) {
    const child = spawn(executable(), ['-I', '-B', script], { ...options(), stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
    const input = samples?.[Symbol.asyncIterator]();
    const stop = () => child.kill();
    const done = new Promise((ok) => {
      child.on('error', () => {});
      child.once('close', ok);
    });
    child.stdin.on('error', () => {});
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    const send = (value) => new Promise((ok, no) => child.stdin.write(JSON.stringify(value) + '\n', (e) => e ? no(e) : ok()));
    try {
      await send({ config, checkpoint, base, counts, prompt });
      let result;
      for await (const line of lines) {
        if (signal.aborted) return { cancelled: true };
        check(line.length <= 6 * MiB, 'Language worker message too large');
        const event = JSON.parse(line);
        if (event.type === 'sample') {
          const next = await input?.next();
          check(next && !next.done, 'Authorized text stream ended early');
          const { file, partition, format } = next.value;
          await send({ bytes: await checkedBytes(file, this.maxBytes), partition, format });
        } else if (event.type === 'progress') onProgress?.(event);
        else if (event.type === 'checkpoint') {
          const bytes = Buffer.from(event.weights, 'base64');
          check(bytes.length > 8 && bytes.length <= this.maxArtifactBytes, 'Invalid language checkpoint size');
          await onCheckpoint({ ...event, bytes });
          await send({ type: 'continue' });
        } else if (event.type === 'complete') {
          result = { cancelled: false, output: event.output };
          child.stdin.end();
        } else if (event.type === 'error') throw Error(event.message);
        else throw Error('Unknown language worker event');
      }
      const code = await done;
      if (signal.aborted) return { cancelled: true };
      check(code === 0 && result, 'Language worker did not complete');
      return result;
    } catch (error) {
      if (signal.aborted) return { cancelled: true };
      throw error;
    } finally {
      if (child.exitCode == null && child.signalCode == null) stop();
      signal.removeEventListener('abort', stop);
      try { await input?.return(); } finally { await done; }
    }
  },
};
