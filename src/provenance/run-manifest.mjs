import { readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { check } from '../dataset-library.mjs';
import { compare, digest } from './schema.mjs';

export function datasetBinding(source, rows) {
  const partitions = ['train', 'validation'].map((partition) => {
    const inputs = rows.filter((row) => row.partition === partition)
      .map((row) => [row.id, row.sha256, row.type, row.format, row.bytes, row.annotation ?? null])
      .sort((a, b) => compare(a[0], b[0]));
    return { partition, count: inputs.length, sha256: digest(inputs) };
  });
  const binding = { schemaVersion: 1, kind: 'locked-split', splitId: source.splitId,
    datasetVersion: source.datasetVersion, partitions };
  return { ...binding, sha256: digest(binding) };
}

export function trainingHistory(ledger, publish) {
  if (!ledger) return null;

  const receipts = (snapshot = ledger.current()) => (snapshot?.entries ?? [])
    .filter(({ body }) => body.kind === 'training-state');
  function latest(id) {
    return receipts().findLast(({ body }) => body.value.runId === id);
  }
  async function save(path, run) {
    const pending = join(path, 'run.pending.json');
    await publish(pending, run);
    await ledger.append('training-state', { runId: run.id, sha256: digest(run), status: run.status,
      ...(run.provenance ? { bindingSha256: run.provenance.dataset.sha256 } : {}),
      ...(run.checkpoint ? { checkpoint: run.checkpoint } : {}),
      ...(run.artifact ? { artifact: run.artifact } : {}) },
    { interim: ['running', 'cancelling'].includes(run.status) });
    await promote(pending, join(path, 'run.json'));
  }
  async function promote(from, to) {
    try { await rename(from, to); }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await publish(to, JSON.parse(await readFile(from, 'utf8')));
      await unlink(from);
    }
  }
  async function load(path, id, read) {
    if (!ledger.current()) await ledger.snapshot();
    const entry = latest(id);
    const installed = join(path, 'run.json');
    if (!entry) {
      const legacy = await read(installed);
      check(!legacy.provenance, 'The authenticated history for this training run is missing');
      return legacy;
    }
    try {
      const run = await read(installed);
      if (digest(run) === entry.body.value.sha256) return run;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const pending = join(path, 'run.pending.json');
    let recovery;
    try { recovery = await read(pending); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    check(recovery && digest(recovery) === entry.body.value.sha256,
      'Training history authentication failed for this run');
    await promote(pending, installed);
    return recovery;
  }
  async function ids() {
    if (!ledger.current()) await ledger.snapshot();
    return new Set(receipts().map(({ body }) => body.value.runId));
  }
  async function verifiedReceipt(run) {
    const snapshot = await ledger.snapshot({ full: true });
    const found = receipts(snapshot).findLast(({ body }) => body.value.runId === run.id);
    if (!found) {
      check(!run.provenance, 'The authenticated history for this training run is missing');
      return null;
    }
    check(found.body.value.sha256 === digest(run), 'Training history authentication failed for this run');
    return { sha256: digest(found), sequence: found.body.sequence };
  }
  return { save, load, ids, verifiedReceipt };
}
