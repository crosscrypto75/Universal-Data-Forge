import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { downloadEligible, recoverCompletedDownload, createSha256Deduper } from '../src/collection/download.mjs';
import { safeDownloadName } from '../demo/gbif-sample.mjs';

const png = Buffer.from([137,80,78,71,13,10,26,10,1,2,3,4]);

test('downloads eligible content to destination and computes SHA-256', async () => {
  const body = png; let written = Buffer.alloc(0); let renamed;
  const fs = { stat: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); }, writeFile: async () => {}, link: async (_a, b) => { renamed = b; }, unlink: async () => {} };
  const result = await downloadEligible({ license: 'CC BY 4.0', mediaUrl: 'https://example.test/a' }, { destination: 'fixture.img', fs, createStream: () => new Writable({ write(chunk, _enc, cb) { written = Buffer.concat([written, chunk]); cb(); } }), fetchImpl: async () => ({ ok: true, status: 200, body: Readable.from([body]) }) });
  assert.equal(renamed, 'fixture.img'); assert.deepEqual(written, body); assert.equal(result.bytes, body.length); assert.match(result.sha256, /^[a-f0-9]{64}$/);
  await assert.rejects(() => downloadEligible({ license: 'CC BY-NC 4.0', eligibility: 'eligible', mediaUrl: 'https://example.test/a' }, { destination: 'ignored' }), /not eligible/);
});

test('enforces maximum size', async () => {
  const fs = { stat: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); }, link: async () => {}, unlink: async () => {} };
  await assert.rejects(() => downloadEligible({ license: 'CC BY 4.0', mediaUrl: 'https://example.test/a' }, { destination: 'fixture.img', fs, createStream: () => new Writable({ write(_c, _e, cb) { cb(); } }), maxBytes: 2, fetchImpl: async () => ({ ok: true, status: 200, body: Readable.from([Buffer.from('too long')]) }) }), /maximum download size/);
});

test('does not publish an empty or non-image HTTP success response', async () => {
  const fs = { stat: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); }, link: async () => {}, unlink: async () => {} };
  for (const body of [Buffer.alloc(0), Buffer.from('<html>error</html>')]) {
    await assert.rejects(() => downloadEligible({ license: 'CC BY 4.0', mediaUrl: 'https://example.test/not-image' }, {
      destination: 'not-image.img', fs, createStream: () => new Writable({ write(_c, _e, cb) { cb(); } }),
      fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: Readable.from([body]) }),
    }), /recognized image/);
  }
});

test('resumes a partial file and hashes the complete content', async () => {
  const prefix = png.subarray(0, 8); const suffix = png.subarray(8); let written = Buffer.from(prefix); let request;
  const fs = {
    stat: async path => path.endsWith('.img') ? Promise.reject(Object.assign(new Error(), { code: 'ENOENT' })) : ({ size: prefix.length }),
    readFile: async () => JSON.stringify({ etag: '"v1"', url: 'https://example.test/a' }),
    writeFile: async () => {},
    open: async () => ({ read: async (buf, _off, len, pos) => { const data = prefix.subarray(pos, pos + len); buf.set(data); return { bytesRead: data.length }; }, close: async () => {} }),
    link: async () => {}, unlink: async () => {},
  };
  const result = await downloadEligible({ license: 'CC BY 4.0', photoId: 'resume', mediaUrl: 'https://example.test/a' }, {
    destination: 'resume.img', fs,
    createStream: (_path, options) => { assert.equal(options.flags, 'a'); return new Writable({ write(chunk, _enc, cb) { written = Buffer.concat([written, chunk]); cb(); } }); },
    fetchImpl: async (_url, options) => { request = options; return { ok: true, status: 206, headers: new Headers({ 'content-range': `bytes 8-${png.length - 1}/${png.length}`, etag: '"v1"' }), body: Readable.from([suffix]) }; },
  });
  assert.equal(request.headers.range, 'bytes=8-'); assert.deepEqual(written, png); assert.equal(result.bytes, png.length);
});

