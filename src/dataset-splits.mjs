import { blindSeal, isSealedDigest } from './blind-vault.mjs';
import { randomUUID } from 'node:crypto';
import { check, sha } from './dataset-library.mjs';
import { fingerprint, pngBands, similar } from './dataset-similarity.mjs';

const partitions = ['train', 'validation', 'test'];
const algorithm = 'grouped-v1';
const slot = (folder) => 'folder:' + folder.toLowerCase();
const counts = (rows) => Object.fromEntries(
  partitions.map((part) => [part, rows.filter((row) => row.partition === part).length]),
);

function groupKeys(row) {
  const { provenance, annotation, sha256, source } = row;
  const keys = ['sha:' + sha256];
  if (annotation?.group) keys.push('review:' + annotation.group.toLowerCase());
  for (const [kind, value] of [
    ['observation', provenance.observationId ?? provenance.occurrenceId],
    ['specimen', provenance.specimenId],
  ]) if (value !== undefined && value !== null && value !== '')
    keys.push(JSON.stringify([source, kind, value]));
  return keys;
}

function connected(rows) {
  const parents = rows.map((_, index) => index);
  function root(index) {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }
  function merge(a, b) {
    const x = root(a);
    const y = root(b);
    if (x !== y) parents[Math.max(x, y)] = Math.min(x, y);
  }
  const anchors = new Map();
  const images = new Map();
  const indexedImages = new Set();
  const texts = [];
  for (const [i, row] of rows.entries()) {
    for (const key of groupKeys(row)) {
      if (anchors.has(key)) merge(i, anchors.get(key));
      else anchors.set(key, i);
    }
    if (row.fingerprint?.kind === 'png' && !indexedImages.has(row.sha256)) {
      indexedImages.add(row.sha256);
      const bands = pngBands(row.fingerprint.bits);
      const candidates = new Set();
      for (const band of bands) {
        if (!images.has(band)) images.set(band, []);
        const matches = images.get(band);
        for (const index of matches) candidates.add(index);
        matches.push(i);
      }
      for (const candidate of candidates)
        if (root(i) !== root(candidate) && similar(row.fingerprint, rows[candidate].fingerprint)) merge(i, candidate);
    } else if (row.fingerprint?.kind === 'text') {
      for (const candidate of texts)
        if (root(i) !== root(candidate) && similar(row.fingerprint, rows[candidate].fingerprint)) merge(i, candidate);
      texts.push(i);
    }
  }
  const groups = new Map();
  for (const [i, row] of rows.entries()) {
    const key = root(i);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()];
}

function allocate(rows, options) {
  const { seed, mode, ratios, assignments } = options;
  const groups = connected(rows).map((members) => {
    const id = sha(JSON.stringify(members.map((row) => row.id)));
    const reserved = new Set(members.map((row) => assignments[row.id]).filter(Boolean));
    check(reserved.size <= 1, 'Related files were reserved for different partitions');
    check(mode !== 'manual' || reserved.size === 1, 'Assign at least one member of every group');
    return { id, members, partition: [...reserved][0] };
  });
  const order = (a, b) => b.members.length - a.members.length ||
    sha(seed + a.id).localeCompare(sha(seed + b.id));
  const assigned = Object.fromEntries(partitions.map((p) => [p, 0]));
  for (const group of groups) if (group.partition) assigned[group.partition] += group.members.length;
  for (const group of groups.filter((g) => !g.partition).sort(order)) {
    const wanted = (p) => rows.length * ratios[p] / 100 - assigned[p];
    group.partition = partitions.filter((p) => ratios[p] > 0)
      .sort((a, b) => wanted(b) - wanted(a))[0];
    assigned[group.partition] += group.members.length;
  }
  return groups.flatMap(({ id, members, partition }) => members.map(({ fingerprint, ...row }) =>
    ({ ...row, partition, groupId: id, groupKeys: groupKeys(row) })));
}

function optionsFor(input) {
  const { seed = 'ufd-v1', mode = 'automatic', ratios = { train: 80, validation: 10, test: 10 },
    assignments = {} } = input;
  check(typeof seed === 'string' && seed.trim() && seed.length <= 100 &&
    ['automatic', 'manual', 'mixed'].includes(mode), 'Invalid seed or split mode');
  check(ratios && typeof ratios === 'object' && partitions.every((p) =>
    Number.isInteger(ratios[p]) && ratios[p] >= 0 && ratios[p] <= 100) &&
    partitions.reduce((total, p) => total + ratios[p], 0) === 100, 'Split ratios must sum to 100');
  check(assignments && typeof assignments === 'object' && !Array.isArray(assignments) &&
    Object.keys(assignments).length <= 12000 &&
    Object.entries(assignments).every(([id, part]) => /^[a-f0-9]{64}$/.test(id) &&
      partitions.includes(part) && ratios[part] > 0) &&
    (mode !== 'automatic' || !Object.keys(assignments).length), 'Invalid partition reservations');
  return {
    seed: seed.trim(), mode, ratios: Object.fromEntries(partitions.map((p) => [p, ratios[p]])),
    assignments: Object.fromEntries(Object.entries(assignments).sort()),
  };
}

