import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createImporter } from '../src/dataset-import/importer.mjs';
import { parseManifest } from '../src/dataset-import/manifest.mjs';
import { safePath } from '../src/dataset-import/paths.mjs';
import { datasetLibrary } from '../src/dataset-library.mjs';
import { manifest, workspace } from '../src/workspace.mjs';
import { png, put, sandbox, zipOf } from '../test-support/import-fixtures.mjs';

const rights = 'private-use';
const libraryFor = (dataDir) =>
  datasetLibrary(dataDir, workspace(dataDir, new Map([['Local', {}]])));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const codes = (report) => report.items.filter((i) => i.code).map((i) => [i.path, i.code]);

async function setup(t, options = {}) {
  const dir = await sandbox(t);
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  return { dir, dataDir, importer: createImporter({ dataDir, ...options }) };
}
const records = async (dataDir, folder) => (await manifest(dataDir, folder))?.records ?? [];
const leftovers = async (dataDir) =>
  (await readdir(dataDir)).filter((name) => name.startsWith('.ufd-import-'));

test('imports a ZIP through the Local connector and is safe to repeat', async (t) => {
  const { dir, dataDir, importer } = await setup(t);
  const bytes = zipOf([
    { name: 'cats/' },
    { name: 'cats/a.png', data: png(1) },
    { name: 'notes.txt', data: Buffer.from('synthetic'), method: 0 },
    { name: '__MACOSX/a.png', data: Buffer.from('junk') },
  ]);
  const archive = await put(dir, 'set.zip', bytes);
  const report = await importer.importArchive({ archive, folder: 'Animals', rights });
  assert.equal(report.status, 'imported');
  assert.deepEqual(report.counts, {
    imported: 2, existing: 0, rejected: 0, ignored: 1, pending: 0,
  });
  const saved = await records(dataDir, 'Animals');
  assert.deepEqual(saved.map((r) => [r.filename, r.type, r.rights, r.license]), [
    ['a.png', 'image', 'private-use-only', null],
    ['notes.txt', 'text', 'private-use-only', null],
  ]);
  assert.deepEqual(await readFile(join(dataDir, '.ufd-objects', hash(png(1)))), png(1));
  const again = await importer.importArchive({ archive, folder: 'Animals', rights });
  assert.equal(again.counts.existing, 2);
  assert.equal((await records(dataDir, 'Animals')).length, 2);
  assert.deepEqual(await readFile(archive), bytes);
  assert.deepEqual(await leftovers(dataDir), []);
});

test('imports CSV and JSONL manifests with draft annotations and declared provenance', async (t) => {
  const { dir, dataDir, importer } = await setup(t);
  await put(dir, 'in/img/one.png', png(1));
  await put(dir, 'in/two.txt', 'two');
  const csv = await put(dir, 'in/list.csv',
    'path,sha256,class,group,creator,license,sourceUrl\r\n' +
    `img/one.png,${hash(png(1))},"Boletus, synthetic",specimen-1,Nobody,CC0-1.0,https://example.org/1\r\n`);
  const first = await importer.importManifest({ manifest: csv, folder: 'Set', rights });
  assert.equal(first.items[0].annotation, 'draft');
  const library = libraryFor(dataDir);
  const state = await library.state();
  const [member] = await library.members(state, 'Set');
  const [revision] = library.revisions(state, member);
  assert.deepEqual(
    [revision.status, revision.fields.class, revision.group],
    ['draft', 'Boletus, synthetic', 'specimen-1'],
  );
  // A declared licence is recorded as a claim and does not change the record rights.
  const [record] = await records(dataDir, 'Set');
  assert.deepEqual([record.license, record.rights], [null, 'private-use-only']);
  const journal = (await manifest(dataDir, 'Set')).imports.find((entry) => entry.importId === first.importId);
  assert.equal(journal.status, 'imported');
  assert.equal(journal.items[0].declared.license, 'CC0-1.0');
  assert.ok(!JSON.stringify(journal).includes(dir.replaceAll('\\', '\\\\')));

  const changed = await put(dir, 'in/changed.jsonl',
    '{"path":"img/one.png","class":"other"}\n{"path":"two.txt","category":"note"}\n');
  const second = await importer.importManifest({ manifest: changed, folder: 'set', rights });
  assert.equal(second.folder, 'Set');
  assert.deepEqual(second.items.map((i) => [i.status, i.annotation]), [
    ['existing', 'kept-existing'], ['imported', 'draft'],
  ]);
});

