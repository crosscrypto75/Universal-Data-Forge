// Read-only quality report over the effective membership of one dataset. Deterministic
// checks only. Per-file annotation values are never copied into findings.
import { readdir, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { inspectFile } from './file-integrity.mjs';
import { datasetRoot } from './workspace.mjs';
import { isSealedDigest } from './blind-vault.mjs';

const classField = { image: 'class', text: 'category' };
const key = (value) => value.trim().normalize('NFC').toLowerCase();

// Metadata declared by import manifests, by record ID. Unverified, and never a right.
async function declarations(dataDir, folder) {
  const found = new Map();
  if (!dataDir) return found;
  const directory = join(await datasetRoot(dataDir, folder), 'imports');
  let names = [];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    try {
      const journal = JSON.parse(await readFile(join(directory, name), 'utf8'));
      for (const item of journal.items)
        if (item.recordId) found.set(item.recordId, { ...found.get(item.recordId), ...item.declared });
    } catch {
      // An unreadable journal only loses declarations: the fields are reported as missing.
    }
  }
  return found;
}

export function datasetQuality(library, { dataDir, imbalanceRatio = 2 } = {}) {
  async function report(folder, { signal } = {}) {
    folder = await library.canonical(folder);
    return library.exclusive((state) => reportLocked(folder, state, signal));
  }
  async function reportLocked(folder, state, signal) {
    const members = (await library.members(state, folder))
      .filter((item) => !isSealedDigest(state, item.record.download?.sha256));
    const declared = await declarations(dataDir, folder);
    const findings = [];
    const add = (code, severity, itemIds, details) =>
      findings.push({ code, severity, itemIds, ...(details ? { details } : {}) });
    const rows = [];
    const records = new Map(members.map((item) => [item.id, item.record]));
    let bytes = 0;
    for (const item of members) {
      signal?.throwIfAborted();
      const row = library.describe(item);
      const revision = library.revisions(state, item).at(-1) ?? null;
      row.annotation = revision?.status === 'rejected' ? null : revision;
      rows.push(row);
      bytes += row.bytes ?? 0;
      if (revision?.status === 'rejected') add('rejected-annotation', 'info', [row.id]);
      if (row.status !== 'available') {
        add('not-acquired', 'warning', [row.id], { status: row.status });
        continue;
      }
      let file;
      try {
        file = await library.file(item);
      } catch (error) {
        add(error.code === 'ENOENT' ? 'missing-file' : 'integrity-failed', 'error', [row.id]);
        row.sha256 = null;
        continue;
      }
      const extension = String(item.record.ext ?? row.format ?? extname(file.path).slice(1))
        .toLowerCase();
      const structure = await inspectFile(file.path, row.type, extension);
      if (structure === 'invalid') add('invalid-file', 'error', [row.id]);
      if (structure === 'unchecked') add('format-not-checked', 'info', [row.id]);
    }

    const duplicates = new Map();
    for (const row of rows.filter((r) => r.sha256)) {
      if (!duplicates.has(row.sha256)) duplicates.set(row.sha256, []);
      duplicates.get(row.sha256).push(row);
    }
    const groups = new Map();
    for (const row of rows) {
      const group = row.annotation?.group;
      if (!group) continue;
      if (!groups.has(key(group))) groups.set(key(group), []);
      groups.get(key(group)).push(row);
    }
    const disagreement = (items, field) =>
      new Set(items.map((r) => r.annotation?.fields[field]).filter(Boolean).map(key)).size > 1;
    for (const items of duplicates.values()) {
      if (items.length < 2) continue;
      const ids = items.map((r) => r.id);
      add('exact-duplicate', 'warning', ids);
      for (const field of new Set(items.flatMap((r) => Object.keys(r.annotation?.fields ?? {}))))
        if (disagreement(items, field))
          add('annotation-conflict', 'error', ids, { field, basis: 'identical-content' });
    }
    // Files of one observation or specimen should not carry different classes.
    for (const items of groups.values())
      for (const field of Object.values(classField))
        if (disagreement(items, field))
          add('annotation-conflict', 'error', items.map((r) => r.id), { field, basis: 'group' });

    const missing = { annotation: [], class: [], sourceUrl: [], creator: [], license: [] };
    const rights = {};
    const classes = new Map();
    for (const row of rows) {
      rights[row.rights] = (rights[row.rights] ?? 0) + 1;
      const original = records.get(row.id);
      const claimed = original.declaredProvenance ?? declared.get(original.id) ?? {};
      if (!row.annotation) missing.annotation.push(row.id);
      const field = classField[row.type];
      if (field) {
        const value = row.annotation?.fields[field];
        if (!value) missing.class.push(row.id);
        else {
          const classId = JSON.stringify([row.type, field, key(value)]);
          if (!classes.has(classId))
            classes.set(classId, { name: value, type: row.type, contents: new Set(), verified: new Set() });
          const entry = classes.get(classId);
          entry.contents.add(row.sha256 ?? row.id);
          if (row.annotation.status === 'verified') entry.verified.add(row.sha256 ?? row.id);
        }
      }
      if (row.source !== 'Local') {
        if (!row.provenance.sourceUrl) missing.sourceUrl.push(row.id);
        if (!row.provenance.creator && !row.provenance.authors) missing.creator.push(row.id);
        if (!row.license) missing.license.push(row.id);
      } else {
        // Local files are private by policy; origin is only known if a manifest declared it.
        if (!claimed.sourceUrl) missing.sourceUrl.push(row.id);
        if (!claimed.creator) missing.creator.push(row.id);
        if (!claimed.license) missing.license.push(row.id);
      }
    }
    for (const [field, ids] of Object.entries(missing))
      if (ids.length) add('missing-metadata', field === 'class' ? 'warning' : 'info', ids, { field });
    const pending = rows.filter((r) => r.rights === 'pending').map((r) => r.id);
    if (pending.length) add('rights-pending', 'warning', pending);

    const distribution = [...classes.values()]
      .map(({ name, type, contents, verified }) =>
        ({ name, type, count: contents.size, verified: verified.size }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    for (const type of Object.keys(classField)) {
      const counts = distribution.filter((c) => c.type === type).map((c) => c.count);
      if (counts.length === 1) add('single-class', 'info', [], { type });
      if (counts.length > 1 && Math.max(...counts) >= imbalanceRatio * Math.min(...counts))
        add('class-imbalance', 'warning', [], {
          type, largest: Math.max(...counts), smallest: Math.min(...counts), threshold: imbalanceRatio,
        });
    }
    if (!rows.length) add('empty-dataset', 'warning', []);

    const total = (severity) => findings.filter((f) => f.severity === severity).length;
    const errors = total('error');
    const warnings = total('warning');
    return {
      schemaVersion: 1,
      kind: 'ufd.dataset-quality',
      folder,
      generatedAt: new Date().toISOString(),
      summary: {
        files: rows.length, bytes, errors, warnings, infos: total('info'),
        verdict: errors ? 'blocked' : warnings ? 'review' : 'clean',
      },
      // Class names come from the dataset: consumers must treat them as untrusted text.
      classes: distribution,
      rights,
      findings,
    };
  }
  return { report };
}
