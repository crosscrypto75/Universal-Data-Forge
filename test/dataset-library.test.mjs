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