test('strict mode imports nothing when any entry is invalid; partial mode reports it', async (t) => {
  const { dir, dataDir, importer } = await setup(t);
  await put(dir, 'in/good.txt', 'good');
  await put(dir, 'in/bad.png', png(1).subarray(0, 40));
  await put(dir, 'in/broken.json', '{');
  await put(dir, 'in/tool.exe', 'MZ');
  await put(dir, 'in/forged.txt', 'forged');
  await put(dir, 'in/key.pem', 'synthetic');
  const list = await put(dir, 'in/list.jsonl', [
    { path: 'good.txt' }, { path: 'bad.png' }, { path: 'broken.json' }, { path: 'tool.exe' },
    { path: 'forged.txt', sha256: hash('something else') }, { path: 'absent.txt' },
    { path: 'key.pem', type: 'file' },
  ].map(JSON.stringify).join('\n'));
  const strict = await importer.importManifest({ manifest: list, folder: 'Set', rights });
  assert.equal(strict.status, 'rejected');
  assert.deepEqual(codes(strict), [
    ['bad.png', 'invalid-file'], ['broken.json', 'invalid-file'], ['tool.exe', 'unsupported-type'],
    ['forged.txt', 'hash-mismatch'], ['absent.txt', 'missing-file'], ['key.pem', 'sensitive-name'],
  ]);
  assert.equal(await manifest(dataDir, 'Set'), null);
  assert.deepEqual(await leftovers(dataDir), []);
  const partial = await importer.importManifest({
    manifest: list, folder: 'Set', rights, mode: 'partial',
  });
  assert.equal(partial.status, 'partial');
  assert.deepEqual((await records(dataDir, 'Set')).map((r) => r.filename), ['good.txt']);
});

test('a manifest stored in a ZIP drives the import and lists nothing else', async (t) => {
  const { dir, dataDir, importer } = await setup(t);
  const archive = await put(dir, 'set.zip', zipOf([
    { name: 'manifest.csv', data: Buffer.from('path,category\na.txt,x\nmissing.txt,y\n') },
    { name: 'a.txt', data: Buffer.from('a') },
    { name: 'unlisted.txt', data: Buffer.from('u') },
  ]));
  const report = await importer.importArchive({
    archive, manifest: 'manifest.csv', folder: 'Set', rights, mode: 'partial',
  });
  assert.deepEqual(report.items.map((i) => [i.path, i.status]), [
    ['unlisted.txt', 'ignored'], ['a.txt', 'imported'], ['missing.txt', 'rejected'],
  ]);
  assert.equal((await records(dataDir, 'Set')).length, 1);
});

test('rejects hostile or malformed archives before writing anything', async (t) => {
  const { dir, dataDir, importer } = await setup(t);
  const ok = { name: 'ok.txt', data: Buffer.from('ok') };
  const other = (name, extra = {}) => ({ name, data: Buffer.from('x'), ...extra });
  const cases = {
    'zip-slip': [[ok, other('../evil.txt')], 'unsafe-path'],
    nested: [[ok, other('a/../../evil.txt')], 'unsafe-path'],
    absolute: [[ok, other('/etc/passwd')], 'unsafe-path'],
    drive: [[ok, other('C:/evil.txt')], 'unsafe-path'],
    backslash: [[ok, other('..\\evil.txt')], 'unsafe-path'],
    device: [[ok, other('CON.txt')], 'unsafe-path'],
    symlink: [[ok, other('l.txt', { mode: 0o120777 })], 'linked-path'],
    encrypted: [[ok, other('e.txt', { flags: 1 })], 'encrypted-entry'],
    method: [[ok, other('m.txt', { method: 12 })], 'unsupported-compression'],
    case: [[ok, other('OK.txt')], 'name-collision'],
    'file-as-folder': [[other('a'), other('a/b.txt')], 'name-collision'],
    bomb: [[{ name: 'b.txt', data: Buffer.alloc(8 * 1024 * 1024) }], 'compression-bomb'],
  };
  for (const [label, [entries, code]] of Object.entries(cases)) {
    const archive = await put(dir, label + '.zip', zipOf(entries));
    await assert.rejects(
      importer.importArchive({ archive, folder: 'Set', rights }), { code }, label,
    );
  }
  const valid = zipOf([ok]);
  const broken = {
    'not-zip': Buffer.from('not a zip archive at all, just text'),
    truncated: valid.subarray(0, valid.length - 5),
    prefixed: Buffer.concat([Buffer.from('junk'), valid]),
    overlap: zipOf([ok, { name: 'ok2.txt', data: Buffer.from('ok') }], { sharedOffset: true }),
  };
  for (const [label, bytes] of Object.entries(broken)) {
    const archive = await put(dir, label + '.zip', bytes);
    await assert.rejects(
      importer.importArchive({ archive, folder: 'Set', rights }), { code: 'bad-archive' }, label,
    );
  }
  assert.deepEqual(await readdir(dataDir), []);
  assert.ok(!(await readdir(dir)).includes('evil.txt'));
});

