import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const languageProtocol = Object.freeze({
  id: 'ufd-blind-text-exact-match-v1', engine: 'transformers-peft-lora', engineVersion: '1',
  scoring: 'nfc-trim-first-line-exact', generation: 'greedy-8-tokens', context: 'recorded',
});

const runner = fileURLToPath(new URL('./language-worker.py', import.meta.url));
const canonicalThenSandbox = 'root=$1; shift; [ "$(/usr/bin/readlink -e -- "$root")" = "$root" ] || exit 72; exec /usr/bin/bwrap "$@"';
let cached;
const linuxPath = (path) => {
  if (process.platform !== 'win32') return path;
  const drive = /^([A-Za-z]):\\(.*)$/.exec(path);
  if (!drive) throw Error('Restricted text inference needs a local drive path');
  return '/mnt/' + drive[1].toLowerCase() + '/' + drive[2].replaceAll('\\', '/');
};

function sandbox(mode, basePath) {
  const runtime = process.env.UFD_LANGUAGE_BLIND_ENV;
  if (!runtime || !/^\/(?:[\w.-]+\/)+(?:venv|\.venv)$/.test(runtime) ||
      runtime.split('/').includes('..') || /^\/(?:mnt|proc|sys|dev)\//.test(runtime)) return null;
  const distro = process.env.UFD_LANGUAGE_BLIND_DISTRO ?? 'Ubuntu';
  const windows = process.platform === 'win32';
  if ((!windows && process.platform !== 'linux') ||
      (windows && (!/^[\w.-]+$/.test(distro) || !process.env.SystemRoot))) return null;
  const prefix = windows ? ['--distribution', distro, '--exec'] : [];
  const args = [
    '--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
    '--die-with-parent', '--new-session', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/tmp',
    '--setenv', 'HOME', '/tmp', '--setenv', 'OMP_NUM_THREADS', '1', '--setenv', 'MKL_NUM_THREADS', '1',
    '--setenv', 'HF_HUB_OFFLINE', '1', '--setenv', 'TRANSFORMERS_OFFLINE', '1',
    '--setenv', 'HF_HUB_DISABLE_TELEMETRY', '1', '--setenv', 'TOKENIZERS_PARALLELISM', 'false',
    '--ro-bind', runtime, '/runtime', '--ro-bind', linuxPath(runner), '/runner.py',
  ];
  if (basePath) {
    args.push('--dir', '/base');
    for (const name of ['config.json', 'tokenizer.json', 'model.safetensors'])
      args.push('--ro-bind', linuxPath(join(basePath, name)), '/base/' + name);
  }
  return { bin: windows ? join(process.env.SystemRoot, 'System32', 'wsl.exe') : '/usr/bin/bwrap',
    prefix, args: [...prefix, ...(windows ? ['/bin/sh', '-c', canonicalThenSandbox, 'ufd-text', runtime] : []), ...args,
      '--', '/runtime/bin/python', '-I', '-B', '/runner.py', mode], runtime };
}

async function restricted(mode, base, signal, operation) {
  const spec = sandbox(mode, base);
  if (!spec) throw Error('Restricted text inference is unavailable');
  if (process.platform !== 'win32' && await realpath(spec.runtime) !== spec.runtime)
    throw Error('Restricted text runtime path is not canonical');
  const child = spawn(spec.bin, spec.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
  const lines = reader[Symbol.asyncIterator]();
  child.stdin.on('error', () => {});
  const exited = new Promise((ok) => { child.on('error', () => {}); child.once('close', ok); });
  const stop = () => {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    reader.close();
  };
  const timer = setTimeout(stop, 180_000).unref();
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    const result = await operation(async (packet) => {
      await new Promise((ok, no) => child.stdin.write(JSON.stringify(packet) + '\n', (error) => error ? no(error) : ok()));
      const line = await lines.next();
      if (line.done || line.value.length > 16 * 1024) throw Error('Restricted text worker did not reply');
      const answer = JSON.parse(line.value);
      if (answer.type === 'error') throw Error('Restricted text worker rejected its input');
      return answer;
    });
    child.stdin.end();
    if (await exited !== 0) throw Error('Restricted text worker did not finish');
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    stop();
    await exited;
  }
}

export async function languageBlindStatus() {
  const spec = sandbox('blind-probe');
  if (!spec) return null;
  const key = JSON.stringify([spec.bin, spec.prefix, spec.runtime]);
  if (cached?.key !== key || Date.now() >= cached.until) {
    const observation = { key, until: Infinity };
    observation.result = (async () => {
      try {
        const result = await restricted('blind-probe', undefined, null, (exchange) => exchange({ canary: linuxPath(runner) }));
        return result.type === 'probe' && result.isolated && result.runtime?.torch && result.runtime?.peft &&
          result.runtime?.transformers && result.runtime?.tokenizers && result.runtime?.safetensors ? result.runtime : null;
      } catch { return null; }
      finally { observation.until = Date.now() + 60_000; }
    })();
    cached = observation;
  }
  return cached.result;
}

export async function inferLanguageBlind({ base, artifact, config, artifactSha256, inputs, signal, onProgress }) {
  return restricted('blind', base.path, signal, async (exchange) => {
    const ready = await exchange({ base: { fingerprints: base.item.fingerprints }, config,
      adapterSha256: artifactSha256, adapter: artifact.toString('base64') });
    if (ready.type !== 'ready') throw Error('Restricted text worker initialization failed');
    const predictions = new Map();
    let peakRssBytes = 0;
    for await (const { id, prompt } of inputs) {
      const result = await exchange({ id, prompt });
      if (result.type !== 'prediction' || result.id !== id || predictions.has(id) || typeof result.output !== 'string' ||
          Buffer.byteLength(result.output) > 4096 || !Number.isSafeInteger(result.elapsedNs) || result.elapsedNs < 0 ||
          !Number.isSafeInteger(result.peakRssBytes) || result.peakRssBytes <= 0) throw Error('Invalid restricted text response');
      predictions.set(id, { output: result.output, elapsedNs: result.elapsedNs });
      peakRssBytes = Math.max(peakRssBytes, result.peakRssBytes);
      onProgress?.(predictions.size);
    }
    return { predictions, resources: { peakRssBytes } };
  });
}
