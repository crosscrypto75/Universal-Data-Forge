// A model really trained by the existing Training Manager, on synthetic pictures, in a temporary folder.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { createUfdServer } from '../src/web-app.mjs';
import { zipOf } from './import-fixtures.mjs';

export function png(category, example) {
  const size = 24;
  const chunk = (type, bytes) => {
    const payload = Buffer.concat([Buffer.from(type), bytes]);
    const length = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(payload));
    return Buffer.concat([length, payload, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const scan = Buffer.alloc(size * (1 + size * 3));
  let noise = example + category * 100;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) for (let c = 0; c < 3; c++) {
    noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
    scan[y * (1 + size * 3) + 1 + x * 3 + c] = (category ? [167, 72, 46] : [58, 162, 52])[c] + (noise >>> 24) % 81 - 40;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]);
}

export const CLASSES = ['foliage', 'soil'];

/** Returns the finished run, the folder holding its artifact, and `close()` for the loopback server. */
export async function trainModel() {
  const dataDir = await mkdtemp(join(tmpdir(), 'ufd-deploy-real-'));
  const server = createUfdServer({ dataDir });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const close = () => new Promise((ok) => server.close(ok));
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const call = async (path, body) => {
    const response = await fetch(base + path, body === undefined ? {} : { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const value = await response.json();
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  const folder = 'Classification';
  const sample = CLASSES.flatMap((category, index) => [0, 1, 2, 3].map((i) => ({
    name: `${category}-${i}.png`, category, data: png(index, i + 1),
    partition: i < 2 ? 'train' : i === 2 ? 'validation' : 'test' })));
  const imported = await fetch(`${base}local/import-zip?folder=${folder}`, { method: 'POST',
    body: zipOf(sample.map(({ name, data }) => ({ name, data }))),
    headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': 'private-use' } });
  assert.equal(imported.status, 200);
  const { records } = await call(`datasets/files?folder=${folder}`);
  const assignments = {};
  for (const { name, category, partition } of sample) {
    const row = records.find((item) => item.title === name);
    await call('datasets/annotation', { folder, id: row.id, version: 0, author: 'Fixture', status: 'verified',
      fields: { class: category, ...(partition === 'test' ? { identification: `withheld-${category}` } : {}) }, labels: [] });
    assignments[row.id] = partition;
  }
  const draft = await call('datasets/split', { folder, mode: 'manual', privateUse: true,
    ratios: { train: 50, validation: 25, test: 25 }, assignments });
  await call('datasets/split/lock', { folder, id: draft.id, reviewed: true });
  await call('datasets/rights', { folder, all: true, confirmed: true, effect: 'grant',
    reference: 'Synthetic fixtures owned by the test', uses: ['train', 'validate'] });
  let run = await call('training/runs', { folder, splitId: draft.id, engine: 'ufd-cpu-png', device: 'cpu',
    classes: CLASSES, config: { epochs: 3, batchSize: 2, learningRate: 0.025, seed: 7 } });
  for (let i = 0; run.status !== 'complete'; i++) {
    assert.ok(i < 4000 && !['failed', 'cancelled'].includes(run.status), JSON.stringify(run));
    await wait(5);
    run = await call(`training/runs/${run.id}`);
  }
  return { dataDir, run, root: join(dataDir, '.ufd-training'), close };
}