test('enforces entry count and size limits, including false declared sizes', async (t) => {
  const { dir, dataDir } = await setup(t);
  const two = await put(dir, 'two.zip', zipOf([
    { name: 'a.txt', data: Buffer.from('aaaaaaaa') },
    { name: 'b.txt', data: Buffer.from('bbbbbbbb') },
  ]));
  const limited = (limits) => createImporter({ dataDir, limits })
    .importArchive({ archive: two, folder: 'Set', rights });
  await assert.rejects(limited({ maxEntries: 1 }), { code: 'too-many-entries' });
  await assert.rejects(limited({ maxEntryBytes: 4 }), { code: 'archive-too-large' });
  await assert.rejects(limited({ maxTotalBytes: 10 }), { code: 'archive-too-large' });
  await assert.rejects(limited({ maxArchiveBytes: 30 }), { code: 'archive-too-large' });

  const lying = await put(dir, 'lying.zip', zipOf([
    { name: 'big.txt', data: Buffer.alloc(100_000, 'a'), size: 10 },
    { name: 'crc.txt', data: Buffer.from('c'), crc: 1 },
  ]));
  const mismatch = await put(dir, 'inconsistent.zip', zipOf([
    { name: 'inconsistent.txt', data: Buffer.from('real'), localSize: 5, size: 10 },
  ]));
  await assert.rejects(createImporter({ dataDir }).importArchive({ archive: mismatch, folder: 'Set', rights }),
    { code: 'bad-archive' });
  const report = await createImporter({ dataDir })
    .importArchive({ archive: lying, folder: 'Set', rights });
  assert.deepEqual(codes(report), [['big.txt', 'compression-bomb'], ['crc.txt', 'corrupt-entry']]);
  assert.equal(await manifest(dataDir, 'Set'), null);
});

test('keeps manifest references inside its folder, including through junctions', async (t) => {
  const { dir, dataDir, importer } = await setup(t);
  await put(dir, 'outside/secret.txt', 'secret');
  await put(dir, 'in/ok.txt', 'ok');
  await symlink(join(dir, 'outside'), join(dir, 'in', 'link'), 'junction');
  for (const path of ['../outside/secret.txt', '/secret.txt', 'C:/secret.txt']) {
    const list = await put(dir, 'in/list.jsonl', JSON.stringify({ path }));
    await assert.rejects(
      importer.importManifest({ manifest: list, folder: 'Set', rights }), { code: 'unsafe-path' },
    );
  }
  const list = await put(dir, 'in/list.jsonl', '{"path":"link/secret.txt"}');
  const report = await importer.importManifest({ manifest: list, folder: 'Set', rights });
  assert.deepEqual(codes(report), [['link/secret.txt', 'linked-path']]);
  assert.equal(await manifest(dataDir, 'Set'), null);
});

test('rejects malformed manifests and unsafe requests', async (t) => {
  const { dir, dataDir, importer } = await setup(t);
  const parse = (text, name = 'm.csv') => () => parseManifest(Buffer.from(text), name, 10);
  assert.throws(parse('name\nx\n'), { code: 'unknown-column' });
  assert.throws(parse('path,surprise\na,b\n'), { code: 'unknown-column' });
  assert.throws(parse('path,class\n"a,b\n'), { code: 'bad-manifest' });
  assert.throws(parse('path,class\na\n'), { code: 'bad-manifest' });
  assert.throws(parse('path\n'), { code: 'bad-manifest' });
  assert.throws(parse('path\na.txt\nA.txt\n'), { code: 'name-collision' });
  assert.throws(parse('{"path":1}', 'm.jsonl'), { code: 'bad-manifest' });
  assert.throws(parse('[]', 'm.jsonl'), { code: 'bad-manifest' });
  assert.throws(parse('{"path":"a","__proto__":{}}', 'm.jsonl'), { code: 'unknown-column' });
  assert.throws(parse('path\na\n', 'm.xlsx'), { code: 'unsupported-manifest' });
  assert.throws(parse('path\n' + 'a\n'.repeat(11)), { code: 'bad-manifest' });
  assert.throws(() => safePath('a/nul'), { code: 'unsafe-path' });

  const archive = await put(dir, 'a.zip', zipOf([{ name: 'a.txt', data: Buffer.from('a') }]));
  const request = { archive, folder: 'Set', rights };
  await assert.rejects(importer.importArchive({ ...request, rights: undefined }),
    { code: 'rights-not-confirmed' });
  for (const folder of ['', '..', 'a/b', '.ufd-objects'])
    await assert.rejects(importer.importArchive({ ...request, folder }), { code: 'invalid-folder' });
  await writeFile(join(dataDir, 'ufd-workspace.json'), JSON.stringify(
    { settings: {}, disabled: ['Local'], projects: [], datasets: [], history: [] }));
  await assert.rejects(importer.importArchive(request), { code: 'source-disabled' });
});