function versionOf(rows) {
  return sha(JSON.stringify(rows.map((row) => [row.id, row.sha256, row.license, row.rights,
    row.annotation?.version ?? 0, groupKeys(row)])));
}

function view(plan) {
  if (!plan) return null;
  return {
    id: plan.id, version: plan.version, algorithm, mode: plan.mode, seed: plan.seed,
    ratios: plan.ratios, counts: counts(plan.rows), excluded: plan.excluded,
    reviewedMatchCoverage: plan.reviewedMatchCoverage, lockedAt: plan.lockedAt,
    assignments: plan.rows.filter((row) => !plan.lockedAt || row.partition !== 'test')
      .map(({ id, partition, groupId }) => ({ id, partition, groupId })),
  };
}

export function splitService(library, rights) {
  async function candidates(state, folder) {
    const candidates = [];
    let excluded = 0;
    for (const item of await library.members(state, folder)) {
      const row = library.describe(item);
      row.annotation = library.revisions(state, item).at(-1) ?? null;
      if (row.status !== 'available' || row.rights === 'pending' ||
          row.annotation?.status === 'rejected' || row.type === 'model') {
        excluded++;
        continue;
      }
      candidates.push({ item, row });
    }
    const maximum = candidates.every(({ row }) => row.type === 'image') ? 12000 : 1000;
    check(candidates.length > 0 && candidates.length <= maximum,
      'Split preparation requires 1 to ' + maximum + ' eligible files for these data types');
    return { candidates, excluded };
  }
  async function get(folder) {
    folder = await library.canonical(folder);
    return view((await library.state()).splits[slot(folder)]);
  }
  async function prepare(input) {
    const folder = await library.canonical(input.folder);
    const options = optionsFor(input);
    return library.update(async (state) => {
      check(!state.splits[slot(folder)]?.lockedAt, 'Final test is locked for this dataset');
      const { candidates: list, excluded } = await candidates(state, folder);
      check(!list.some(({ row }) => row.rights === 'private-use-only') || input.privateUse === true,
        'Confirm that private files will stay in local use');
      const rows = [];
      for (const { item, row } of list) {
        const file = await library.file(item);
        rows.push({ ...row, fingerprint: await fingerprint(row, file) });
      }
      const eligible = new Set(rows.map((row) => row.id));
      check(Object.keys(options.assignments).every((id) => eligible.has(id)),
        'Reservation refers to a missing or ineligible file');
      const version = versionOf(rows);
      const plan = {
        ...options, version, excluded,
        reviewedMatchCoverage: rows.filter((row) => row.fingerprint).length,
        rows: allocate(rows, options),
      };
      plan.id = sha(JSON.stringify([algorithm, slot(folder), version, options, plan.rows.map(({ id, partition }) => [id, partition])]));
      state.splits[slot(folder)] = plan;
      return view(plan);
    });
  }
  async function lock(input) {
    const folder = await library.canonical(input.folder);
    check(input.reviewed === true, 'Review potential duplicates and groups before locking');
    return library.update(async (state) => {
      const plan = state.splits[slot(folder)];
      check(plan && plan.id === input.id && !plan.lockedAt, 'Split changed or is already locked');
      const { candidates: list } = await candidates(state, folder);
      check(versionOf(list.map(({ row }) => row)) === plan.version,
        'Dataset changed after preparation. Regenerate its split');
      for (const { item } of list) await library.file(item);
      const final = plan.rows.filter((row) => row.partition === 'test');
      const visible = plan.rows.filter((row) => row.partition !== 'test');
      check(final.length > 0 && visible.some((row) => row.partition === 'train'),
        'Locking requires at least one training group and one final test group');
      const testKeys = new Set(final.flatMap((row) => row.groupKeys));
      const trainingKeys = new Set(visible.flatMap((row) => row.groupKeys));
      for (const other of Object.values(state.splits)) {
        if (!other.lockedAt) continue;
        const overlap = other.rows.some((row) => row.groupKeys.some((key) =>
          row.partition === 'test' ? trainingKeys.has(key) : testKeys.has(key)));
        check(!overlap, 'This split overlaps a locked test in another dataset');
      }
      plan.lockedAt = new Date().toISOString();
      state.answerKeys ??= {};
      state.answerKeys[plan.id] = final
        .map((row) => ({
          blindId: randomUUID(), itemId: row.id, digest: row.sha256,
          expected: row.annotation?.status === 'verified' ? row.annotation : null,
        }))
        .sort((a, b) => a.blindId.localeCompare(b.blindId));
      plan.blindSeal = blindSeal(plan, state.answerKeys[plan.id]);
      return view(plan);
    });
  }
  async function exportPartition(folder, partition, distribution = false) {
    folder = await library.canonical(folder);
    check(['train', 'validation'].includes(partition), 'Final test data is not available for training export');
    const state = await library.state();
    const plan = state.splits[slot(folder)];
    check(plan?.lockedAt, 'Lock the split before exporting training data');
    const records = [];
    const policyState = rights ? await rights.open(state, true) : state;
    for (const row of plan.rows.filter((r) => r.partition === partition)) {
      check(!isSealedDigest(state, row.sha256), 'Final test bytes are not available in training exports');
      const decision = rights?.enforce(policyState, folder, row, distribution ? 'redistribute' :
        partition === 'train' ? 'train' : 'validate', { attribution: distribution && Boolean(row.provenance?.creator ?? row.provenance?.authors) });
      const file = await library.verifySnapshot(row);
      check(file.digest === row.sha256, 'Prepared file has changed');
      records.push({
        id: row.id, sha256: row.sha256, type: row.type, format: row.format, rights: row.rights,
        license: row.license, annotation: row.annotation?.status === 'verified' ? row.annotation : null,
        ...(distribution ? { provenance: row.provenance, obligations: decision?.obligations ?? [] }
          : { storagePath: file.path }),
      });
    }
    return { schemaVersion: 1, id: plan.id, version: plan.version, partition, seed: plan.seed, records };
  }
  async function trainingSelection(folder, adapter = { formats: ['png'], maxBytes: 2 * 1024 ** 2 }) {
    folder = await library.canonical(folder);
    const plan = (await library.state()).splits[slot(folder)];
    check(plan?.lockedAt, 'Lock the dataset split before selecting training data');
    // The adapter receives only the class counts and leaf samples of these two partitions.
    const eligible = [];
    let excluded = 0;
    const exclusions = { format: 0, bytes: 0, annotation: 0 };
    const textCounts = { train: 0, validation: 0 };
    for (const row of plan.rows) {
      if (row.partition !== 'train' && row.partition !== 'validation') continue;
      const category = row.annotation?.status === 'verified' && row.annotation.fields.class;
      const compatible = adapter.language
        ? adapter.inputTypes.includes(row.type) && (row.type !== 'structured' || ['json', 'jsonl'].includes(row.format))
        : row.type === 'image' && adapter.formats.includes(row.format);
      const reason = !compatible ? 'format' :
        row.bytes > adapter.maxBytes ? 'bytes' : !adapter.language && !category ? 'annotation' : null;
      if (reason) { excluded++; exclusions[reason]++; continue; }
      eligible.push({ row, category });
      textCounts[row.partition]++;
    }
    const classes = new Map();
    const coverage = new Map();
    for (const { row, category } of eligible) {
      if (adapter.language) break;
      if (!classes.has(category)) classes.set(category, { name: category, train: 0, validation: 0 });
      classes.get(category)[row.partition]++;
      if (!coverage.has(category)) coverage.set(category, { train: new Set(), validation: new Set(), bytes: 0 });
      const summary = coverage.get(category);
      summary[row.partition].add(row.groupId ?? row.id);
      summary.bytes += row.bytes;
    }
    return {
      folder, splitId: plan.id, datasetVersion: plan.version, excluded,
      ...(adapter.language ? { textCounts } : {}),
      diagnostics: { exclusions, classes: [...coverage].map(([name, value]) => ({ name,
        trainGroups: value.train.size, validationGroups: value.validation.size, inputBytes: value.bytes })) },
      classes: [...classes.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      rows(names) {
        const selected = new Set(names);
        return eligible.filter(({ category }) => adapter.language || selected.has(category)).map(({ row }) => row);
      },
      async *samples(names, signal, onlyPartition) {
        const selected = new Set(names);
        const origins = new Map();
        let currentState, heldOut;
        for (const { row, category } of eligible) {
          if (signal?.aborted) return;
          if ((!adapter.language && !selected.has(category)) || (onlyPartition && row.partition !== onlyPartition)) continue;
          const current = await library.state();
          if (currentState !== current) {
            if (currentState) origins.clear();
            currentState = current;
            heldOut = new Set(Object.values(current.splits).filter((candidate) => candidate.lockedAt)
              .flatMap((candidate) => candidate.rows.filter((item) => item.partition === 'test').map((item) => item.sha256)));
          }
          check(!heldOut.has(row.sha256), 'Final test bytes are not available to training');
          if (rights) rights.enforce(await rights.open(current), folder, row, row.partition === 'train' ? 'train' : 'validate');
          const file = await library.verifySnapshot(row, origins);
          yield { file, id: row.id, category, partition: row.partition, format: row.format };
        }
      },
    };
  }
  async function blindIndex(folder) {
    folder = await library.canonical(folder);
    const state = await library.state();
    const plan = state.splits[slot(folder)];
    check(plan?.lockedAt, 'Final test is not locked');
    return {
      schemaVersion: 1, id: plan.id, lockedAt: plan.lockedAt,
      inputs: state.answerKeys[plan.id].map((entry) => ({ name: entry.blindId })),
    };
  }
  return { get, prepare, lock, exportPartition, blindIndex, trainingSelection };
}