test('preserves valid progress when a 206 response intentionally covers only part of the image', async () => {
  let written = Buffer.from(png.subarray(0, 8)); let call = 0;
  const fs = {
    stat: async path => path.endsWith('.img') ? Promise.reject(Object.assign(new Error(), { code: 'ENOENT' })) : ({ size: written.length }),
    readFile: async () => JSON.stringify({ etag: '"v1"', url: 'https://example.test/short-page' }), writeFile: async () => {}, unlink: async () => {}, link: async () => {},
    open: async () => ({ read: async (buf, _off, len, pos) => { const data = written.subarray(pos, pos + len); buf.set(data); return { bytesRead: data.length }; }, close: async () => {} }),
  };
  const args = { destination: 'short-page.img', fs, createStream: (_path, options) => { assert.equal(options.flags, 'a'); return new Writable({ write(chunk, _enc, cb) { written = Buffer.concat([written, chunk]); cb(); } }); }, fetchImpl: async () => { call += 1; return call === 1
    ? { ok: true, status: 206, headers: new Headers({ 'content-range': 'bytes 8-9/12', etag: '"v1"' }), body: Readable.from([png.subarray(8, 10)]) }
    : { ok: true, status: 206, headers: new Headers({ 'content-range': 'bytes 10-11/12', etag: '"v1"' }), body: Readable.from([png.subarray(10)]) }; } };
  await assert.rejects(() => downloadEligible({ license: 'CC BY 4.0', mediaUrl: 'https://example.test/short-page' }, args), /remains incomplete/);
  await downloadEligible({ license: 'CC BY 4.0', mediaUrl: 'https://example.test/short-page' }, args);
  assert.deepEqual(written, png); assert.equal(call, 2);
});

test('restarts instead of appending a partial from a changed remote version', async () => {
  const prefix = Buffer.from([1,2,3]); const calls = []; let written = Buffer.alloc(0);
  const fs = {
    stat: async path => path.endsWith('.img') ? Promise.reject(Object.assign(new Error(), { code: 'ENOENT' })) : ({ size: prefix.length }),
    readFile: async () => JSON.stringify({ etag: '"old"' }), writeFile: async () => {}, unlink: async () => {}, link: async () => {},
    open: async () => ({ read: async (buf, _off, len, pos) => { const data = prefix.subarray(pos, pos + len); buf.set(data); return { bytesRead: data.length }; }, close: async () => {} }),
  };
  const fetchImpl = async (_url, options) => {
    calls.push(options);
    return calls.length === 1
      ? { ok: true, status: 206, headers: new Headers({ 'content-range': 'bytes 3-5/6', etag: '"new"' }), body: Readable.from([Buffer.from('bad')]) }
      : { ok: true, status: 200, headers: new Headers({ etag: '"new"' }), body: Readable.from([png]) };
  };
  const result = await downloadEligible({ license: 'CC BY 4.0', photoId: 'changed', mediaUrl: 'https://example.test/changed' }, {
    destination: 'changed.img', fs, fetchImpl,
    createStream: (_path, options) => { assert.equal(options.flags, 'wx'); return new Writable({ write(chunk, _enc, cb) { written = Buffer.concat([written, chunk]); cb(); } }); },
  });
  assert.equal(calls.length, 2); assert.deepEqual(written, png); assert.equal(result.bytes, png.length);
});