test('an aborted or killed import keeps committed files consistent and can be rerun', async (t) => {
  const { dir, dataDir } = await setup(t);
  const archive = await put(dir, 'set.zip', zipOf(
    ['a', 'b', 'c'].map((n) => ({ name: n + '.txt', data: Buffer.from(n) }))));
  const controller = new AbortController();
  const stopping = createImporter({ dataDir, commit: async (save) => {
    controller.abort();
    return save();
  } });
  const report = await stopping.importArchive({
    archive, folder: 'Set', rights, signal: controller.signal,
  });
  assert.equal(report.status, 'interrupted');
  assert.deepEqual([report.counts.imported, report.counts.pending], [0, 3]);
  assert.equal((await records(dataDir, 'Set')).length, 0);
  assert.deepEqual(await leftovers(dataDir), []);

  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../test-support/killed-import.mjs', import.meta.url)), dataDir, archive,
  ]);
  assert.equal(await new Promise((done) => child.on('close', done)), 7);
  assert.equal((await records(dataDir, 'Set')).length, 3);
  const resumed = await createImporter({ dataDir })
    .importArchive({ archive, folder: 'Set', rights });
  assert.deepEqual([resumed.counts.existing, resumed.counts.imported], [3, 0]);
  assert.equal((await records(dataDir, 'Set')).length, 3);
  assert.deepEqual(await leftovers(dataDir), []);
});

test('does not restore a removed file and flags different files sharing a name', async (t) => {
  const { dir, dataDir, importer } = await setup(t);
  const archive = await put(dir, 'set.zip', zipOf([
    { name: 'x/a.txt', data: Buffer.from('first') },
    { name: 'y/a.txt', data: Buffer.from('second') },
  ]));
  const first = await importer.importArchive({ archive, folder: 'Set', rights });
  assert.deepEqual(first.items.map((i) => i.warning), ['shared-file-name', 'shared-file-name']);
  const catalog = workspace(dataDir, new Map([['Local', {}]]));
  const library = datasetLibrary(dataDir, catalog);
  const [gone] = (await library.list('Set')).records;
  await library.move({ folder: 'Set', ids: [gone.id], action: 'remove' });
  const list = await put(dir, 'in/list.jsonl',
    '{"path":"a.txt","category":"note"}');
  await put(dir, 'in/a.txt', gone.sha256 === hash('first') ? 'first' : 'second');
  const again = await importer.importManifest({ manifest: list, folder: 'Set', rights });
  assert.equal(again.items[0].warning, 'removed-from-dataset');
  assert.equal((await libraryFor(dataDir).list('Set')).records.length, 1);
});

test('recovers an interrupted publication and only removes its own uncommitted links', async (t) => {
  const { dir, dataDir, importer } = await setup(t);
  const archive = await put(dir, 'set.zip', zipOf([{ name: 'stable.txt', data: Buffer.from('stable') }]));
  await importer.importArchive({ archive, folder: 'Set', rights });
  const staging = join(dataDir, '.ufd-import-' + randomUUID());
  await mkdir(staging);
  await writeFile(join(staging, '0'), 'orphan');
  await writeFile(join(staging, '1'), 'stable');
  const store = join(dataDir, '.ufd-objects');
  await link(join(staging, '0'), join(store, hash('orphan')));
  await writeFile(join(staging, 'intent.json'), JSON.stringify({ folder: 'Set', importId: randomUUID(),
    entries: [{ leaf: '0', sha256: hash('orphan') }, { leaf: '1', sha256: hash('stable') }] }));
  await createImporter({ dataDir }).prepare();
  assert.deepEqual(await leftovers(dataDir), []);
  assert.deepEqual(await readdir(store), [hash('stable')]);
});
