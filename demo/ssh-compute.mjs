import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { verifyEnvelope } from '../src/provenance/ledger.mjs';
import { createUfdServer } from '../src/web-app.mjs';

const original = JSON.parse(await readFile(process.env.UFD_SSH_PROFILE, 'utf8'));
assert.equal(original.host, '127.0.0.1', 'Use a dedicated loopback SSH fixture');
const root = await mkdtemp(join(tmpdir(), 'ufd-remote-demo-'));
let connected = true;
const sockets = new Set();
const proxy = createServer((client) => {
  if (!connected) { client.destroy(); return; }
  const upstream = connect(original.port, original.host);
  sockets.add(client);
  const dispose = () => { sockets.delete(client); client.destroy(); upstream.destroy(); };
  upstream.on('error', dispose).on('close', dispose);
  client.on('error', dispose).on('close', dispose);
  client.pipe(upstream).pipe(client);
});
await new Promise((ok) => proxy.listen(0, '127.0.0.1', ok));
const knownHosts = join(root, 'pinned-known-hosts');
const matches = (await readFile(original.knownHostsFile, 'utf8')).trim().split(/\r?\n/).filter((line) =>
  line.startsWith('[127.0.0.1]:' + original.port + ' '));
assert.equal(matches.length, 1);
const port = proxy.address().port;
await writeFile(knownHosts, matches[0].replace(/^\S+/, '[127.0.0.1]:' + port) + '\n');
process.env.UFD_SSH_PROFILE = join(root, 'profile.json');
await writeFile(process.env.UFD_SSH_PROFILE, JSON.stringify({ ...original, port, knownHostsFile: knownHosts }));
const app = createUfdServer({ dataDir: root, provenanceTrustDir: join(root, 'fixture-trust') });
await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
const endpoint = 'http://127.0.0.1:' + app.address().port + '/api/';
async function api(path, payload, status = 200) {
  const response = await fetch(endpoint + path, payload === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}
async function until(id, expected) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const run = await api('training/runs/' + id);
    if (expected(run)) return run;
    assert.ok(!['failed', 'complete', 'cancelled'].includes(run.status), JSON.stringify(run));
    await wait(35);
  }
  throw Error('SSH demo did not reach its expected state');
}

