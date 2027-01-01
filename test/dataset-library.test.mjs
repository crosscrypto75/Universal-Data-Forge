import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUfdServer } from '../src/web-app.mjs';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function testWorkspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-datasets-'));
  let server;
  let base;
  async function start() {
    server = createUfdServer({ dataDir: dir });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    base = 'http://127.0.0.1:' + server.address().port;
  }
  async function stop() {
    if (server) await new Promise((ok) => server.close(ok));
    server = null;
  }
  await start();
  t.after(stop);
  async function request(path, options) {
    return fetch(base + '/api/' + path, options);
  }
  async function endpoint(path, input, expected = 200) {
    const response = await request(path, input === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  }
  async function ingest(folder, name, bytes, type, rights = 'private-use') {
    return request('local/import?' + new URLSearchParams({ folder, name, type }), {
      method: 'POST', headers: {
        'content-type': 'application/octet-stream', 'x-ufd-rights': rights,
      }, body: bytes,
    });
  }
  const create = (folder) => endpoint('workspace', { action: 'dataset', folder, name: folder });
  const files = (folder, filters = {}) => endpoint('datasets/files?' + new URLSearchParams({ folder, ...filters }));
  const restart = async () => { await stop(); await start(); };
  return { dir, request, endpoint, ingest, create, files, restart };
}

test('effective membership combines sources and preserves shared bytes through moves and restart', async (t) => {
  const w = await testWorkspace(t);
  const notes = 'Fog rolled over the estuary.\nCounted three herons at dawn.\n';
  const csv = 'station,temperature\nNorth,12.3\nSouth,13.5\n';
  assert.equal((await w.ingest('Origin', 'field-notes.txt', notes, 'text', 'unknown')).status, 400);
  assert.equal((await w.ingest('Origin', 'field-notes.txt', notes, 'text')).status, 201);
  const root = join(w.dir, 'Origin');
  const data = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8'));
  await mkdir(join(root, 'downloads'));
  const path = join(root, 'downloads', 'temperatures.csv');
  await writeFile(path, csv);
  data.records.push({
    source: 'Zenodo', photoId: 'zenodo:fixture:station.csv', filename: 'station.csv',
    type: 'structured', extension: 'csv', license: 'cc-by-4.0',
    doi: '10.5281/zenodo.1', creator: 'Field team',
    download: { path, bytes: Buffer.byteLength(csv), sha256: sha256(csv) },
  });
  await writeFile(join(root, 'manifest.json'), JSON.stringify(data));
  await w.create('Review');
  await w.create('Final');
  const { records, stats } = await w.files('Origin');
  assert.equal(stats.uniqueFiles, 2);
  assert.equal((await w.files('Origin', { type: 'structured', format: 'csv', source: 'Zenodo',
    license: 'cc-by-4.0', status: 'available' })).records.length, 1);
  const ids = records.map(({ id }) => id);
  await w.endpoint('datasets/membership', { action: 'attach', folder: 'Origin', target: 'Unknown', ids }, 400);
  const rejected = await w.request('datasets/membership', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://example.org' },
    body: '{}',
  });
  assert.equal(rejected.status, 403);
  await w.endpoint('datasets/membership', { action: 'attach', folder: 'Origin', target: 'Review', ids });
  await w.endpoint('datasets/membership', { action: 'move', folder: 'Review', target: 'Final', ids });
  await w.endpoint('datasets/membership', { action: 'remove', folder: 'Origin', ids });
  await w.restart();
  assert.equal((await w.files('Review')).records.length, 0);
  assert.equal((await w.files('Origin')).records.length, 0);
  const exported = await w.endpoint('datasets/export?folder=Final');
  assert.deepEqual(exported.records.map((r) => r.id), ids);
  assert.equal(exported.records.find((r) => r.source === 'Zenodo').provenance.creator, 'Field team');
  assert.ok(!JSON.stringify(exported).includes(w.dir.replaceAll('\\', '\\\\')));
  const remote = exported.records.find((r) => r.source === 'Zenodo');
  const local = exported.records.find((r) => r.source === 'Local');
  const read = async (folder, id) => w.request('datasets/file?' + new URLSearchParams({ folder, id }));
  assert.equal(await (await read('Final', remote.id)).text(), csv);
  assert.equal(await (await read('Final', local.id)).text(), notes);
  assert.equal((await read('Origin', remote.id)).status, 400);
  assert.deepEqual(await readdir(join(w.dir, '.ufd-objects')), [local.sha256]);
  assert.deepEqual(await readdir(join(root, 'downloads')), ['temperatures.csv']);
  await writeFile(path, csv.replace('North', 'South'));
  assert.equal((await read('Final', remote.id)).status, 400);
});


