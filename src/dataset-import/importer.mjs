// Bulk import on top of the existing Local connector: every file is stored, verified and
// recorded by localConnector.ingest, under its private-use rights policy.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { types } from '../collection/types.mjs';
import { localConnector } from '../connectors/local.mjs';
import { annotationFields, annotationService } from '../dataset-annotations.mjs';
import { datasetLibrary, sha } from '../dataset-library.mjs';
import { inspectFile } from '../file-integrity.mjs';
import { datasetRoot, InputError, validFolder, workspace } from '../workspace.mjs';
import { MAX_MANIFEST_BYTES, parseManifest } from './manifest.mjs';
import { ensure, fileBelow, ImportError, pathKey } from './paths.mjs';
import { openZip, zipLimits } from './zip.mjs';

// Metadata left behind by operating systems: listed as ignored, never imported.
const ignorable = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/i;
const annotationKeys = [...new Set(Object.values(annotationFields).flat())];

function typeFor(extension, declared) {
  if (declared) {
    ensure(Object.hasOwn(types, declared), 'unsupported-type');
    return declared;
  }
  const found = Object.keys(types).find((id) => types[id].extensions.includes(extension));
  ensure(found, 'unsupported-type');
  return found;
}

function clean(value, max) {
  ensure(
    typeof value === 'string' && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value),
    'invalid-annotation',
  );
  return value.trim();
}

// The same limits as annotationService, checked before anything is imported.
function annotationFor(row, type) {
  const allowed = Object.hasOwn(annotationFields, type) ? annotationFields[type] : [];
  ensure(annotationKeys.every((key) => !row[key] || allowed.includes(key)), 'invalid-annotation');
  const fields = Object.fromEntries(allowed.filter((key) => row[key])
    .map((key) => [key, clean(row[key], key === 'metadata' ? 1000 : 160)]));
  const labels = (row.labels ?? []).map((value) => clean(value, 120)).filter(Boolean);
  ensure(labels.length <= 32 && (allowed.length || !labels.length), 'invalid-annotation');
  const group = clean(row.group ?? '', 120).normalize('NFC');
  const author = clean(row.annotator ?? 'import manifest', 120);
  ensure(author, 'invalid-annotation');
  return Object.keys(fields).length || labels.length || group
    ? { fields, labels: [...new Set(labels)], group, author }
    : null;
}

function declaredFor(row) {
  const declared = {};
  for (const key of ['sourceUrl', 'creator', 'license'])
    if (row[key]) declared[key] = clean(row[key], 2000);
  return declared;
}

