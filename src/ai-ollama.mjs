﻿import { request } from 'node:http';

export class AiFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const failure = (code) => new AiFailure(code);
const digestPattern = /^(?:sha256:)?([a-f0-9]{64})$/;
const modelName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)?(?::[a-zA-Z0-9][a-zA-Z0-9_.-]*)?$/;
const segment = (value) => typeof value === 'string' && /^[\w.+ -]{1,48}$/.test(value) ? value : null;
const remote = (value, name) => Boolean(value.remote_model || value.remote_host ||
  /(?:^|[-:])cloud(?:$|[-:])/i.test(name));

export const ollamaLimits = Object.freeze({ promptBytes: 4096, contextTokens: 1024, outputTokens: 128, timeoutSeconds: 60,
  modelBytes: 1024 ** 3, parallel: 1, models: 100 });

function call(port, path, signal, data) {
  const payload = data === undefined ? null : JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: payload ? 'POST' : 'GET',
      agent: false, signal, headers: { accept: 'application/json', ...(payload ? {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
      } : {}) },
    }, (response) => {
      response.on('error', () => reject(failure('network')));
      if (response.statusCode !== 200) {
        response.destroy();
        return reject(failure(response.statusCode === 404 ? 'not-found' :
          [401, 403].includes(response.statusCode) ? 'unauthorized' : 'upstream'));
      }
      const chunks = [];
      let length = 0;
      response.on('data', (chunk) => {
        length += chunk.length;
        if (length > 1024 ** 2) {
          reject(failure('response-limit'));
          response.destroy();
        } else chunks.push(chunk);
      });
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(failure('invalid-response')); }
      });
    });
    req.on('error', () => reject(failure(signal.aborted
      ? signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled' : 'network')));
    req.end(payload ?? undefined);
  });
}

async function models(port, signal) {
  const value = await call(port, '/api/tags', signal);
  if (!Array.isArray(value?.models)) throw failure('invalid-response');
  return {
    truncated: value.models.length > ollamaLimits.models,
    models: value.models.slice(0, ollamaLimits.models).flatMap((entry) => {
      const id = entry?.name ?? entry?.model;
      const digest = typeof entry?.digest === 'string' && digestPattern.exec(entry.digest)?.[1];
      if (typeof id !== 'string' || id.length > 120 || !modelName.test(id) || !digest) return [];
      return [{ id, digest, bytes: Number.isSafeInteger(entry.size) && entry.size > 0 ? entry.size : null,
        locality: remote(entry, id) ? 'remote' : 'local-candidate' }];
    }),
  };
}

async function cloudDisabled(port, signal) {
  try { return (await call(port, '/api/status', signal))?.cloud?.disabled === true; }
  catch (error) { if (error.code === 'not-found') return false; throw error; }
}

async function resolveModel(config, selected, signal) {
  const catalog = await models(config.port, signal);
  const model = catalog.models.find((entry) => entry.id === selected.id && entry.digest === selected.digest);
  if (!model) throw failure('model-changed');
  if (model.locality !== 'local-candidate') throw failure('remote-model');
  const info = await call(config.port, '/api/show', signal, { model: model.id, verbose: false });
  if (!info || typeof info !== 'object' || Array.isArray(info)) throw failure('invalid-response');
  if (remote(info, model.id)) throw failure('remote-model');
  const known = ['completion', 'vision', 'embedding', 'tools', 'thinking', 'insert'];
  const reported = known.filter((capability) => Array.isArray(info.capabilities) && info.capabilities.includes(capability));
  const localOnly = await cloudDisabled(config.port, signal);
  const { details = {} } = info;
  const withinLimit = model.bytes !== null && model.bytes <= ollamaLimits.modelBytes;
  return { ...model, reported, training: 'unsupported', localOnly,
    format: segment(details?.format), family: segment(details?.family),
    parameterSize: segment(details?.parameter_size), quantization: segment(details?.quantization_level),
    inference: localOnly && withinLimit && reported.includes('completion'),
    blocked: !localOnly ? 'cloud-mode' : !withinLimit ? 'model-size' : !reported.includes('completion') ? 'capability' : null,
  };
}

export const ollamaAdapter = Object.freeze({
  id: 'ollama', version: '1', kind: 'inference', protocol: 'ollama-http/v1',
  async test(config, signal) {
    const status = await call(config.port, '/api/version', signal);
    const version = typeof status?.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]{1,40})?$/.test(status.version)
      ? status.version : null;
    if (!version) throw failure('invalid-response');
    return { version, ...(await models(config.port, signal)), localOnly: await cloudDisabled(config.port, signal) };
  },
  inspect: resolveModel,
  async infer(config, selected, prompt, signal) {
    const model = await resolveModel(config, selected, signal);
    if (!model.inference) throw failure(model.blocked);
    const result = await call(config.port, '/api/generate', signal, { model: model.id, prompt,
      stream: false, keep_alive: 0, options: { num_ctx: ollamaLimits.contextTokens, num_predict: ollamaLimits.outputTokens } });
    if (result?.done !== true || typeof result.response !== 'string' || result.response.length > 32768)
      throw failure('invalid-response');
    return { output: result.response, outputTokens: Number.isSafeInteger(result.eval_count) && result.eval_count >= 0
      ? result.eval_count : null };
  },
});
