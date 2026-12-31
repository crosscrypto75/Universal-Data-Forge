import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createUfdServer } from '../src/web-app.mjs';

async function fixture(run) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ufd-files-'));
  async function session(check) {
    const server = createUfdServer({ dataDir });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/api/';
    const post = (path, input) =>
      fetch(url + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
    const upload = (type, name, body, folder = 'Local', rights = 'private-use') =>
      fetch(url + 'local/import?' + new URLSearchParams({ type, name, folder }), {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-ufd-rights': rights },
        body,
      });
    try {
      await check({ url, post, upload });
    } finally {
      await new Promise((r) => server.close(r));
    }
  }
  try {
    await run(session, dataDir);
  } finally {
    await rm(dataDir, { force: true, recursive: true });
  }
}

test('local source persists, verifies downloads and shares blobs across datasets', () =>
  fixture(async (session, dir) => {
    const text = 'Échantillon 1\n2';
    await session(async ({ upload, post, url }) => {
      assert.equal((await post('connectors/check', { source: 'Local' })).status, 200);
      const model = await (await fetch(url + 'workspace')).json();
      assert.equal(model.types.length, 11);
      assert.deepEqual(model.sources.find((s) => s.name === 'GBIF').types, ['image']);
      const first = await upload('text', 'Été.txt', text);
      assert.equal(first.status, 201);
      assert.equal((await (await upload('text', 'Été.txt', text)).json()).existing, true);
      assert.equal(
        (await (await upload('text', 'Elsewhere.txt', text, 'Other')).json()).reused,
        true,
      );
      assert.equal((await readdir(join(dir, '.ufd-objects'))).length, 1);
    });
    await session(async ({ post, url }) => {
      const result = await (
        await post('local/search', { type: 'text', folder: 'Local', query: 'ete', format: 'txt' })
      ).json();
      assert.equal(result.total, 1);
      const item = result.records[0];
      assert.equal(item.metadata.lines, 2);
      assert.equal(item.license, null);
      const path = url + 'local/download?folder=Local&id=' + item.id;
      const response = await fetch(path);
      assert.match(response.headers.get('content-disposition'), /^attachment/);
      assert.equal(await response.text(), text);
      await writeFile(join(dir, '.ufd-objects', item.download.sha256), 'altered');
      assert.equal((await fetch(path)).status, 400);
    });
  }));

test('validation rejects invalid formats, forbidden paths, missing rights and disabled provider', () =>
  fixture(async (session) => {
    await session(async ({ upload, post }) => {
      for (const args of [
        ['structured', 'broken.json', '{'],
        ['image', 'bad.jpg', 'text'],
        ['text', '../out.txt', 'x'],
        ['document', 'bad.pdf', 'x'],
        ['text', 'a.txt', 'x', '..'],
        ['text', 'a.txt', 'x', 'Local', 'no'],
        ['file', '.env', 'key'],
        ['model', 'a.gguf', 'fake'],
        ['code', 'x.exe', 'a'],
        ['geo', 'x.geojson', '{}'],
      ]) {
        assert.equal((await upload(...args)).status, 400, args[1]);
      }
      assert.equal((await post('search', { type: 'image', source: 'Local' })).status, 400);
      assert.equal((await post('search', { type: 'text', source: 'GBIF' })).status, 400);
      await post('workspace', { action: 'source', name: 'Local', enabled: false });
      assert.equal((await upload('text', 'a.txt', 'x')).status, 403);
      assert.equal((await post('local/search', { folder: 'Local', type: 'text' })).status, 403);
    });
  }));

test('mixed imports preserve GBIF entries, type filters and provenance', () =>
  fixture(async (session, dir) => {
    const original = { photoId: 'gbif:1', license: 'CC BY 4.0', creator: 'Initial' };
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ records: [original] }));
    await session(async ({ upload, post }) => {
      for (const [type, name, bytes] of [
        ['image', 'photo.png', Buffer.from('89504e470d0a1a0a00000000', 'hex')],
        ['video', 'movie.mp4', Buffer.from('000000106674797069736f6d', 'hex')],
        ['audio', 'example.wav', 'RIFF0000WAVE'],
        ['document', 'paper.pdf', '%PDF-1.7'],
        ['code', 'test.py', 'print(1)'],
        ['file', 'raw.bin', Buffer.from([1, 2, 3])],
        ['mesh', 'shape.obj', 'v 1 2 3'],
        ['structured', 'data.json', '[1,2]'],
        ['geo', 'map.geojson', '{"type":"FeatureCollection","features":[]}'],
        ['model', 'tiny.safetensors', Buffer.from('02000000000000007b7d', 'hex')],
      ]) {
        const response = await upload(type, name, bytes, '');
        assert.equal(response.status, 201, name);
        const result = await (await post('local/search', { type, folder: '' })).json();
        assert.equal(result.total, 1);
        assert.equal(result.records[0].filename, name);
      }
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
      assert.deepEqual(manifest.records[0], original);
      assert.equal(manifest.records.length, 11);
    });
  }));
