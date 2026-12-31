import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export const protocol = Object.freeze({
  id: 'ufd-blind-cpu-v1', engine: 'ufd-cpu-png', engineVersion: '1',
  feature: 'rgb-12x12-nearest', decision: 'argmax-lowest-index', abstention: false,
});

// Only this trusted numeric kernel is evaluated. It can receive strings and return strings.
function kernel() {
  let weights, outputs;
  globalThis.handle = (serialized) => {
    const body = JSON.parse(serialized);
    if (body.type === 'model') {
      if (!Number.isInteger(body.outputs) || body.outputs < 2 || body.outputs > 32 ||
          !Array.isArray(body.weights) || body.weights.length !== body.outputs * 433 ||
          !body.weights.every(Number.isFinite)) throw Error('Invalid numeric model');
      weights = body.weights;
      outputs = body.outputs;
      return JSON.stringify({ type: 'ready' });
    }
    if (!weights || body.type !== 'sample' || typeof body.id !== 'string' ||
        !Array.isArray(body.pixels) || body.pixels.length !== 432 ||
        !body.pixels.every((p) => Number.isInteger(p) && p >= 0 && p <= 255))
      throw Error('Invalid feature packet');
    const sample = Float32Array.from(body.pixels, (p) => (p - 127.5) / 127.5);
    let best = -Infinity;
    let index = 0;
    for (let c = 0; c < outputs; c++) {
      const cursor = c * 433;
      let score = weights[cursor + 432];
      for (let k = 0; k < 432; k++) score += weights[cursor + k] * sample[k];
      if (!Number.isFinite(score)) throw Error('Invalid inference result');
      if (score > best) {
        best = score;
        index = c;
      }
    }
    return JSON.stringify({ type: 'prediction', id: body.id, index });
  };
}

async function childMain(kernelCode) {
  // The wrapper is fixed and run with process permissions denied. The separate numeric context
  // has no ambient I/O globals, host callables, module loader or ability to generate code.
  const { createContext, Script } = await import('node:vm');
  const { createInterface } = await import('node:readline');
  if (!process.permission || ['fs.read', 'fs.write', 'child', 'worker'].some((p) => process.permission.has(p)))
    throw Error('Blind inference process permission boundary is unavailable');
  const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const verifyContext = new Script(
    '["process","require","fetch","WebSocket","Buffer","Host","module"].every(name => typeof globalThis[name] === "undefined")',
  );
  if (!verifyContext.runInContext(context)) throw Error('Blind inference context has ambient host access');
  new Script(kernelCode).runInContext(context, { timeout: 1000 });
  const execute = new Script('handle(packet)');
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })) {
    if (line.length > 1024 ** 2) throw Error('Oversized inference packet');
    context.packet = line;
    const cpuStart = process.cpuUsage();
    const start = process.hrtime.bigint();
    const result = JSON.parse(execute.runInContext(context, { timeout: 1500 }));
    const elapsedNs = Number(process.hrtime.bigint() - start);
    delete context.packet;
    if (result.type === 'prediction') {
      const cpu = process.cpuUsage(cpuStart);
      result.elapsedNs = elapsedNs;
      result.cpuMicros = cpu.user + cpu.system;
      result.rssBytes = process.memoryUsage.rss();
    }
    process.stdout.write(JSON.stringify(result) + '\n');
  }
}

export async function inferBlind({ weights, outputs, inputs, signal, onProgress }) {
  // No input-originated code, command, path, flag, environment or module is used in this process.
  const source = '(' + childMain.toString() + ')(' + JSON.stringify('(' + kernel.toString() + ')()') + ')';
  const child = spawn(process.execPath, ['--permission', '--max-old-space-size=48',
    '--input-type=module', '--eval', source], { env: {}, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const stdout = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
  const lines = stdout[Symbol.asyncIterator]();
  let spawnError;
  const exit = new Promise((done) => {
    child.once('error', (error) => { spawnError = error; });
    child.once('close', (code) => done(code));
  });
  // A closed pipe can happen if permission flags are unsupported or a request times out.
  child.stdin.on('error', () => {});
  const terminate = () => child.kill();
  const timer = setTimeout(terminate, 30_000);
  timer.unref();
  signal?.addEventListener('abort', terminate, { once: true });
  if (signal?.aborted) terminate();

  async function exchange(message) {
    if (signal?.aborted) throw Error('Blind evaluation interrupted');
    child.stdin.write(JSON.stringify(message) + '\n');
    const line = await lines.next();
    if (line.done || line.value.length > 4096)
      throw Error(spawnError ? 'Could not start restricted inference process' :
        'Restricted inference stopped or did not acknowledge the request');
    return JSON.parse(line.value);
  }

  try {
    const ready = await exchange({ type: 'model', weights, outputs });
    if (ready.type !== 'ready') throw Error('Restricted inference initialization failed');
    const predictions = new Map();
    let cpuMicros = 0;
    let sampledRssBytes = 0;
    for await (const sample of inputs) {
      const result = await exchange({ type: 'sample', id: sample.id, pixels: sample.pixels });
      if (result.type !== 'prediction' || result.id !== sample.id || predictions.has(sample.id))
        throw Error('Prediction did not match its neutral input identifier');
      if (!Number.isSafeInteger(result.cpuMicros) || result.cpuMicros < 0 ||
          !Number.isSafeInteger(result.rssBytes) || result.rssBytes <= 0)
        throw Error('Invalid inference resource observation');
      cpuMicros += result.cpuMicros;
      sampledRssBytes = Math.max(sampledRssBytes, result.rssBytes);
      predictions.set(sample.id, { index: result.index, elapsedNs: result.elapsedNs });
      onProgress?.(predictions.size);
    }
    child.stdin.end();
    if (await exit !== 0 || signal?.aborted) throw Error('Restricted inference did not complete');
    return { predictions, resources: { inferenceCpuMs: cpuMicros ? cpuMicros / 1000 : null, cpuResolutionLimited: cpuMicros === 0,
      sampledPeakRssBytes: sampledRssBytes } };
  } finally {
    signal?.removeEventListener('abort', terminate);
    clearTimeout(timer);
    stdout.close();
    child.stdin.end();
    if (child.exitCode == null && child.signalCode == null) terminate();
    await exit;
  }
}
