﻿import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { check } from './dataset-library.mjs';
import { AiFailure, ollamaAdapter, ollamaLimits } from './ai-ollama.mjs';

const planned = [
  ['llama.cpp', 'llama.cpp'], ['hugging-face', 'Hugging Face'], ['pytorch', 'PyTorch'],
  ['transformers', 'Transformers'], ['peft', 'PEFT / LoRA'], ['codex', 'Codex'],
  ['claude', 'Claude'], ['api', 'API'], ['mcp', 'MCP'],
];
const configDefault = { enabled: true, port: 11434 };
const historyLimit = 40;
const statusCode = (error, signal) => signal.aborted
  ? signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
  : error instanceof AiFailure ? error.code : 'internal';

export function aiConnections(dataDir) {
  const path = join(dataDir, '.ufd-ai-connections.json');
  let statePromise, active, observed, closed = false;
  let queue = Promise.resolve();

  function state() {
    statePromise ??= (async () => {
      try {
        const info = await lstat(path);
        check(info.isFile() && !info.isSymbolicLink() && info.size <= 128 * 1024, 'Invalid AI connection store');
        const value = JSON.parse(await readFile(path, 'utf8'));
        check(value.schemaVersion === 1 && Array.isArray(value.history), 'Invalid AI connection store');
        for (const item of value.history) if (item.status === 'running') item.status = 'interrupted';
        return value;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return { schemaVersion: 1, config: { ...configDefault }, history: [] };
      }
    })();
    return statePromise;
  }

  function update(change) {
    const pending = queue.then(async () => {
      const next = structuredClone(await state());
      change(next);
      const staged = path + '-' + randomUUID() + '.tmp';
      try {
        await mkdir(dataDir, { recursive: true });
        await writeFile(staged, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(staged, path);
      } finally {
        await unlink(staged).catch(() => {});
      }
      statePromise = Promise.resolve(next);
    });
    queue = pending.catch(() => {});
    return pending;
  }

  async function exclusive(operation) {
    check(!closed && !active, 'AI connection is busy');
    const controller = new AbortController();
    active = controller;
    try {
      const { config } = await state();
      check(config.enabled, 'Ollama connection is disabled');
      return await operation(config, controller);
    } finally { active = undefined; }
  }

  function selection(input) {
    check(typeof input.model === 'string' && input.model.length <= 120 &&
      typeof input.digest === 'string' && /^[a-f0-9]{64}$/.test(input.digest), 'Select a discovered model revision');
    return { id: input.model, digest: input.digest };
  }

  return {
    async snapshot() {
      const { config, history } = await state();
      return {
        schemaVersion: 1,
        providers: [{ id: 'ollama', name: 'Ollama', adapterVersion: ollamaAdapter.version, kind: ollamaAdapter.kind,
          implementation: 'available', protocol: ollamaAdapter.protocol },
          ...planned.map(([id, name]) => ({ id, name, implementation: 'unavailable' }))],
        connection: { id: 'ollama-local', providerId: 'ollama', ...config, host: '127.0.0.1',
          authentication: 'none', transfer: 'loopback-only', billing: 'no-provider-charge',
          status: config.enabled ? observed?.status ?? 'untested' : 'disabled', observed: config.enabled ? observed ?? null : null },
        limits: ollamaLimits, history,
      };
    },
    async configure(input) {
      check(Object.keys(input).every((key) => ['enabled', 'port'].includes(key)) &&
        typeof input.enabled === 'boolean' && Number.isInteger(input.port) && input.port >= 1024 && input.port <= 65535,
      'Use an enabled switch and a local port from 1024 to 65535');
      check(!closed && !active, 'AI connection is busy');
      const controller = new AbortController();
      active = controller;
      try {
        await update((saved) => { saved.config = { enabled: input.enabled, port: input.port }; });
        observed = undefined;
        return { ...input };
      } finally { active = undefined; }
    },
    test: () => exclusive(async (config, controller) => {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]);
      const date = new Date().toISOString();
      try {
        const result = await ollamaAdapter.test(config, signal);
        observed = { status: 'reachable', date, ...result };
      } catch (error) {
        observed = { status: 'unavailable', date, error: statusCode(error, signal) };
      }
      return observed;
    }),
    inspect: (input) => exclusive(async (config, controller) => {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]);
      try { return { model: await ollamaAdapter.inspect(config, selection(input), signal) }; }
      catch (error) { return { error: statusCode(error, signal) }; }
    }),
    infer(input) {
      const selected = selection(input);
      check(input.confirmLocal === true && typeof input.prompt === 'string' && input.prompt.trim() &&
        Buffer.byteLength(input.prompt) <= ollamaLimits.promptBytes &&
        Object.keys(input).every((key) => ['model', 'digest', 'prompt', 'confirmLocal'].includes(key)),
      'Confirm local processing and provide a prompt within the byte limit');
      return exclusive(async (config, controller) => {
        check(observed?.models?.some((model) => model.id === selected.id && model.digest === selected.digest),
          'Test the connection and select a discovered model revision');
        const started = { id: randomUUID(), connectionId: 'ollama-local', model: selected.id, digest: selected.digest,
          date: new Date().toISOString(), adapterVersion: ollamaAdapter.version, status: 'running' };
        await update((saved) => { saved.history = [started, ...saved.history].slice(0, historyLimit); });
        const start = performance.now();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ollamaLimits.timeoutSeconds * 1000)]);
        let result, outcome;
        try {
          result = await ollamaAdapter.infer(config, selected, input.prompt, signal);
          outcome = { status: 'complete', outputTokens: result.outputTokens };
        } catch (error) {
          const code = statusCode(error, signal);
          outcome = { status: code === 'cancelled' ? 'cancelled' : 'failed', error: code };
        }
        const entry = { ...started, ...outcome, durationMs: Math.round(performance.now() - start) };
        await update((saved) => { saved.history[0] = entry; });
        return { ...entry, ...(result ? { output: result.output } : {}) };
      });
    },
    cancel() {
      check(active && !active.signal.aborted, 'No AI connection operation in progress');
      active.abort();
      return { status: 'cancelling' };
    },
    shutdown() { closed = true; active?.abort(); },
  };
}
