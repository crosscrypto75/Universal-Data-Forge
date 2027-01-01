import { spawn, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { visionPreprocessor, visionPreprocessorStatus } from './torch-vision.mjs';

export const visionProtocol = Object.freeze({
  id: 'ufd-blind-resnet18-v1', engine: 'pytorch-resnet18', engineVersion: '1',
  feature: 'resnet18-rgb160-imagenet', decision: 'argmax-lowest-index', abstention: false,
});

export const visionAbstentionProtocol = Object.freeze({ ...visionProtocol,
  id: 'ufd-blind-resnet18-selective-v1', decision: 'validation-frozen-threshold', abstention: true,
});

const script = fileURLToPath(new URL('./vision-blind.py', import.meta.url));
const exec = promisify(execFile);

function linuxPath(path) {
  if (process.platform !== 'win32') return path;
  const drive = /^([A-Za-z]):\\(.*)$/.exec(path);
  if (!drive) throw Error('Blind sandbox requires a local drive path');
  return '/mnt/' + drive[1].toLowerCase() + '/' + drive[2].replaceAll('\\', '/');
}

function sandbox(basePath) {
  const runtime = process.env.UFD_VISION_BLIND_ENV;
  if (!runtime || !/^\/(?:[\w.-]+\/)+(?:venv|\.venv)$/.test(runtime) ||
      runtime.split('/').some((part) => part === '..') || /^\/(?:mnt|proc|sys|dev)\//.test(runtime))
    return null;
  const sandboxArgs = [
    '--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/tmp',
    '--setenv', 'HOME', '/tmp', '--setenv', 'OMP_NUM_THREADS', '1', '--setenv', 'MKL_NUM_THREADS', '1',
    '--ro-bind', runtime, '/runtime', '--ro-bind', linuxPath(script), '/runner.py',
    ...(basePath ? ['--ro-bind', linuxPath(basePath), '/base.safetensors'] : []),
    '--', '/runtime/bin/python', '-I', '-B', '/runner.py',
  ];
  if (process.platform !== 'win32') return { bin: '/usr/bin/bwrap', args: sandboxArgs };
  const distro = process.env.UFD_VISION_BLIND_DISTRO ?? 'Ubuntu';
  if (!/^[a-zA-Z0-9_.-]+$/.test(distro) || !process.env.SystemRoot) return null;
  return { bin: join(process.env.SystemRoot, 'System32', 'wsl.exe'),
    args: ['--distribution', distro, '--exec', '/usr/bin/bwrap', ...sandboxArgs] };
}

let evidence, observedAt = 0;
export async function visionBlindStatus() {
  if (!evidence || Date.now() - observedAt > 300_000) {
    observedAt = Date.now();
    evidence = (async () => {
      try {
        const spec = sandbox();
        if (!spec) return null;
        const runtime = process.env.UFD_VISION_BLIND_ENV;
        const canonical = process.platform !== 'win32' ? await realpath(runtime) :
          (await exec(spec.bin, [...spec.args.slice(0, 3), '/usr/bin/readlink', '-e', runtime], {
            timeout: 120000, maxBuffer: 2048, windowsHide: true,
          })).stdout.trim();
        if (runtime !== canonical) return null;
        const { stdout } = await exec(spec.bin, [...spec.args, 'probe'], {
          timeout: 150000, maxBuffer: 8192, windowsHide: true,
        });
        const info = JSON.parse(stdout);
        const preprocess = await visionPreprocessorStatus();
        return info.type === 'probe' && info.cpu && info.torch && info.torchvision && preprocess
          ? { ...info, preprocess } : null;
      } catch { return null; }
    })();
  }
  return evidence;
}

function channel(child, label) {
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
  const lines = reader[Symbol.asyncIterator]();
  child.stdin.on('error', () => {});
  const status = new Promise((done) => {
    child.once('error', () => {});
    child.once('close', done);
  });
  return {
    async exchange(packet) {
      await new Promise((done, fail) => child.stdin.write(JSON.stringify(packet) + '\n',
        (error) => error ? fail(error) : done()));
      const result = await lines.next();
      if (result.done || result.value.length > 128 * 1024) throw Error(label + ' stopped before producing a response');
      const response = JSON.parse(result.value);
      if (response.type === 'error') throw Error(label + ' rejected the input');
      return response;
    },
    async finish() {
      child.stdin.end();
      if (await status !== 0) throw Error(label + ' did not finish successfully');
    },
    stop() {
      if (child.exitCode == null && child.signalCode == null) child.kill();
      reader.close();
      child.stdin.end();
      return status;
    },
  };
}

export async function inferVisionBlind({ model, weights, artifact, inputs, signal, onProgress }) {
  const spec = sandbox(weights.path);
  if (!spec || !(await visionBlindStatus())) throw Error('Restricted PyTorch inference is unavailable');
  const inference = channel(spawn(spec.bin, spec.args, {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  }), 'Restricted PyTorch');
  const preparation = channel(visionPreprocessor(model.inputSize), 'Image preprocessing');
  const stop = () => { void inference.stop(); void preparation.stop(); };
  const timer = setTimeout(stop, 360_000).unref();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (signal?.aborted) throw Error('Blind evaluation interrupted');
    const ready = await inference.exchange({
      outputs: model.classes.length, baseBytes: weights.item.bytes, baseSha256: weights.item.sha256,
      head: artifact.toString('base64'), headBytes: artifact.length,
      headSha256: model.artifactSha256, inputSize: model.inputSize, threshold: model.blindThreshold ?? null,
    });
    if (ready.type !== 'ready') throw Error('Restricted PyTorch initialization failed');
    const predictions = new Map();
    let cpuNs = 0, sampledPeakRssBytes = 0;
    for await (const sample of inputs) {
      if (signal?.aborted) throw Error('Blind evaluation interrupted');
      const features = await preparation.exchange(sample);
      if (features.type !== 'pixels' || features.id !== sample.id ||
        typeof features.rgb !== 'string' || features.rgb.length !== model.inputSize ** 2 * 4) throw Error('Invalid sanitized RGB payload');
      const result = await inference.exchange({ id: features.id, rgb: features.rgb });
      if (result.type !== 'prediction' || result.id !== sample.id || predictions.has(result.id) ||
        !Number.isSafeInteger(result.cpuNs) || result.cpuNs < 0 ||
        !Number.isSafeInteger(result.rssBytes) || result.rssBytes <= 0) throw Error('Invalid isolated PyTorch response');
      predictions.set(result.id, { index: result.index, elapsedNs: result.elapsedNs });
      cpuNs += result.cpuNs;
      sampledPeakRssBytes = Math.max(sampledPeakRssBytes, result.rssBytes);
      onProgress?.(predictions.size);
    }
    await Promise.all([inference.finish(), preparation.finish()]);
    return { predictions, resources: { inferenceCpuMs: cpuNs ? cpuNs / 1e6 : null,
      cpuResolutionLimited: !cpuNs, sampledPeakRssBytes } };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    await Promise.all([inference.stop(), preparation.stop()]);
  }
}