test('restarts when a redirect changes the resource despite a matching ETag', async () => {
  const prefix = png.subarray(0, 8); const calls = []; let written = Buffer.alloc(0);
  const fs = {
    stat: async path => path.endsWith('.img') ? Promise.reject(Object.assign(new Error(), { code: 'ENOENT' })) : ({ size: prefix.length }), readFile: async () => JSON.stringify({ etag: '"same"', url: 'https://cdn.test/old' }), writeFile: async () => {}, unlink: async () => {}, link: async () => {},
    open: async () => ({ read: async (buf, _off, len, pos) => { const data = prefix.subarray(pos, pos + len); buf.set(data); return { bytesRead: data.length }; }, close: async () => {} }),
  };
  await downloadEligible({ license: 'CC BY 4.0', mediaUrl: 'https://source.test/photo' }, {
    destination: 'redirect.img', fs, fetchImpl: async (_url, options) => { calls.push(options); return calls.length === 1
      ? { ok: true, status: 206, url: 'https://cdn.test/new', headers: new Headers({ 'content-range': `bytes 8-${png.length - 1}/${png.length}`, etag: '"same"' }), body: Readable.from([png.subarray(8)]) }
      : { ok: true, status: 200, url: 'https://cdn.test/new', headers: new Headers({ etag: '"same"' }), body: Readable.from([png]) }; },
    createStream: (_path, options) => { assert.equal(options.flags, 'wx'); return new Writable({ write(chunk, _enc, cb) { written = Buffer.concat([written, chunk]); cb(); } }); },
  });
  assert.equal(calls.length, 2); assert.deepEqual(written, png);
});

test('discards a stale partial after 416 and restarts from byte zero', async () => {
  const prefix = Buffer.from([1,2,3]); const calls = []; let written = Buffer.alloc(0);
  const fs = {
    stat: async path => path.endsWith('.img') ? Promise.reject(Object.assign(new Error(), { code: 'ENOENT' })) : ({ size: prefix.length }), readFile: async () => JSON.stringify({ etag: '"v1"', url: 'https://example.test/stale' }), writeFile: async () => {}, unlink: async () => {}, link: async () => {},
    open: async () => ({ read: async (buf, _off, len, pos) => { const data = prefix.subarray(pos, pos + len); buf.set(data); return { bytesRead: data.length }; }, close: async () => {} }),
  };
  const result = await downloadEligible({ license: 'CC BY 4.0', photoId: 'stale', mediaUrl: 'https://example.test/stale' }, {
    destination: 'stale.img', fs,
    fetchImpl: async (_url, options) => { calls.push(options); return calls.length === 1
      ? { ok: false, status: 416, headers: new Headers(), body: Readable.from([]) }
      : { ok: true, status: 200, headers: new Headers(), body: Readable.from([png]) }; },
    createStream: (_path, options) => { assert.equal(options.flags, 'wx'); return new Writable({ write(chunk, _enc, cb) { written = Buffer.concat([written, chunk]); cb(); } }); },
  });
  assert.equal(calls.length, 2); assert.equal(calls[0].headers.range, 'bytes=3-'); assert.equal(calls[1], undefined);
  assert.deepEqual(written, png); assert.equal(result.bytes, png.length);
});

test('rejects a resumed body whose length disagrees with Content-Range', async () => {
  const prefix = png.subarray(0, 4); let published = false;
  const fs = {
    stat: async path => path.endsWith('.img') ? Promise.reject(Object.assign(new Error(), { code: 'ENOENT' })) : ({ size: prefix.length }), readFile: async () => JSON.stringify({ etag: '"v1"', url: 'https://example.test/short-range' }), writeFile: async () => {}, unlink: async () => {}, link: async () => { published = true; },
    open: async () => ({ read: async (buf, _off, len, pos) => { const data = prefix.subarray(pos, pos + len); buf.set(data); return { bytesRead: data.length }; }, close: async () => {} }),
  };
  await assert.rejects(() => downloadEligible({ license: 'CC BY 4.0', mediaUrl: 'https://example.test/short-range' }, {
    destination: 'short.img', fs, createStream: () => new Writable({ write(_c, _e, cb) { cb(); } }),
    fetchImpl: async () => ({ ok: true, status: 206, headers: new Headers({ 'content-range': `bytes 4-5/${png.length}`, etag: '"v1"' }), body: Readable.from([png.subarray(4)]) }),
  }), /incomplete|exceeded its declared byte range/);
  assert.equal(published, false);
});