async function copyBounded(source, destination, maxBytes) {
  let bytes = 0;
  await pipeline(
    createReadStream(source),
    new Transform({
      transform(chunk, _, callback) {
        bytes += chunk.length;
        callback(bytes > maxBytes ? new ImportError('file-too-large') : null, chunk);
      },
    }),
    createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
  );
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function writeJournal(folderRoot, journal) {
  const directory = join(folderRoot, 'imports');
  await mkdir(directory, { recursive: true });
  ensure(!(await lstat(directory)).isSymbolicLink(), 'linked-path');
  const path = join(directory, journal.importId + '.json');
  const staged = path + '.tmp';
  await writeFile(staged, JSON.stringify(journal, null, 2) + '\n', { mode: 0o600 });
  await rename(staged, path);
}

/**
 * Inside a running UFD server, pass its own `local`, `library`, `annotations` and `commit`,
 * so that writes share its queues. Standalone use requires that no server owns `dataDir`.
 */
export function createImporter({ dataDir, local, library, annotations, commit, limits = {} }) {
  const root = resolve(dataDir);
  const bounds = { ...zipLimits, ...limits };
  local ??= localConnector(root);
  let queue = Promise.resolve();

  function services() {
    // A fresh view per import: the library caches its state in memory.
    const catalog = workspace(root, new Map([['Local', { types: [], operations: [] }]]));
    const own = library ?? datasetLibrary(root, catalog);
    return {
      catalog,
      library: own,
      annotations: annotations ?? annotationService(own),
      commit: commit ?? ((save) => {
        const task = queue.then(async () => {
          ensure(await catalog.enabled('Local'), 'source-disabled');
          return save();
        });
        queue = task.catch(() => {});
        return task;
      }),
    };
  }

  async function run({ folder, rights, mode = 'strict', signal }, kind, sourceName, open) {
    ensure(folder !== '' && validFolder(folder), 'invalid-folder');
    ensure(rights === 'private-use', 'rights-not-confirmed');
    ensure(['strict', 'partial'].includes(mode), 'invalid-mode');
    await datasetRoot(root, folder);
    await mkdir(root, { recursive: true });
    const staging = join(root, '.ufd-import-' + randomUUID());
    await mkdir(staging);
    const report = {
      schemaVersion: 1, kind: 'ufd.dataset-import', importId: randomUUID(), source: kind,
      folder, status: 'rejected', counts: {}, items: [],
    };
    const finish = () => {
      for (const status of ['imported', 'existing', 'rejected', 'ignored', 'pending'])
        report.counts[status] = report.items.filter((item) => item.status === status).length;
      return report;
    };
    let source;
    try {
      source = await open();
      for (const path of source.ignored) report.items.push({ path, status: 'ignored' });
      const ready = [];
      const identities = new Map();
      for (const [index, candidate] of source.candidates.entries()) {
        signal?.throwIfAborted();
        const item = { path: candidate.path, status: 'pending' };
        report.items.push(item);
        try {
          const name = basename(candidate.path);
          // Mirrors the name rules of the Local connector.
          ensure(
            name.length <= 240 && !name.startsWith('.') && !/\.(pem|key|pfx|p12|env)$/i.test(name),
            'sensitive-name',
          );
          const row = candidate.row ?? {};
          const extension = extname(name).slice(1).toLowerCase();
          const type = typeFor(extension, row.type);
          const spec = types[type];
          ensure(
            spec.extensions.includes('*') || spec.extensions.includes(extension),
            'unsupported-type',
          );
          const annotation = annotationFor(row, type);
          const declared = declaredFor(row);
          const staged = join(staging, index + (extension ? '.' + extension : ''));
          await candidate.stage(staged, Math.min(spec.maxBytes, bounds.maxEntryBytes));
          const { size } = await lstat(staged);
          ensure(size > 0, 'empty-file');
          const sha256 = await digest(staged);
          ensure(!row.sha256 || row.sha256.toLowerCase() === sha256, 'hash-mismatch');
          ensure((await inspectFile(staged, type, extension)) === 'valid', 'invalid-file');
          // The Local connector keeps one record per content, file name and type.
          const identity = JSON.stringify([sha256, name, type]);
          const twin = identities.get(identity);
          const metadata = JSON.stringify([annotation, declared]);
          ensure(twin === undefined || twin === metadata, 'conflicting-rows');
          identities.set(identity, metadata);
          Object.assign(item, { type, sha256, bytes: size });
          ready.push({ item, staged, name, annotation, declared });
        } catch (error) {
          if (!(error instanceof InputError)) throw error;
          item.status = 'rejected';
          item.code = error.code ?? 'rejected';
        }
      }
      // UFD records keep the base name only, so folders no longer tell these apart.
      const contents = new Map();
      for (const { item, name } of ready) {
        const first = contents.get(pathKey(name));
        if (first && first.sha256 !== item.sha256) item.warning = first.warning = 'shared-file-name';
        contents.set(pathKey(name), first ?? item);
      }
      const rejected = report.items.filter((item) => item.status === 'rejected').length;
      if (!ready.length || (rejected && mode === 'strict')) return finish();

      const used = services();
      const existing = (await used.catalog.snapshot()).datasets
        .find((d) => d.folder.toLowerCase() === folder.toLowerCase());
      folder = report.folder = existing?.folder ?? folder;
      const folderRoot = await datasetRoot(root, folder);
      await mkdir(folderRoot, { recursive: true });
      const journal = {
        schemaVersion: 1, importId: report.importId, source: kind, sourceName,
        startedAt: new Date().toISOString(), status: 'planned',
        note: 'Declared metadata is unverified and grants no rights.',
        items: ready.map(({ item, declared }) => ({
          path: item.path, sha256: item.sha256, declared,
        })),
      };
      await writeJournal(folderRoot, journal);
      for (const [index, entry] of ready.entries()) {
        const { item, staged, name, annotation } = entry;
        if (signal?.aborted) break;
        const stream = createReadStream(staged);
        stream.headers = { 'x-ufd-rights': rights, 'content-length': String(item.bytes) };
        const saved = await local.ingest(
          stream, new URLSearchParams({ type: item.type, folder, name }), used.commit,
        );
        item.status = saved.existing ? 'existing' : 'imported';
        item.recordId = saved.id;
        journal.items[index].recordId = saved.id;
        const canonical = await used.library.canonical(folder);
        const id = sha(JSON.stringify([canonical.toLowerCase(), 'local:' + saved.id]));
        const members = await used.library.members(await used.library.state(), canonical);
        if (!members.some((member) => member.id === id)) {
          // Removed from the dataset by the user: an import does not undo that choice.
          item.warning = 'removed-from-dataset';
        } else if (annotation) {
          const { revisions } = await used.annotations.history(canonical, id);
          if (!revisions.length) {
            await used.annotations.annotate({
              folder: canonical, id, version: 0, status: 'draft', ...annotation,
            });
            item.annotation = 'draft';
          } else {
            // An existing annotation, possibly human-reviewed, is never overwritten.
            const last = revisions.at(-1);
            const same = JSON.stringify([last.fields, last.labels, last.group]) ===
              JSON.stringify([annotation.fields, annotation.labels, annotation.group]);
            item.annotation = same ? 'unchanged' : 'kept-existing';
          }
        }
      }
      const pending = ready.some(({ item }) => item.status === 'pending');
      report.status = pending ? 'interrupted' : rejected ? 'partial' : 'imported';
      journal.status = report.status;
      await writeJournal(folderRoot, journal);
      return finish();
    } finally {
      await source?.close?.();
      // Only this run's private copies are removed. Originals are never touched.
      await rm(staging, { recursive: true, force: true });
    }
  }

  function manifestCandidates(rows, stageRow) {
    return rows.map((row) => ({ path: row.path, row, stage: stageRow(row) }));
  }

  /** Imports a ZIP archive, optionally driven by a CSV or JSONL manifest stored inside it. */
  function importArchive({ archive, manifest, ...options }) {
    return run(options, 'zip', basename(archive), async () => {
      const zip = await openZip(archive, bounds);
      try {
        const ignored = zip.entries.filter((e) => ignorable.test(e.path)).map((e) => e.path);
        let entries = zip.entries.filter((e) => !ignorable.test(e.path));
        const stage = (entry) => async (destination, maxBytes) => {
          ensure(entry, 'missing-file');
          ensure(entry.size <= maxBytes, 'file-too-large');
          await zip.extract(entry, destination);
        };
        let candidates;
        if (manifest === undefined) {
          candidates = entries.map((entry) => ({ path: entry.path, stage: stage(entry) }));
        } else {
          const listing = entries.find((e) => e.path === manifest);
          ensure(listing && listing.size <= MAX_MANIFEST_BYTES, 'bad-manifest');
          const copy = join(root, '.ufd-import-' + randomUUID() + '.manifest');
          let rows;
          try {
            await zip.extract(listing, copy);
            rows = parseManifest(await readFile(copy), manifest, bounds.maxEntries);
          } finally {
            await rm(copy, { force: true });
          }
          const byPath = new Map(entries.map((e) => [e.path, e]));
          candidates = manifestCandidates(rows, (row) => stage(byPath.get(row.path)));
          const listed = new Set(rows.map((row) => pathKey(row.path)));
          ignored.push(...entries.filter((e) => e !== listing && !listed.has(pathKey(e.path)))
            .map((e) => e.path));
        }
        ensure(candidates.length > 0, 'empty-source');
        return { candidates, ignored, close: zip.close };
      } catch (error) {
        await zip.close();
        throw error;
      }
    });
  }

  /** Imports the files listed by a CSV or JSONL manifest, relative to the manifest folder. */
  function importManifest({ manifest, ...options }) {
    return run(options, 'manifest', basename(manifest), async () => {
      const base = dirname(resolve(manifest));
      const listing = await fileBelow(base, basename(manifest));
      ensure(listing.size <= MAX_MANIFEST_BYTES, 'bad-manifest');
      const rows = parseManifest(await readFile(listing.path), manifest, bounds.maxEntries);
      let total = 0;
      return {
        ignored: [],
        candidates: manifestCandidates(rows, (row) => async (destination, maxBytes) => {
          const file = await fileBelow(base, row.path);
          ensure(file.size <= maxBytes, 'file-too-large');
          total += file.size;
          ensure(total <= bounds.maxTotalBytes, 'import-too-large');
          await copyBounded(file.path, destination, maxBytes);
        }),
      };
    });
  }

  return { importArchive, importManifest };
}