test('annotations, seeded grouping and a blind lock survive restart', async (t) => {
  const w = await testWorkspace(t);
  const paragraph = 'On 12 June the coastal survey team visited the northern transect before sunrise. Observers recorded each marker position and compared the field notebook with the tide log. The team counted three nests beside the stone embankment and noted prevailing winds from the west.';
  const files = [
    ['north.txt', paragraph, 'text'],
    ['north-copy.txt', paragraph, 'text'],
    ['north-edit.txt', paragraph.replace('three nests', 'four nests'), 'text'],
    ['redacted-answer.txt', 'A short distinct sample reserved for the final evaluation.', 'text'],
    ['calculate.py', 'def total(rows):\n    return sum(row.amount for row in rows)\n', 'code'],
  ];
  for (const [name, content, type] of files)
    assert.equal((await w.ingest('Field', name, content, type)).status, 201);
  const rows = (await w.files('Field')).records;
  const id = (name) => rows.find((row) => row.title === name).id;
  const north = id('north.txt');
  const copy = id('north-copy.txt');
  const edited = id('north-edit.txt');
  const answer = id('redacted-answer.txt');
  const code = id('calculate.py');
  const annotation = (id, fields, version = 0) => w.endpoint('datasets/annotation', {
    folder: 'Field', id, fields, version, author: 'Review team', labels: ['reviewed'],
    status: 'verified',
  });
  await annotation(answer, { category: 'Confidential target class' });
  await annotation(north, { category: 'Coastal survey', metadata: 'Start at dawn' });
  await annotation(code, { language: 'Python', task: 'Aggregation' });
  await w.endpoint('datasets/annotation', {
    folder: 'Field', id: north, version: 0, author: 'Other reviewer', fields: { category: 'Stale' },
  }, 400);
  await w.endpoint('datasets/annotation', {
    folder: 'Field', id: code, version: 1, author: 'Other reviewer', fields: { identification: 'Wrong schema' },
  }, 400);
  await annotation(north, { category: 'Coastal field notes', metadata: 'Reviewed log' }, 1);
  const options = {
    folder: 'Field', seed: 'survey-2026', mode: 'mixed', privateUse: true,
    ratios: { train: 60, validation: 20, test: 20 },
    assignments: { [north]: 'train', [answer]: 'test', [code]: 'validation' },
  };
  await w.endpoint('datasets/split', { ...options, privateUse: false }, 400);
  await w.endpoint('datasets/split', { ...options, ratios: { train: 80, validation: 30, test: 0 } }, 400);
  await w.endpoint('datasets/split', { ...options, assignments: { ...options.assignments, [copy]: 'test' } }, 400);
  await w.endpoint('datasets/split', { ...options, assignments: { ...options.assignments, [edited]: 'test' } }, 400);
  await w.endpoint('datasets/split', { ...options, mode: 'manual', assignments: { [north]: 'train' } }, 400);
  const automatic = await w.endpoint('datasets/split', { ...options, mode: 'automatic', assignments: {} });
  assert.equal(Object.values(automatic.counts).reduce((n, c) => n + c, 0), 5);
  const first = await w.endpoint('datasets/split', options);
  const second = await w.endpoint('datasets/split', options);
  assert.deepEqual(first, second);
  assert.deepEqual(first.counts, { train: 3, validation: 1, test: 1 });
  assert.equal(first.assignments.find((row) => row.id === edited).groupId,
    first.assignments.find((row) => row.id === north).groupId);
  await annotation(code, { language: 'Python', task: 'Summation' }, 1);
  await w.endpoint('datasets/split/lock', { folder: 'Field', id: first.id, reviewed: true }, 400);
  const refreshed = await w.endpoint('datasets/split', options);
  await w.endpoint('datasets/split/lock', { folder: 'Field', id: refreshed.id, reviewed: false }, 400);
  await w.endpoint('datasets/split/lock', { folder: 'Field', id: refreshed.id, reviewed: true });
  const index = await w.endpoint('datasets/split/blind-index?folder=Field');
  assert.match(index.inputs[0].name, /^[a-f0-9-]{36}$/);
  assert.equal(Object.keys(index.inputs[0]).length, 1);
  assert.ok(!JSON.stringify(index).includes('Confidential'));
  assert.ok(!JSON.stringify(index).includes('redacted-answer'));
  await w.endpoint('datasets/split/export?folder=Field&partition=test', undefined, 400);
  await w.endpoint('datasets/split', options, 400);
  await w.endpoint('datasets/split/lock', { folder: 'Field', id: refreshed.id, reviewed: true }, 400);
  await w.endpoint('datasets/rights', { folder: 'Field', all: true, confirmed: true, effect: 'grant',
    reference: 'Synthetic dataset fixture ownership', uses: ['train', 'validate'] });
  await w.endpoint('datasets/membership', { action: 'remove', folder: 'Field', ids: [north] });
  await w.restart();
  assert.deepEqual(await w.endpoint('datasets/split/blind-index?folder=Field'), index);
  const train = await w.endpoint('datasets/split/export?folder=Field&partition=train');
  assert.equal(train.records.length, 3);
  assert.ok(!JSON.stringify(train).includes('Confidential target class'));
  assert.ok(!train.records.some((row) => row.id === answer));
  for (const row of train.records) assert.equal(sha256(await readFile(row.storagePath)), row.sha256);
  const validation = await w.endpoint('datasets/split/export?folder=Field&partition=validation');
  assert.equal(validation.records[0].annotation.fields.task, 'Summation');
  const stored = JSON.parse(await readFile(join(w.dir, '.ufd-datasets.json'), 'utf8'));
  assert.equal(stored.answerKeys[refreshed.id][0].expected.fields.category, 'Confidential target class');
  assert.equal(stored.annotations[north].length, 2);
});