test('default filesystem publication never replaces an existing destination', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-download-')); const destination = join(dir, 'image.img');
  try {
    await writeFile(destination, 'keep existing');
    await assert.rejects(() => downloadEligible({ license: 'CC BY 4.0', mediaUrl: 'https://example.test/no-clobber' }, {
      destination, fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), body: Readable.from([png]) }),
    }), /already exists|EEXIST/);
    assert.equal((await readFile(destination)).toString(), 'keep existing');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('recovers a published file after the manifest checkpoint was interrupted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-recover-')); const destination = join(dir, 'image.img');
  const mediaUrl = 'https://example.test/recover'; const sourceKey = createHash('sha256').update(mediaUrl).digest('hex').slice(0, 20);
  try {
    await writeFile(destination, png);
    const acquisition = { license: 'CC BY 4.0', creator: 'A. Original' };
    await writeFile(`${destination}.json`, JSON.stringify({ sourceKey, bytes: png.length, sha256: createHash('sha256').update(png).digest('hex'), acquisition }));
    let fetched = false;
    const deduper = createSha256Deduper();
    const result = await downloadEligible({ photoId: 'recover', license: 'CC BY 4.0', mediaUrl }, { destination, deduper, fetchImpl: async () => { fetched = true; throw new Error('must not fetch'); } });
    const repeated = await downloadEligible({ photoId: 'recover', license: 'CC BY 4.0', mediaUrl }, { destination, deduper, fetchImpl: async () => { fetched = true; throw new Error('must not fetch'); } });
    assert.equal(fetched, false); assert.equal(result.recovered, true); assert.equal(result.bytes, png.length);
    assert.equal(repeated.path, destination); assert.equal((await readFile(destination)).length, png.length); assert.equal(result.acquisition.creator, 'A. Original');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('recovers the verified part file when interruption happened between completion and publish links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-part-recover-')); const destination = join(dir, 'image.img');
  const mediaUrl = 'https://example.test/part-recover'; const sourceKey = createHash('sha256').update(mediaUrl).digest('hex').slice(0, 20);
  const temp = join(dir, `.${sourceKey}-image.img.part`); const acquisition = { license: 'CC BY 4.0', creator: 'Original author' };
  try {
    await writeFile(temp, png);
    await writeFile(`${destination}.json`, JSON.stringify({ sourceKey, bytes: png.length, sha256: createHash('sha256').update(png).digest('hex'), acquisition }));
    let fetched = false;
    const result = await recoverCompletedDownload({ photoId: 'part-recover', license: null, mediaUrl }, { destination, fetchImpl: async () => { fetched = true; throw new Error('must not fetch'); } });
    assert.equal(fetched, false); assert.equal(result.path, destination); assert.equal(result.bytes, png.length); assert.deepEqual(result.acquisition, acquisition);
    assert.deepEqual(await readFile(destination), png);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('deduplicates identical content across concurrent record downloads', async () => {
  const deduper = createSha256Deduper(); const renamed = []; const body = png;
  const fs = { stat: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); }, writeFile: async () => {}, link: async (_a, b) => renamed.push(b), unlink: async () => {} };
  const fetchImpl = async () => ({ ok: true, status: 200, body: Readable.from([body]) });
  const [first, second] = await Promise.all([
    downloadEligible({ license: 'CC BY 4.0', photoId: 'record-a', mediaUrl: 'https://example.test/a' }, { destination: 'a.img', fs, fetchImpl, deduper, createStream: () => new Writable({ write(_c, _e, cb) { cb(); } }) }),
    downloadEligible({ license: 'CC BY 4.0', photoId: 'record-b', mediaUrl: 'https://example.test/b' }, { destination: 'b.img', fs, fetchImpl, deduper, createStream: () => new Writable({ write(_c, _e, cb) { cb(); } }) }),
  ]);
  assert.equal(first.duplicate, false); assert.equal(second.duplicate, true); assert.equal(second.duplicateOf, 'record-a'); assert.equal(second.path, 'a.img'); assert.deepEqual(renamed, ['a.img.json', 'a.img']);
});

test('demo filenames are safe and bounded', () => {
  const name = safeDownloadName('../'.repeat(1000));
  assert.match(name, /^[a-f0-9]{40}\.img$/); assert.ok(name.length <= 44);
});
