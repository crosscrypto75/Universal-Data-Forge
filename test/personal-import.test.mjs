import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { importPersonalPhoto } from '../src/collection/personal-import.mjs';

test('personal import hashes local bytes and records ownership without external license', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-personal-')); const path = join(dir, 'mushroom.jpg');
  try { await writeFile(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0])); const row = await importPersonalPhoto(path); assert.equal(row.owner, 'user'); assert.equal(row.license, null); assert.equal(row.eligibility, 'eligible'); assert.match(row.sha256, /^[a-f0-9]{64}$/); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('personal import rejects files without a recognized image signature', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-personal-')); const path = join(dir, 'mushroom.jpg');
  try { await writeFile(path, 'not an image'); await assert.rejects(() => importPersonalPhoto(path), /recognized image signature/); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test('personal import rejects a file that shrinks during hashing', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-personal-')); const path = join(dir, 'mushroom.jpg');
  try {
    await writeFile(path, Buffer.from([137,80,78,71,13,10,26,10]));
    await assert.rejects(() => importPersonalPhoto(path, { fs: { stat: async () => ({ isFile: () => true, size: 9 }), open: async file => (await import('node:fs/promises')).open(file, 'r') } }), /changed during import/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