test('small real PNG variants stay together, and image annotations require human validation', async (t) => {
  const { crc32, deflateSync } = await import('node:zlib');
  const w = await testWorkspace(t);
  function photo(offset) {
    const width = 18, height = 16;
    const chunk = (kind, bytes) => {
      const payload = Buffer.concat([Buffer.from(kind), bytes]);
      const head = Buffer.alloc(4), tail = Buffer.alloc(4);
      head.writeUInt32BE(bytes.length);
      tail.writeUInt32BE(crc32(payload));
      return Buffer.concat([head, payload, tail]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 2;
    const pixels = Buffer.alloc(height * (1 + width * 3));
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const at = y * (1 + width * 3) + 1 + x * 3;
        pixels[at] = x * 7 + y * 3 + offset;
        pixels[at + 1] = x * 4 + y * 2;
        pixels[at + 2] = y * 12;
      }
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
  }
  for (const [name, value] of [['frame.png', 0], ['frame-adjusted.png', 4]])
    assert.equal((await w.ingest('Images', name, photo(value), 'image')).status, 201);
  const [a, b] = (await w.files('Images')).records;
  assert.notEqual(a.sha256, b.sha256);
  await w.endpoint('datasets/annotation', {
    folder: 'Images', id: a.id, version: 0, author: 'Image reviewer',
    fields: { class: 'Estuary', identification: 'Survey frame' }, labels: ['landscape'],
    status: 'verified',
  });
  await w.endpoint('datasets/split', {
    folder: 'Images', privateUse: true, mode: 'mixed', assignments: { [a.id]: 'train', [b.id]: 'test' },
  }, 400);
  const plan = await w.endpoint('datasets/split', {
    folder: 'Images', privateUse: true, mode: 'manual', assignments: { [a.id]: 'train' },
  });
  assert.equal(plan.reviewedMatchCoverage, 2);
  assert.equal(plan.counts.train, 2);
  assert.equal((await w.files('Images')).records.find((r) => r.id === a.id).annotation.status, 'verified');
});


test('image-only partition preparation passes one thousand records and retains exact duplicate groups', async (t) => {
  const w = await testWorkspace(t);
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2kAAAAASUVORK5CYII=', 'base64');
  assert.equal((await w.ingest('Scale', 'origin.png', image, 'image')).status, 201);
  const path = join(w.dir, 'Scale', 'manifest.json');
  const current = JSON.parse(await readFile(path, 'utf8'));
  const base = current.records[0];
  current.records = Array.from({ length: 1001 }, (_, i) =>
    ({ ...base, id: 'reference-' + i, photoId: 'local:reference-' + i, filename: 'reference-' + i + '.png' }));
  await writeFile(path, JSON.stringify(current));
  const plan = await w.endpoint('datasets/split', { folder: 'Scale', privateUse: true });
  assert.equal(plan.counts.train, 1001);
  assert.equal(plan.counts.test, 0);
  assert.equal(new Set(plan.assignments.map((row) => row.groupId)).size, 1);
  assert.equal((await readdir(join(w.dir, '.ufd-objects'))).length, 1);
});

test('an older annotation library without splits can open the split planner', async (t) => {
  const w = await testWorkspace(t);
  await w.create('Legacy');
  await writeFile(join(w.dir, '.ufd-datasets.json'), JSON.stringify({ schemaVersion: 1, memberships: {}, annotations: {} }));
  assert.equal(await w.endpoint('datasets/split?folder=Legacy'), null);
});

test('language selection covers verified local text formats without exposing the locked test', async (t) => {
  const w = await testWorkspace(t);
  const folder = 'Language';
  const examples = [
    ['story.txt', 'text', 'An owl travelled south towards a frozen marsh.', 'train'],
    ['function.py', 'code', 'def double(value):\n    return value * 2\n', 'train'],
    ['task.jsonl', 'structured', '{"question":"Which station is nearest?","answer":"West"}', 'validation'],
    ['sealed.jsonl', 'structured', '{"question":"Find a common tool","answer":"Secret marker"}', 'test'],
  ];
  for (const [name, type, bytes] of examples) assert.equal((await w.ingest(folder, name, bytes, type)).status, 201);
  const { records } = await w.files(folder);
  const assignments = Object.fromEntries(examples.map(([name, , , partition]) =>
    [records.find((row) => row.title === name).id, partition]));
  const plan = await w.endpoint('datasets/split', {
    folder, privateUse: true, mode: 'manual', ratios: { train: 50, validation: 25, test: 25 }, assignments,
  });
  await w.endpoint('datasets/split/lock', { folder, id: plan.id, reviewed: true });
  const scope = await w.endpoint('training/selection?' + new URLSearchParams({ folder, engine: 'transformers-peft-lora' }));
  assert.deepEqual(scope.textCounts, { train: 2, validation: 1 });
  assert.doesNotMatch(JSON.stringify(scope), /Secret marker|sealed.jsonl/);
  await w.endpoint('datasets/split/export?folder=Language&partition=test', undefined, 400);
});
