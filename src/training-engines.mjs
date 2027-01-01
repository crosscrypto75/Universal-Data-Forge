import { torchVisionAdapter } from './torch-vision.mjs';
import { languageAdapter } from './language-engine.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { availableParallelism, cpus, freemem, totalmem } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';

const exec = promisify(execFile);
const MiB = 1024 ** 2;
const pythonProbe = [
  'import importlib.metadata as m, json',
  'packages = {d.metadata["Name"].lower(): d.version for d in m.distributions() if d.metadata.get("Name")}',
  'print(json.dumps({p: packages.get(p) for p in ["torch", "torchvision", "safetensors", "transformers", "peft"]}))',
].join('\n');

async function observePython() {
  const configured = process.env.UFD_TRAINING_PYTHON;
  if (configured && !isAbsolute(configured)) return { status: 'unverified', packages: {} };
  const executable = configured || (process.platform === 'win32' ? 'python.exe' : 'python3');
  try {
    const { stdout } = await exec(executable, ['-I', '-c', pythonProbe], {
      windowsHide: true, timeout: 15000, maxBuffer: 16384,
      cwd: process.platform === 'win32' ? process.env.SystemRoot : '/',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    return { status: 'detected', packages: JSON.parse(stdout) };
  } catch {
    return { status: 'unverified', packages: {} };
  }
}

async function observeGpu() {
  if (process.platform !== 'win32' || !process.env.SystemRoot)
    return { status: 'unverified', devices: [] };
  try {
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await exec(shell, [
      '-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference="Stop"; @(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) | ConvertTo-Json -Compress',
    ], { windowsHide: true, timeout: 4500, maxBuffer: 16384 });
    const names = stdout.trim() ? [JSON.parse(stdout)].flat() : [];
    return { status: 'detected', devices: names.filter((name) => typeof name === 'string') };
  } catch {
    return { status: 'unverified', devices: [] };
  }
}

export const cpuPngAdapter = {
  id: 'ufd-cpu-png',
  version: '1',
  task: 'image-classification',
  devices: ['cpu'],
  resume: true,
  formats: ['png'],
  maxBytes: 2 * MiB,
  maxExamples: 5000,
  maxClasses: 32,
  features: 432,
  minFreeMemory: 128 * MiB,

  async run({ classes, config, checkpoint, samples, expectedFiles, signal, onProgress, onCheckpoint }) {
    const worker = new Worker(new URL('./train-worker.mjs', import.meta.url), {
      workerData: { classes, config, expectedFiles, checkpoint },
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      env: {}, execArgv: [],
    });
    const iterator = samples[Symbol.asyncIterator]();
    let timeout;
    const stop = () => {
      worker.postMessage({ type: 'stop' });
      timeout ??= setTimeout(() => { void worker.terminate(); }, 3000);
      timeout.unref();
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    try {
      return await new Promise((resolve, reject) => {
        let pending = Promise.resolve();
        let settled = false;
        const finish = (error, result) => {
          if (settled) return;
          settled = true;
          if (error) reject(error);
          else resolve(result);
        };
        worker.on('message', (event) => {
          if (event.type === 'progress') {
            if (!signal.aborted) onProgress(event);
            return;
          }
          pending = pending.then(async () => {
            if (settled) return;
            if (event.type === 'sample') {
              const next = signal.aborted ? { done: true } : await iterator.next();
              if (next.done || signal.aborted) {
                worker.postMessage({ type: 'reply', sample: null });
                return;
              }
              const { file, id, partition, category } = next.value;
              if (file.bytes > this.maxBytes) throw new Error('PNG exceeds the adapter size limit: ' + id);
              const bytes = new Uint8Array(file.bytes);
              const handle = await open(file.path, 'r');
              try {
                const stat = await handle.stat();
                if (!stat.isFile() || stat.size !== file.bytes) throw new Error('Dataset file changed');
                const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
                if (bytesRead !== bytes.length ||
                  createHash('sha256').update(bytes).digest('hex') !== file.digest)
                  throw new Error('Dataset file changed after verification');
              } finally {
                await handle.close();
              }
              worker.postMessage({ type: 'reply', sample: { id, bytes, partition, category } }, [bytes.buffer]);
            } else if (event.type === 'checkpoint') {
              await onCheckpoint(event);
              worker.postMessage({ type: 'reply', sample: true });
            } else if (event.type === 'failure') finish(new Error(event.message));
            else if (event.type === 'complete' || event.type === 'cancelled')
              finish(null, { cancelled: signal.aborted || event.type === 'cancelled' });
          }).catch((error) => finish(error));
        });
        worker.on('error', (error) => finish(error));
        worker.on('exit', (code) => {
          void pending.then(() => finish(signal.aborted ? null :
            new Error('Training worker exited before completion (' + code + ')'), { cancelled: true }));
        });
      });
    } finally {
      signal.removeEventListener('abort', stop);
      clearTimeout(timeout);
      await iterator.return?.();
      await worker.terminate();
    }
  },
};

export function engineRegistry() {
  const adapters = new Map([cpuPngAdapter, torchVisionAdapter, languageAdapter].map((adapter) => [adapter.id, adapter]));
  let detected;
  let checkedAt = 0;
  return {
    adapter: (id) => adapters.get(id),
    async status(refresh = false) {
      if (refresh || !detected || Date.now() - checkedAt > 30_000) {
        const observation = Promise.all([observePython(), observeGpu(), languageAdapter.probe()]).then(async ([python, gpu, language]) => {
          const vision = python.packages.torch && python.packages.torchvision && python.packages.safetensors
            ? await torchVisionAdapter.probe() : null;
          return [python, gpu, vision, language];
        });
        checkedAt = Infinity;
        const pending = observation.finally(() => { if (detected === pending) checkedAt = Date.now(); });
        detected = pending;
      }
      const [python, gpu, vision, language] = await detected;
      const memory = { totalBytes: totalmem(), freeBytes: freemem() };
      const catalog = [...adapters.values()].map((adapter) => {
        if (adapter.language) return {
          id: adapter.id, version: adapter.version, task: adapter.task, resume: adapter.resume, installed: !!language,
          runtime: language, devices: language ? adapter.devices : [],
          runnable: !!language && memory.freeBytes >= adapter.minFreeMemory, language: true,
        };
        const runtime = adapter.needsWeights ? vision : null;
        const installed = adapter.needsWeights ? (python.status === 'detected' ? Boolean(python.packages.torch) : null) : true;
        return {
          id: adapter.id, version: adapter.version, task: adapter.task, resume: adapter.resume, installed,
          devices: adapter.needsWeights ? (runtime?.devices.map((device) => device.id) ?? []) : adapter.devices,
          runtime, needsWeights: !!adapter.needsWeights, formats: adapter.formats,
          runnable: memory.freeBytes >= adapter.minFreeMemory && (!adapter.needsWeights || Boolean(runtime)),
        };
      });
      for (const [id, pkg] of [['pytorch', 'torch'], ['transformers', 'transformers'], ['peft', 'peft']]) {
        const version = python.packages[pkg] ?? null;
        catalog.push({ id, version, installed: python.status === 'detected' ? !!version : null,
          runnable: false, devices: [], resume: false, task: null });
      }
      for (const id of ['qlora', 'trl', 'unsloth'])
        catalog.push({ id, installed: null, runnable: false, devices: [], task: null });
      return {
        engines: catalog,
        hardware: { cpu: cpus()[0]?.model ?? null, availableThreads: availableParallelism(), memory, gpu },
      };
    },
  };
}
