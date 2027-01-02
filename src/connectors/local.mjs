import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, link, lstat, writeFile, rename, unlink } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { types } from '../collection/types.mjs';
import { datasetRoot, manifest, InputError } from '../workspace.mjs';
import { isSealedDigest } from '../blind-vault.mjs';

const check = (condition, message) => {
  if (!condition) throw new InputError(message);
};
async function digest(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
async function verified(path, sha) {
  const stat = await lstat(path);
  check(
    stat.isFile() && !stat.isSymbolicLink() && (await digest(path)) === sha,
    'Local object failed verification',
  );
}
function descriptor(id) {
  check(Object.hasOwn(types, id), 'Unsupported data type');
  return types[id];
}
export function localConnector(dir) {
  const store = join(dir, '.ufd-objects');
  async function ready() {
    await mkdir(store, { recursive: true });
    const stat = await lstat(store);
    check(stat.isDirectory() && !stat.isSymbolicLink(), 'Invalid local store');
  }
  async function probe() {
    await ready();
    const path = join(store, randomUUID() + '.probe');
    await writeFile(path, 'UFD', { flag: 'wx' });
    try {
      await verified(path, createHash('sha256').update('UFD').digest('hex'));
    } finally {
      await unlink(path);
    }
    return 'Local · SHA-256';
  }
  async function ingest(req, params, commit) {
    const type = params.get('type'),
      folder = params.get('folder'),
      name = params.get('name');
    const spec = descriptor(type);
    check(req.headers['x-ufd-rights'] === 'private-use', 'Confirm permission for private use');
    check(
      name &&
        name.length <= 240 &&
        !/[\\/\x00-\x1f<>:"|?*]/.test(name) &&
        !name.startsWith('.') &&
        !/\.(pem|key|pfx|p12|env)$/i.test(name),
      'Invalid or sensitive file name',
    );
    const ext = extname(name).slice(1).toLowerCase();
    check(spec.extensions.includes('*') || spec.extensions.includes(ext), 'Unsupported extension');
    const size = Number(req.headers['content-length']);
    check(Number.isSafeInteger(size) && size > 0 && size <= spec.maxBytes, 'Invalid file size');
    await datasetRoot(dir, folder);
    await ready();
    const tmp = join(store, randomUUID() + '.part');
    try {
      const hash = createHash('sha256');
      let bytes = 0;
      await pipeline(
        req,
        async function* (chunks) {
          for await (const chunk of chunks) {
            bytes += chunk.length;
            check(bytes <= size, 'Unexpected file size');
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(tmp, { flags: 'wx', mode: 0o600 }),
      );
      check(bytes === size, 'Incomplete file');
      const sha = hash.digest('hex');
      let metadata;
      try {
        metadata = await spec.inspect(tmp, ext, size);
      } catch {
        throw new InputError('File does not match the selected format');
      }
      return await commit(async (state) => {
        check(!state || !isSealedDigest(state, sha), 'Locked final test files are reserved for blind evaluation');
        const root = await datasetRoot(dir, folder);
        await mkdir(root, { recursive: true });
        const current = (await manifest(dir, folder)) ?? {
          schemaVersion: 1,
          createdAt: new Date().toISOString(),
          records: [],
        };
        const target = join(store, sha);
        let reused = false;
        try {
          await link(tmp, target);
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          await verified(target, sha);
          reused = true;
        }
        const previous = current.records.find(
          (r) =>
            r.source === 'Local' &&
            r.download?.sha256 === sha &&
            r.filename === name &&
            r.type === type,
        );
        if (previous) return { id: previous.id, reused, existing: true };
        const id = randomUUID();
        const record = {
          id,
          photoId: 'local:' + id,
          source: 'Local',
          type,
          filename: name,
          ext,
          metadata,
          license: null,
          rights: 'private-use-only',
          importedAt: new Date().toISOString(),
          download: { bytes, sha256: sha },
        };
        current.records.push(record);
        const stage = join(root, randomUUID() + '.tmp');
        try {
          await writeFile(stage, JSON.stringify(current, null, 2) + '\n', { flag: 'wx' });
          await rename(stage, join(root, 'manifest.json'));
        } finally {
          await unlink(stage).catch(() => {});
        }
        return { id, reused, existing: false };
      });
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
  async function search({ folder, type, format = '', query = '', limit = 50 }) {
    const spec = descriptor(type);
    check(
      typeof query === 'string' &&
        query.length <= 250 &&
        Number.isInteger(limit) &&
        limit > 0 &&
        limit <= 500,
      'Invalid search',
    );
    check(!format || spec.extensions.includes(format), 'Unsupported format');
    const all = (await manifest(dir, folder))?.records ?? [];
    const normalize = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    const found = all.filter(
      (r) =>
        r.source === 'Local' &&
        r.type === type &&
        (!format || format === r.ext) &&
        normalize(r.filename).includes(normalize(query.trim())),
    );
    return { total: found.length, records: found.reverse().slice(0, limit) };
  }
  async function download(params, res, authorize) {
    const current = await manifest(dir, params.get('folder'));
    const record = current?.records.find((r) => r.source === 'Local' && r.id === params.get('id'));
    const sha = record?.download?.sha256;
    check(/^[0-9a-f]{64}$/.test(sha), 'Unknown local file');
    await authorize?.(sha, record, params.get('folder'));
    await ready();
    const file = join(store, sha);
    await verified(file, sha);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; sandbox",
      'content-disposition':
        "attachment; filename*=UTF-8''" +
        encodeURIComponent(record.filename).replaceAll("'", '%27'),
    });
    await pipeline(createReadStream(file), res);
  }
  return { probe, ingest, search, download };
}
