import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const call = promisify(execFile);
const file = fileURLToPath(new URL('./vision-worker.py', import.meta.url));
const pixelScript = fileURLToPath(new URL('./vision-pixels.py', import.meta.url));
const MiB = 1024 ** 2;
const executable = () => process.env.UFD_TRAINING_PYTHON || (process.platform === 'win32' ? 'python.exe' : 'python3');
const args = ['-I', '-B', file];

function subprocessOptions() {
  if (process.env.UFD_TRAINING_PYTHON && !isAbsolute(process.env.UFD_TRAINING_PYTHON))
    throw Error('UFD_TRAINING_PYTHON must point to an absolute path');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ['PATH', 'PATHEXT', 'WINDIR', 'SYSTEMROOT', 'LD_LIBRARY_PATH'].includes(key.toUpperCase())));
  env.CUBLAS_WORKSPACE_CONFIG = ':4096:8';
  env.OMP_NUM_THREADS = '1';
  env.MKL_NUM_THREADS = '1';
  env.HF_HUB_OFFLINE = '1';
  return { windowsHide: true, cwd: process.platform === 'win32' ? process.env.SystemRoot : '/', env };
}

async function verifiedBase64(file, limit) {
  if (file.bytes > limit) throw Error('Image exceeds the approved size for this engine');
  const bytes = Buffer.alloc(file.bytes);
  const handle = await open(file.path, 'r');
  try {
    const stat = await handle.stat();
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (!stat.isFile() || stat.size !== bytes.length || bytesRead !== bytes.length ||
        createHash('sha256').update(bytes).digest('hex') !== file.digest) throw Error('Acquired image has changed');
  } finally { await handle.close(); }
  return bytes.toString('base64');
}

export function visionPreprocessor(size = 160) {
  return spawn(executable(), ['-I', '-B', pixelScript, String(size)], {
    ...subprocessOptions(), stdio: ['pipe', 'pipe', 'ignore'],
  });
}

export async function visionPreprocessorStatus() {
  const { stdout } = await call(executable(), ['-I', '-B', pixelScript, 'probe'], {
    ...subprocessOptions(), timeout: 15000, maxBuffer: 2048,
  });
  const status = JSON.parse(stdout);
  return status.pillow && status.jpeg && status.webp ? status : null;
}

export const visionFeature = (size = 160) => size === 32
  ? 'resnet18-rgb32-imagenet' : 'resnet18-rgb160-imagenet';

const imageTypes = ['png', 'jpg', 'jpeg', 'webp'];

export const torchVisionAdapter = {
  id: 'pytorch-resnet18', version: '1', task: 'image-classification', architecture: 'resnet18',
  resume: true, formats: imageTypes, maxBytes: 20 * MiB, maxExamples: 12000, maxClasses: 32,
  features: 512, minFreeMemory: 1024 * MiB, needsWeights: true, maxBatch: 32,

  async probe() {
    try {
      const { stdout } = await call(executable(), [...args, 'probe'], {
        ...subprocessOptions(), timeout: 90000, maxBuffer: 8192,
      });
      const result = JSON.parse(stdout);
      return Array.isArray(result.devices) && result.devices.some((device) => device.id === 'cpu') ? result : null;
    } catch {
      return null;
    }
  },

  async run({ classes, config, checkpoint, weights, device, samples, counts, signal,
    onProgress, onCheckpoint, runDir, validationOnly = false }) {
    const options = subprocessOptions();
    const scratch = await mkdtemp(join(runDir, 'features-'));
    const child = spawn(executable(), args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
    const iterator = samples[Symbol.asyncIterator]();
    const stop = () => child.kill();
    let spawnError, stderr = '';
    child.stderr.on('data', (part) => { stderr = (stderr + part).slice(-750); });
    const exit = new Promise((done) => {
      child.on('error', (error) => { spawnError = error; });
      child.once('close', (code) => done(code));
    });
    child.stdin.on('error', () => {});
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    const timer = setTimeout(stop, 60 * 60 * 1000).unref();
    const send = (message) => new Promise((yes, no) =>
      child.stdin.write(JSON.stringify(message) + '\n', (error) => error ? no(error) : yes()));
    let result;
    try {
      await send({
        classes: classes.length, classNames: classes, counts, device, config, validationOnly, scratchPath: scratch,
        checkpoint, weightsPath: weights.path, weightsBytes: weights.item.bytes, weightsSha256: weights.item.sha256,
      });
      for await (const line of lines) {
        if (signal?.aborted) return { cancelled: true };
        if (line.length > MiB) throw Error('Oversized response from local PyTorch');
        const event = JSON.parse(line);
        if (event.type === 'sample') {
          const next = await iterator.next();
          if (next.done) throw Error('Authorized image stream ended early');
          const item = next.value;
          const bytes = await verifiedBase64(item.file, this.maxBytes);
          await send({ type: 'sample', partition: item.partition, category: classes.indexOf(item.category), bytes });
        } else if (event.type === 'progress') onProgress?.(event);
        else if (event.type === 'checkpoint') {
          if (event.weights?.length !== classes.length * (this.features + 1) ||
            !event.weights.every(Number.isFinite)) throw Error('Invalid PyTorch checkpoint tensor');
          await onCheckpoint(event);
          await send({ type: 'continue' });
        } else if (event.type === 'complete') {
          result = { cancelled: false, validation: event.validation };
          child.stdin.end();
        } else if (event.type === 'error') throw Error('PyTorch: ' + event.message);
        else throw Error('Unknown PyTorch worker event');
      }
      const code = await exit;
      if (signal?.aborted) return { cancelled: true };
      if (spawnError || code !== 0 || !result) throw Error('PyTorch worker did not complete' + (stderr ? ': ' + stderr.trim() : ''));
      return result;
    } catch (error) {
      if (signal?.aborted) return { cancelled: true };
      throw error;
    } finally {
      clearTimeout(timer);
      if (child.exitCode == null && child.signalCode == null) stop();
      lines.close();
      try {
        await iterator.return?.();
      } finally {
        await exit;
        signal?.removeEventListener('abort', stop);
        for (const name of ['train.f32', 'validation.f32']) {
          await unlink(join(scratch, name)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
        }
        await rmdir(scratch);
      }
    }
  },

  artifact(checkpoint) {
    const { classes, weights, ...metadata } = checkpoint;
    const vectors = classes.length;
    const length = vectors * 512 * 4;
    const headerObject = {
      __metadata__: { ufd: JSON.stringify({ ...metadata, classes, format: 'ufd-resnet18-head-v1' }) },
      'fc.weight': { dtype: 'F32', shape: [vectors, 512], data_offsets: [0, length] },
      'fc.bias': { dtype: 'F32', shape: [vectors], data_offsets: [length, length + vectors * 4] },
    };
    const header = Buffer.from(JSON.stringify(headerObject));
    const padded = Buffer.concat([header, Buffer.alloc((8 - header.length % 8) % 8, 32)]);
    const prefix = Buffer.alloc(8);
    prefix.writeBigUInt64LE(BigInt(padded.length));
    const tensors = Buffer.alloc(length + vectors * 4);
    for (let c = 0; c < vectors; c++) {
      for (let feature = 0; feature < 512; feature++)
        tensors.writeFloatLE(weights[c * 513 + feature], (c * 512 + feature) * 4);
      tensors.writeFloatLE(weights[c * 513 + 512], length + c * 4);
    }
    return { name: 'model.safetensors', data: Buffer.concat([prefix, padded, tensors]) };
  },
};
