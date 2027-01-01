import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, link, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { types } from '../collection/types.mjs';
import { datasetRoot, manifest } from '../workspace.mjs';
import { ensure } from './paths.mjs';

const stagePattern = /^\.ufd-import-[a-f0-9-]{36}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const optional = async (call) => {
  try { return await call(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
};

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function sameFile(path, target) {
  const source = await optional(() => lstat(path, { bigint: true }));
  const link = await optional(() => lstat(target, { bigint: true }));
  return source?.isFile() && link?.isFile() && source.ino !== 0n &&
    source.ino === link.ino && source.dev === link.dev;
}

async function rollback(dataDir, staging, intent) {
  const current = await manifest(dataDir, intent.folder);
  if (current?.imports?.some(({ importId }) => importId === intent.importId)) return;
  const store = join(dataDir, '.ufd-objects');
  const info = await optional(() => lstat(store));
  if (!info?.isDirectory() || info.isSymbolicLink()) return;
  for (const { leaf, sha256 } of intent.entries) {
    ensure(/^\d+(?:\.[a-z0-9_-]+)?$/i.test(leaf) && shaPattern.test(sha256), 'invalid-import-intent');
    const target = join(store, sha256);
    if (await sameFile(join(staging, leaf), target)) await unlink(target);
  }
}

export async function recoverBatchImports(dataDir) {
  const root = await optional(() => realpath(dataDir));
  if (!root) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !stagePattern.test(entry.name)) continue;
    const staging = join(root, entry.name);
    if (await realpath(staging) !== staging) continue;
    const path = join(staging, 'intent.json');
    const info = await optional(() => lstat(path));
    if (info) {
      ensure(info.isFile() && !info.isSymbolicLink() && info.size <= 128 * 1024, 'invalid-import-intent');
      await rollback(root, staging, JSON.parse(await readFile(path, 'utf8')));
    }
    await rm(staging, { recursive: true });
  }
}

export async function publishBatch({ dataDir, folder, staging, ready, journal, signal, authorize }) {
  signal?.throwIfAborted();
  const root = await datasetRoot(dataDir, folder);
  const store = join(dataDir, '.ufd-objects');
  await mkdir(root, { recursive: true });
  await mkdir(store, { recursive: true });
  ensure(!(await lstat(store)).isSymbolicLink(), 'linked-path');
  const current = await manifest(dataDir, folder) ?? { schemaVersion: 1, createdAt: new Date().toISOString(), records: [] };
  const intent = { folder, importId: journal.importId,
    entries: ready.map(({ staged, item }) => ({ leaf: basename(staged), sha256: item.sha256 })) };
  const intentPending = join(staging, 'intent.pending');
  await writeFile(intentPending, JSON.stringify(intent), { flag: 'wx', mode: 0o600 });
  await rename(intentPending, join(staging, 'intent.json'));
  try {
    for (const [index, { item, staged, name, annotation, declared }] of ready.entries()) {
      signal?.throwIfAborted();
      await authorize?.(item.sha256);
      const info = await lstat(staged);
      ensure(info.isFile() && !info.isSymbolicLink() && info.size === item.bytes &&
        await hashFile(staged) === item.sha256, 'hash-mismatch');
      const previous = current.records.find((row) => row.source === 'Local' &&
        row.download?.sha256 === item.sha256 && row.filename === name && row.type === item.type);
      if (previous) {
        item.status = 'existing';
        item.recordId = previous.id;
      } else {
        const target = join(store, item.sha256);
        try { await link(staged, target); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const stored = await lstat(target);
          ensure(stored.isFile() && !stored.isSymbolicLink() &&
            await hashFile(target) === item.sha256, 'hash-mismatch');
        }
        const id = randomUUID();
        const date = new Date().toISOString();
        const ext = extname(name).slice(1).toLowerCase();
        const metadata = await types[item.type].inspect(staged, ext, item.bytes);
        current.records.push({
          id, photoId: 'local:' + id, source: 'Local', type: item.type, filename: name, ext,
          metadata, rights: 'private-use-only', license: null, importedAt: date,
          download: { sha256: item.sha256, bytes: item.bytes },
          ...(Object.keys(declared).length ? { declaredProvenance: declared } : {}),
          ...(annotation ? { importAnnotation: { ...annotation, version: 1, type: item.type, status: 'draft', date } } : {}),
        });
        item.status = 'imported';
        item.recordId = id;
        if (annotation) item.annotation = 'draft';
      }
      journal.items[index].recordId = item.recordId;
    }
    current.imports ??= [];
    current.imports.push(journal);
    const pending = join(staging, 'manifest.pending');
    await writeFile(pending, JSON.stringify(current, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    signal?.throwIfAborted();
    await rename(pending, join(root, 'manifest.json'));
  } catch (error) {
    await rollback(dataDir, staging, intent);
    throw error;
  }
}
