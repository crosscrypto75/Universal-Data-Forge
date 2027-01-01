import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createImporter } from '../src/dataset-import/importer.mjs';
import { datasetQuality } from '../src/dataset-quality.mjs';
import { datasetLibrary } from '../src/dataset-library.mjs';
import { createUfdServer } from '../src/web-app.mjs';
import { workspace } from '../src/workspace.mjs';
import { png, put, sandbox, zipOf } from '../test-support/import-fixtures.mjs';

const rights = 'private-use';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const libraryFor = (dataDir) =>
  datasetLibrary(dataDir, workspace(dataDir, new Map([['Local', {}]])));
const reportFor = (dataDir, folder) =>
  datasetQuality(libraryFor(dataDir), { dataDir }).report(folder);

test('reports duplicates, conflicts, missing metadata, imbalance and damaged files', async (t) => {
  const dir = await sandbox(t);
  const dataDir = join(dir, 'data');
  const rows = [];
  const add = async (name, bytes, row = {}) => {
    await put(dir, 'in/' + name, bytes);
    rows.push({ path: name, ...row });
  };
  await add('a1.png', png(1), { class: 'alpha', group: 'specimen-1', creator: 'Nobody' });
  await add('a1-copy.png', png(1), { class: 'beta' });
  await add('a2.png', png(2), { class: 'alpha', group: 'specimen-1' });
  await add('a3.png', png(3), { class: 'alpha' });
  await add('a4.png', png(4), { class: 'alpha', group: 'specimen-1' });
  await add('b1.png', png(5), { class: 'gamma', group: 'specimen-1' });
  await add('plain.png', png(6));
  await add('notes.txt', 'text without metadata');
  const list = await put(dir, 'in/list.jsonl', rows.map(JSON.stringify).join('\n'));
  await createImporter({ dataDir }).importManifest({ manifest: list, folder: 'Set', rights });
  await writeFile(join(dataDir, '.ufd-objects', hash(png(3))), 'altered');
  await rm(join(dataDir, '.ufd-objects', hash(png(2))));

  const report = await reportFor(dataDir, 'set');
  const of = (code) => report.findings.filter((f) => f.code === code);
  assert.equal(report.kind, 'ufd.dataset-quality');
  assert.equal(report.folder, 'Set');
  assert.equal(report.summary.files, 8);
  assert.equal(report.summary.verdict, 'blocked');
  assert.equal(of('exact-duplicate')[0].itemIds.length, 2);
  assert.deepEqual(of('annotation-conflict').map((f) => f.details.basis).sort(),
    ['group', 'identical-content']);
  assert.equal(of('integrity-failed').length, 1);
  assert.equal(of('missing-file').length, 1);
  const missing = Object.fromEntries(
    of('missing-metadata').map((f) => [f.details.field, f.itemIds.length]));
  assert.deepEqual(missing,
    { annotation: 2, class: 2, sourceUrl: 8, creator: 7, license: 8 });
  assert.deepEqual(of('class-imbalance')[0].details,
    { type: 'image', largest: 4, smallest: 1, threshold: 2 });
  assert.equal(report.classes[0].name, 'alpha');
  assert.deepEqual(report.rights, { 'private-use-only': 8 });
  assert.ok(!JSON.stringify(report).includes(dir.replaceAll('\\', '\\\\')));
  assert.ok(!JSON.stringify(report.findings).includes('gamma'));
});

test('a stored file that is structurally invalid is reported', async (t) => {
  const dir = await sandbox(t);
  const dataDir = join(dir, 'data');
  // UFD's own upload route only checks the PNG signature, so a truncated file can exist.
  const server = createUfdServer({ dataDir });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/local/import?folder=Set&name=cut.png&type=image`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': rights },
      body: png(1).subarray(0, 40),
    },
  );
  assert.equal(response.status, 201);
  const report = await reportFor(dataDir, 'Set');
  assert.equal(report.findings.filter((f) => f.code === 'invalid-file').length, 1);
});

test('imports are usable by the running UFD application', async (t) => {
  const dir = await sandbox(t);
  const dataDir = join(dir, 'data');
  const archive = await put(dir, 'set.zip', zipOf([
    { name: 'list.csv', data: Buffer.from('path,class,group\na.png,alpha,s1\nb.png,alpha,s1\n') },
    { name: 'a.png', data: png(1) },
    { name: 'b.png', data: png(200) },
  ]));
  const server = createUfdServer({ dataDir });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  const ingest = (url, body) => fetch(base + url, { method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': rights }, body });
  const imported = await ingest('local/import-zip?folder=Set&manifest=list.csv', await readFile(archive));
  assert.equal(imported.status, 200);
  assert.equal((await imported.json()).counts.imported, 2);
  const listed = await (await fetch(base + 'datasets/files?folder=Set')).json();
  assert.equal(listed.records.length, 2);
  assert.ok(listed.records.every((r) => r.status === 'available' && r.annotation.status === 'draft'));
  const response = await fetch(base + 'datasets/split', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ folder: 'Set', privateUse: true }),
  });
  const split = await response.json();
  assert.equal(response.status, 200, JSON.stringify(split));
  // The imported group keeps both photographs in the same partition.
  assert.equal(new Set(split.assignments.map((a) => a.groupId)).size, 1);
  const quality = await fetch(base + 'datasets/quality?folder=Set');
  assert.equal(quality.status, 200);
  assert.equal((await quality.json()).summary.errors, 0);
});

test('A005-01 image classes and text categories can share a label without merging', async (t) => {
  const dir = await sandbox(t);
  const dataDir = join(dir, 'data');
  await put(dir, 'inputs/photo.png', png(11));
  await put(dir, 'inputs/notes.txt', 'Synthetic observation of a specimen.');
  const manifest = await put(dir, 'inputs/files.jsonl', [
    JSON.stringify({ path: 'photo.png', class: 'Café' }),
    JSON.stringify({ path: 'notes.txt', category: 'CAFÉ' }),
  ].join('\n'));
  await createImporter({ dataDir }).importManifest({ manifest, folder: 'Set', rights });
  const report = await reportFor(dataDir, 'Set');
  assert.deepEqual(report.classes.map(({ name, type }) => [name.toLowerCase(), type]).sort(),
    [['café', 'image'], ['café', 'text']]);
  assert.deepEqual(report.findings.filter(({ code }) => code === 'single-class').map(({ details }) => details.type),
    ['image', 'text']);
});
