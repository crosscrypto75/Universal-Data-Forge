import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { classifyRecordLicense } from './collection/rights.mjs';
import { datasetRoot, InputError, manifest } from './workspace.mjs';

export const sha = (value) => createHash('sha256').update(value).digest('hex');
const digestPattern = /^[a-f0-9]{64}$/;
const folderKey = (folder) => folder.toLowerCase();
export function check(condition, message) {
  if (!condition) throw new InputError(message);
}

function indexed(folder, record) {
  const key = record.photoId ?? record.id;
  if (typeof key !== 'string' || !key) return null;
  return { id: sha(JSON.stringify([folderKey(folder), key])), folder, record };
}

function describe(item) {
  const { id, folder, record } = item;
  const { path, acquisition: saved, ...download } = record.download ?? {};
  const title = record.filename ?? record.title ?? record.scientificName ?? record.photoId;
  const rights = record.rights === 'private-use-only' ? record.rights :
    classifyRecordLicense(record) === 'eligible' ? 'eligible' : 'pending';
  let urlFormat;
  try { urlFormat = extname(new URL(record.mediaUrl).pathname).slice(1).toLowerCase(); } catch {}
  return {
    id, origin: folder, title,
    type: record.type ?? (record.source === 'GBIF' || record.occurrenceId ? 'image' : 'file'),
    format: record.extension ?? record.ext ?? (urlFormat || extname(title ?? '').slice(1).toLowerCase() || null),
    status: record.downloadError ? 'failed' : digestPattern.test(download.sha256 ?? '') ? 'available' : 'pending',
    rights, source: record.source ?? 'Unknown', license: record.license ?? null,
    bytes: Number.isSafeInteger(download.bytes) ? download.bytes : null,
    sha256: download.sha256 ?? null,
    provenance: {
      sourceUrl: record.sourceUrl, creator: record.creator, authors: record.authors,
      doi: record.doi, revision: record.revision, occurrenceId: record.occurrenceId,
      specimenId: record.specimenId, observationId: record.observationId,
      acquisition: record.acquisition ?? saved,
    },
  };
}