async function runDemo() {
  const provider = (await api('compute/providers')).providers.find((entry) => entry.id === 'private-server');
  assert.ok(provider.available, JSON.stringify(provider));
  const folder = 'SSH disposable demo';
  const { projects: [project] } = await api('workspace', { action: 'project', name: 'SSH demo project' });
  await api('workspace', { action: 'dataset', folder, name: folder, project: project.id });
  const classes = ['foliage', 'soil'];
  const assignments = {};
  const reference = [];
  for (const [category, label] of classes.entries()) {
    for (let i = 0; i < 4; i++) {
      const partition = ['train', 'train', 'validation', 'test'][i];
      const name = category + '-' + i + '.png';
      const bytes = samplePng(category, i + 1);
      const digest = createHash('sha256').update(bytes).digest('hex');
      const response = await fetch(endpoint + 'local/import?' + new URLSearchParams({ folder, name, type: 'image' }), {
        method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' }, body: bytes,
      });
      assert.equal(response.status, 201, await response.text());
      const { records } = await api('datasets/files?folder=' + encodeURIComponent(folder));
      const row = records.find((record) => record.title === name);
      await api('datasets/annotation', { folder, id: row.id, version: 0, author: 'Test reviewer',
        status: 'verified', fields: { class: label }, labels: [] });
      assignments[row.id] = partition;
      if (partition === 'test') reference.push({ digest, bytes });
    }
  }
  let plan = await api('datasets/split', { folder, mode: 'manual', privateUse: true,
    ratios: { train: 50, validation: 25, test: 25 }, assignments });
  plan = await api('datasets/split/lock', { folder, id: plan.id, reviewed: true });
  const options = { folder, splitId: plan.id, engine: 'ufd-cpu-png', classes, device: 'cpu',
    config: { epochs: 20, batchSize: 2, learningRate: 0.03, seed: 77 },
    compute: { providerId: 'private-server', resourceId: 'ssh-cpu', maxWallSeconds: 60 },
    remoteAuthorization: { confirmed: true, projectId: project.id, datasetVersion: plan.version,
      providerBinding: provider.binding, maxBytes: 64 * 1024 },
  };
  await api('training/runs', options, 400);
  await api('datasets/rights', { folder, ids: Object.keys(assignments).filter((id) => assignments[id] !== 'test'),
    confirmed: true, effect: 'grant', uses: ['retain', 'train', 'validate', 'remote-transfer'],
    reference: 'Synthetic fixture owned by the test operator' });
  await api('training/runs', { ...options, remoteAuthorization: undefined }, 400);
  await api('training/runs', { ...options, remoteAuthorization: { ...options.remoteAuthorization, maxBytes: 1 } }, 400);
  for (const item of reference) await writeFile(join(root, '.ufd-objects', item.digest), 'Invalid final-test bytes');
  let final;
  try {
    const made = await api('training/runs', options, 202);
    const dispatched = await until(made.id, (run) => run.remote.dispatched);
    await wait(250);
    connected = false;
    for (const socket of sockets) socket.destroy();
    const paused = await until(made.id, (run) => run.status === 'interrupted');
    assert.deepEqual(paused.remote.attempts, dispatched.remote.attempts);
    connected = true;
    await api('training/runs/' + made.id + '/resume', {}, 202);
    final = await until(made.id, (run) => run.status === 'complete');
    assert.deepEqual(final.remote.attempts, paused.remote.attempts);
    assert.equal(final.metrics.length, options.config.epochs);
    const artifact = await fetch(endpoint + 'training/runs/' + made.id + '/artifact?type=model');
    assert.equal(artifact.status, 200);
    assert.equal(createHash('sha256').update(Buffer.from(await artifact.arrayBuffer())).digest('hex'), final.artifact.sha256);
    const cancelled = await api('training/runs', options, 202);
    await until(cancelled.id, (run) => run.progress?.phase === 'loading' && run.progress.completed >= 1);
    await api('training/runs/' + cancelled.id + '/cancel', {}, 202);
    const stopped = await until(cancelled.id, (run) => run.status === 'cancelled');
    assert.equal(stopped.artifact, undefined);
    await api('training/runs/' + cancelled.id + '/cleanup-remote', { confirmed: true });
  } finally {
    for (const item of reference) await writeFile(join(root, '.ufd-objects', item.digest), item.bytes);
  }
  await api('training/runs/' + final.id + '/cleanup-remote', { confirmed: false }, 400);
  const cleaned = await api('training/runs/' + final.id + '/cleanup-remote', { confirmed: true });
  assert.ok(cleaned.remote.cleanedAt);
  const { manifest, publicKey } = await api('training/runs/' + final.id + '/provenance');
  assert.ok(verifyEnvelope(manifest, publicKey));
  const audit = manifest.body.value;
  assert.equal(audit.lineage.attempts.length, 1);
  assert.match(audit.lineage.attempts[0].remoteCode.sourceSha256, /^[a-f0-9]{64}$/);
  assert.match(audit.lineage.attempts[0].dispatchRights.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(audit.lineage.dataset.partitions.map(({ partition }) => partition), ['train', 'validation']);
  assert.ok(reference.every(({ digest }) => !JSON.stringify(audit).includes(digest)));
  const models = await api('evaluation/models');
  assert.ok(models.some((model) => model.id === final.id));
  console.log(JSON.stringify({ root, run: final.id, epochs: final.completedEpoch,
    accuracy: final.metrics.at(-1).validation.accuracy, artifact: final.artifact.sha256,
    attempts: final.remote.attempts.length, signedProvenance: true, cleaned: cleaned.remote.cleanedAt }));
}

try { await runDemo(); }
finally {
  for (const socket of sockets) socket.destroy();
  await Promise.all([new Promise((ok) => app.close(ok)), new Promise((ok) => proxy.close(ok))]);
}

function samplePng(category, example) {
  const width = 24;
  const height = 24;
  function chunk(type, bytes) {
    const payload = Buffer.concat([Buffer.from(type), bytes]);
    const length = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(payload));
    return Buffer.concat([length, payload, checksum]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const scan = Buffer.alloc(height * (1 + width * 3));
  let noise = example + category * 100;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const start = y * (1 + width * 3) + 1 + x * 3;
      noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
      const variation = (noise >>> 24) % 81 - 40;
      const base = category === 0 ? [58, 162, 52] : [167, 72, 46];
      for (let c = 0; c < 3; c++) scan[start + c] = base[c] + variation;
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]);
}
