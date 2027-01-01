import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonical, digest } from '../src/provenance/schema.mjs';
import { provenanceLedger, verifyEnvelope } from '../src/provenance/ledger.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ufd-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const data = join(directory, 'data');
  const anchor = join(directory, 'private');
  const log = join(data, '.ufd-provenance');
  return { ledger: provenanceLedger(data, anchor), restart: () => provenanceLedger(data, anchor), data, anchor, log };
}

test('signs canonical manifests and independently anchors their history across restart', async (t) => {
  const { ledger, restart } = await fixture(t);
  const [first, second] = await Promise.all([ledger.append('rights', { scope: 'a' }),
    ledger.append('run', { model: 'b' })]);
  assert.equal(second.body.previous, digest(first));
  const signed = await restart().signedManifest({ model: 'b', a: 1 });
  assert.ok(verifyEnvelope(signed.manifest, signed.publicKey));
  const equivalent = structuredClone(signed.manifest);
  equivalent.body.value = { a: 1, model: 'b' };
  assert.ok(verifyEnvelope(equivalent, signed.publicKey));
  equivalent.body.value.model = 'c';
  assert.equal(verifyEnvelope(equivalent, signed.publicKey), false);
  const other = await fixture(t);
  assert.equal(verifyEnvelope(signed.manifest, (await other.ledger.snapshot()).publicKey), false);
  assert.deepEqual(await ledger.snapshot(), await restart().snapshot());
});

test('rejects modified entries, substituted entries and valid-prefix rollback', async (t) => {
  const { ledger, restart, log } = await fixture(t);
  await ledger.append('rights', { use: 'evaluate' });
  await ledger.append('run', { epoch: 1 });
  const firstPath = join(log, '000000000001.json');
  const secondPath = join(log, '000000000002.json');
  const first = await readFile(firstPath, 'utf8');
  const modified = JSON.parse(first);
  modified.body.value.use = 'publish-model';
  await writeFile(firstPath, canonical(modified) + '\n');
  await assert.rejects(restart().snapshot(), /authentication failed/);
  const second = await readFile(secondPath, 'utf8');
  await writeFile(firstPath, second);
  await assert.rejects(restart().snapshot(), /authentication failed/);
  await writeFile(firstPath, first);
  await rm(secondPath);
  await assert.rejects(restart().snapshot(), /anchored provenance entry is missing/);
  await writeFile(join(log, 'entry.pending'), first);
  await assert.rejects(restart().snapshot(), /anchored provenance entry is missing/);
  await writeFile(join(log, 'entry.pending'), second);
  assert.equal((await restart().snapshot()).anchor.sequence, 2);
  await rename(firstPath, join(log, '000000000003.json'));
  await assert.rejects(restart().snapshot(), /missing or substituted/);
});

test('concurrent vault initialization keeps one identity and a complete anchor', async (t) => {
  const { restart, data, anchor } = await fixture(t);
  const writers = Array.from({ length: 6 }, restart);
  const stamps = await Promise.all(writers.map((ledger) => ledger.signedManifest({ fixture: true })));
  assert.equal(new Set(stamps.map((stamp) => stamp.publicKey)).size, 1);
  await Promise.all(writers.map((ledger, index) => ledger.append('fixture', { index })));
  const reopened = await restart().snapshot();
  assert.equal(reopened.anchor.sequence, writers.length);
  assert.equal(new Set(reopened.entries.map(({ body }) => body.value.index)).size, writers.length);
  assert.ok(stamps.every(({ manifest }) => verifyEnvelope(manifest, reopened.publicKey)));
  const script = 'import { provenanceLedger } from ' + JSON.stringify(new URL('../src/provenance/ledger.mjs', import.meta.url).href) +
    '; const [data, trust] = process.argv.slice(1); console.log(JSON.stringify(await provenanceLedger(data, trust).signedManifest({ reopened: true })));';
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, data, anchor]);
  const independent = JSON.parse(stdout);
  assert.equal(independent.publicKey, reopened.publicKey);
  assert.equal(verifyEnvelope(independent.manifest, reopened.publicKey), true);
});

test('E004-01 a warm history cache cannot authorize a new signature after an earlier entry changes', async (t) => {
  const { ledger, log } = await fixture(t);
  await ledger.append('rights', { use: 'train' });
  await ledger.append('training-state', { status: 'complete' });
  const first = join(log, '000000000001.json');
  const forged = JSON.parse(await readFile(first, 'utf8'));
  forged.body.value.use = 'redistribute';
  await writeFile(first, canonical(forged) + '\n');
  await assert.rejects(ledger.append('training-state', { status: 'complete' }), /authentication failed/);
});