function tally(items, field) {
  const counts = new Map();
  for (const row of items) {
    const key = row[field] ?? 'unknown';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Object.fromEntries(counts);
}

export function datasetLibrary(dir, catalog) {
  const statePath = join(dir, '.ufd-datasets.json');
  let queue = Promise.resolve();
  let cached;
  let signature;
  async function load() {
    try {
      const info = await lstat(statePath, { bigint: true });
      check(info.isFile() && !info.isSymbolicLink(), 'Invalid dataset library');
      const stamp = [info.ino, info.mtimeNs, info.ctimeNs, info.size].join(':');
      if (cached && signature === stamp) return cached;
      const parsed = JSON.parse(await readFile(statePath, 'utf8'));
      signature = stamp;
      return cached = { ...parsed, splits: parsed.splits ?? {} };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      cached = undefined;
      signature = undefined;
      return { schemaVersion: 1, memberships: {}, annotations: {}, splits: {} };
    }
  }
  function exclusive(operation) {
    const task = queue.then(async () => operation(await load()));
    queue = task.catch(() => {});
    return task;
  }
  function update(change) {
    return exclusive(async (state) => {
      const next = structuredClone(state);
      const result = await change(next);
      await mkdir(dir, { recursive: true });
      const staged = join(dir, '.ufd-datasets-' + randomUUID() + '.tmp');
      try {
        await writeFile(staged, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(staged, statePath);
      } finally {
        await unlink(staged).catch(() => {});
      }
      return result;
    });
  }
  async function state() {
    await queue;
    return load();
  }
  async function canonical(folder) {
    await datasetRoot(dir, folder);
    const match = (await catalog.snapshot()).datasets.find((d) => folderKey(d.folder) === folderKey(folder));
    check(match, 'Unknown dataset');
    return match.folder;
  }
  const raw = async (folder) => (await manifest(dir, folder))?.records ?? [];
  function membership(store, folder) {
    return store.memberships['folder:' + folderKey(folder)] ??= { attached: [], removed: [] };
  }
  async function members(store, folder) {
    const changes = store.memberships['folder:' + folderKey(folder)] ?? { attached: [], removed: [] };
    const from = new Map([[folder, await raw(folder)]]);
    const rows = new Map();
    const hidden = new Set(changes.removed);
    const add = (item) => { if (item && !hidden.has(item.id)) rows.set(item.id, item); };
    for (const record of from.get(folder)) add(indexed(folder, record));
    for (const ref of changes.attached) {
      if (!from.has(ref.folder)) from.set(ref.folder, await raw(ref.folder));
      const record = from.get(ref.folder).find((entry) => (entry.photoId ?? entry.id) === ref.key);
      if (record?.download?.sha256 === ref.digest) add(indexed(ref.folder, record));
    }
    return [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
  async function file(item) {
    const record = item.record;
    const digest = record.download?.sha256;
    check(digestPattern.test(digest ?? ''), 'File has no verified acquisition');
    const root = await realpath(dir);
    const path = record.source === 'Local'
      ? join(root, '.ufd-objects', digest)
      : record.download.path;
    check(typeof path === 'string' && isAbsolute(path), 'Invalid acquisition path');
    const resolved = await realpath(path);
    const parts = relative(root, resolved).split(/[\\/]/);
    const local = parts.length === 2 && parts[0] === '.ufd-objects' && parts[1] === digest;
    const remote = (parts.length === 2 || parts.length === 3) &&
      parts[parts.length - 2] === 'downloads' && parts.every((p) => p !== '..' && p !== '.');
    const info = await lstat(path);
    check(!isAbsolute(relative(root, resolved)) && !info.isSymbolicLink() && info.isFile() &&
      resolve(path) === resolved && (record.source === 'Local' ? local : remote) &&
      Number.isSafeInteger(record.download.bytes) && info.size === record.download.bytes,
    'Invalid acquisition path or size');
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(resolved)) hash.update(bytes);
    check(hash.digest('hex') === digest, 'Stored file failed SHA-256 verification');
    return { path: resolved, digest, bytes: info.size };
  }
  async function list(folder, filters = {}, visible = () => true) {
    folder = await canonical(folder);
    const store = await state();
    const all = (await members(store, folder)).map((item) => ({
      ...describe(item), annotation: revisions(store, item).at(-1) ?? null,
    })).filter((row) => visible(store, row));
    const fields = ['type', 'format', 'license', 'source', 'status'];
    for (const key of fields) check(filters[key] == null ||
      (typeof filters[key] === 'string' && filters[key].length <= 160), 'Invalid filter');
    const records = all.filter((row) => fields.every((key) => !filters[key] ||
      (row[key] ?? 'unknown') === filters[key]));
    return {
      schemaVersion: 1, folder, records,
      stats: {
        total: all.length, filtered: records.length, bytes: all.reduce((n, row) => n + (row.bytes ?? 0), 0),
        uniqueFiles: new Set(all.filter((row) => row.sha256).map((row) => row.sha256)).size,
        facets: Object.fromEntries(fields.map((key) => [key, tally(all, key)])),
      },
    };
  }
  async function move({ folder, target, ids, action }) {
    check(['attach', 'move', 'remove'].includes(action), 'Invalid membership action');
    folder = await canonical(folder);
    if (action !== 'remove') {
      target = await canonical(target);
      check(folderKey(folder) !== folderKey(target), 'Choose a different dataset');
    }
    check(Array.isArray(ids) && ids.length > 0 && ids.length <= 1000 &&
      ids.every((id) => typeof id === 'string' && digestPattern.test(id)) &&
      new Set(ids).size === ids.length, 'Select 1 to 1000 distinct records');
    return update(async (store) => {
      const original = await members(store, folder);
      const wanted = ids.map((id) => original.find((item) => item.id === id));
      check(wanted.every(Boolean), 'Selection contains a record outside this dataset');
      if (action !== 'remove') {
        for (const item of wanted) {
          check(describe(item).status === 'available', 'Only acquired files can be attached');
          await file(item);
        }
        const receiving = membership(store, target);
        for (const item of wanted) {
          receiving.removed = receiving.removed.filter((id) => id !== item.id);
          if (folderKey(item.folder) === folderKey(target) || receiving.attached.some((ref) =>
            ref.folder === item.folder && ref.key === (item.record.photoId ?? item.record.id))) continue;
          receiving.attached.push({
            folder: item.folder, key: item.record.photoId ?? item.record.id,
            digest: item.record.download.sha256,
          });
        }
      }
      if (action !== 'attach') {
        const leaving = membership(store, folder);
        leaving.removed.push(...ids.filter((id) => !leaving.removed.includes(id)));
        leaving.attached = leaving.attached.filter((ref) =>
          !ids.includes(sha(JSON.stringify([folderKey(ref.folder), ref.key]))));
      }
      return { changed: ids.length };
    });
  }
  async function download(folder, id, authorize) {
    folder = await canonical(folder);
    const item = (await members(await state(), folder)).find((entry) => entry.id === id);
    check(item && describe(item).status === 'available', 'Unknown dataset file');
    await authorize?.(item.record.download.sha256, describe(item), folder);
    return { ...(await file(item)), title: describe(item).title ?? (item.record.download.path ? basename(item.record.download.path) : item.id) };
  }
  async function verifySnapshot(row, origins) {
    let item;
    if (origins) {
      if (!origins.has(row.origin)) {
        const entries = (await raw(row.origin)).map((record) => indexed(row.origin, record));
        origins.set(row.origin, new Map(entries.filter(Boolean).map((entry) => [entry.id, entry])));
      }
      item = origins.get(row.origin).get(row.id);
    } else {
      item = (await raw(row.origin)).map((record) => indexed(row.origin, record))
        .find((entry) => entry?.id === row.id);
    }
    check(item && item.record.download?.sha256 === row.sha256, 'Prepared acquisition is missing or changed');
    const current = describe(item);
    check(current.status === 'available' && current.rights === row.rights && current.license === row.license,
      'Prepared acquisition rights or status changed');
    return file(item);
  }
  function revisions(state, item) {
    return state.annotations[item.id] ?? (item.record.importAnnotation ? [item.record.importAnnotation] : []);
  }
  return { list, move, download, canonical, describeRecord(folder, record) {
    const item = indexed(folder, record);
    return item && describe(item);
  }, members, state, update, exclusive, revisions, file, describe, verifySnapshot };
}
