﻿import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createUfdServer } from '../src/web-app.mjs';

async function listen(server) {
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return server.address().port;
}
const close = (server) => new Promise((ok) => server.close(ok));

test('Ollama loopback contract checks cloud policy, revisions, consent, bounds, cancellation and durable metadata', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-ai-test-'));
  const digest = '1'.repeat(64);
  let installed = true, cloud = false, hanging = false, generated = 0, redirected = 0, oversized = false, redirect = false;
  let generating;
  const entered = new Promise((ok) => { generating = ok; });
  const peer = createServer(async (req, res) => {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const send = (value) => res.end(JSON.stringify(value));
    if (req.url === '/api/version') {
      if (oversized) return res.end('x'.repeat(1024 ** 2 + 1));
      if (redirect) { res.writeHead(302, { location: '/other' }); return res.end(); }
      return send({ version: '0.16.2', authorization: 'fixture-internal-value' });
    }
    if (req.url === '/api/tags') return send({ models: installed
      ? [{ name: 'local:test', digest, size: 20_000 }, { name: 'remote:cloud', digest, size: 1 }] : [] });
    if (req.url === '/api/status') return send({ cloud: { disabled: !cloud } });
    if (req.url === '/api/show') return send({ details: { format: 'gguf' }, capabilities: ['completion', 'tools'],
      modelfile: '/private/fixture-internal-value' });
    if (req.url === '/api/generate') {
      generated++;
      assert.deepEqual(JSON.parse(payload), { model: 'local:test', prompt: 'fixture input', stream: false,
        keep_alive: 0, options: { num_ctx: 1024, num_predict: 128 } });
      if (hanging) { generating(); return; }
      return send({ done: true, response: 'fixture response', eval_count: 2, context: [42] });
    }
    redirected++;
    res.writeHead(404).end();
  });
  const port = await listen(peer);
  t.after(() => close(peer));
  let ufd = createUfdServer({ dataDir: dir });
  let address = await listen(ufd);
  t.after(() => close(ufd));
  const api = async (route, data, expected = 200) => {
    const res = await fetch('http://127.0.0.1:' + address + '/api/ai/' + route, data === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    const result = await res.json();
    assert.equal(res.status, expected, JSON.stringify(result));
    return result;
  };
  await api('settings', { enabled: true, port, url: 'https://example.com' }, 400);
  await api('settings', { enabled: true, port });
  oversized = true;
  assert.equal((await api('test', {})).error, 'response-limit');
  oversized = false;
  redirect = true;
  assert.equal((await api('test', {})).error, 'upstream');
  redirect = false;
  assert.equal(redirected, 0);
  const detected = await api('test', {});
  assert.equal(detected.status, 'reachable');
  assert.ok(!JSON.stringify(detected).includes('fixture-internal-value'));
  const model = { model: 'local:test', digest };
  const input = { ...model, prompt: 'fixture input', confirmLocal: true };
  assert.equal((await api('model', model)).model.inference, true);
  assert.equal((await api('model', { model: 'remote:cloud', digest })).error, 'remote-model');
  await api('infer', { ...input, confirmLocal: false }, 400);
  await api('infer', { ...input, prompt: 'x'.repeat(4097) }, 400);
  installed = false;
  assert.equal((await api('infer', input)).error, 'model-changed');
  installed = true;
  cloud = true;
  assert.equal((await api('infer', input)).error, 'cloud-mode');
  assert.equal(generated, 0);
  cloud = false;
  const completed = await api('infer', input);
  assert.equal(completed.output, 'fixture response');
  assert.equal(completed.outputTokens, 2);
  hanging = true;
  const pending = api('infer', input);
  await entered;
  await api('infer', input, 400);
  await api('cancel', {});
  assert.equal((await pending).status, 'cancelled');
  await close(ufd);
  ufd = createUfdServer({ dataDir: dir });
  address = await listen(ufd);
  const restarted = await api('connections');
  assert.equal(restarted.connection.port, port);
  assert.equal(restarted.history.length, 4);
  assert.equal(restarted.connection.status, 'untested');
  const raw = await readFile(join(dir, '.ufd-ai-connections.json'), 'utf8');
  assert.doesNotMatch(raw, /fixture input|fixture response|fixture-internal-value/);
  await api('settings', { enabled: false, port });
  await api('test', {}, 400);
});

test('an unreachable local service reports unavailable and cannot authorize inference', async (t) => {
  const disconnected = createServer();
  const port = await listen(disconnected);
  await close(disconnected);
  const server = createUfdServer({ dataDir: await mkdtemp(join(tmpdir(), 'ufd-ai-absent-')) });
  const address = await listen(server);
  t.after(() => close(server));
  async function post(path, body) {
    return fetch('http://127.0.0.1:' + address + '/api/ai/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  }
  await post('settings', { enabled: true, port });
  assert.equal((await (await post('test', {})).json()).status, 'unavailable');
  assert.equal((await post('infer', { model: 'missing:latest', digest: '0'.repeat(64), prompt: 'hello', confirmLocal: true })).status, 400);
});
