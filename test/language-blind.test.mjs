import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { sha } from '../src/dataset-library.mjs';
import { blindSeal } from '../src/blind-vault.mjs';
import { authorizeLanguageTest } from '../src/language-blind-vault.mjs';
import { evaluationDigest } from '../src/blind-evaluation.mjs';
import { languageProtocol } from '../src/language-blind.mjs';
import { comparisonReport, comparisonCsv } from '../src/benchmark-report.mjs';

const folder = 'Text';
const splitId = '1'.repeat(64);
const version = '2'.repeat(64);
async function fixture(content) {
  const path = join(await mkdtemp(join(tmpdir(), 'ufd-locked-text-')), 'sealed.jsonl');
  const raw = Buffer.from(content);
  await writeFile(path, raw);
  const row = { id: 'fixture', sha256: sha(raw), bytes: raw.length, partition: 'test', type: 'structured', format: 'jsonl' };
  const key = { blindId: '86428fcd-c4a0-4d48-b04a-ff0772f2e99b', itemId: row.id, digest: row.sha256 };
  const plan = { id: splitId, version, lockedAt: '2027-01-01', rows: [row] };
  const keys = [key];
  plan.blindSeal = blindSeal(plan, keys);
  const library = {
    canonical: async () => folder,
    state: async () => ({ splits: { 'folder:text': plan }, answerKeys: { [splitId]: keys } }),
    verifySnapshot: async () => ({ path, bytes: row.bytes, digest: row.sha256 }),
  };
  return { plan, key, path, lock: () => authorizeLanguageTest(library, folder, { splitId, datasetVersion: version }) };
}

test('locked text vault strips answers, scores exact outputs and rejects corruption', async () => {
  const content = '{"question":"Give a flower name","answer":"Églantine"}\n{"question":"Give a city name","answer":"Lyon"}\n';
  const f = await fixture(content);
  const session = await f.lock();
  const inputs = await Array.fromAsync(session.inputs());
  assert.equal(inputs.length, 2);
  assert.ok(inputs.every((item) => Object.keys(item).join(',') === 'id,prompt' && /^[a-f0-9]{64}$/.test(item.id)));
  assert.doesNotMatch(JSON.stringify(inputs), /Églantine|Lyon|sealed.jsonl/);
  const evidence = session.finish(new Map(inputs.map((x, n) => [x.id, {
    output: n ? 'Marseille' : '  E\u0301glantine\nfollow-up', elapsedNs: (n + 1) * 1e6,
  }])));
  assert.equal(evidence.correct, 1);
  assert.equal(evidence.accuracy, 0.5);
  assert.equal(evidence.inferenceMs.mean, 1.5);
  assert.doesNotMatch(JSON.stringify(evidence), /Églantine|Marseille|Lyon/);
  await writeFile(f.path, Buffer.alloc(Buffer.byteLength(content), 1));
  await assert.rejects(f.lock(), /changed/);
  f.key.blindId = 'a6428fcd-c4a0-4d48-b04a-ff0772f2e99b';
  await assert.rejects(f.lock(), /fingerprint changed/);
  const leaky = await fixture('{"question":"Answer Lyon.","answer":"Lyon"}\n');
  await assert.rejects(leaky.lock(), /neutral prompts/);
});

test('text reports verify counts and export aggregate-only JSON and CSV', async () => {
  const f = await fixture('{"question":"Name a city","answer":"Lyon"}\n');
  const session = await f.lock();
  const [item] = await Array.fromAsync(session.inputs());
  const protocol = { ...languageProtocol, splitId, datasetVersion: version, referenceSha256: session.referenceSha256 };
  const runs = [1, 2].map((number) => {
    const run = {
      id: String(number), status: 'complete', finishedAt: '2027-01-01', total: 1, completed: 1,
      protocol, comparisonId: sha(JSON.stringify(protocol)), model: { id: String(number), sha256: String(number).repeat(64) },
      metrics: session.finish(new Map([[item.id, { output: number === 1 ? 'Lyon' : '', elapsedNs: 23 }]])),
      measurements: { peakRssBytes: 400 * 1024 ** 2 },
    };
    return { ...run, resultSha256: evaluationDigest(run) };
  });
  const report = comparisonReport(runs);
  assert.equal(report.results[0].summary.correct.value, 1);
  assert.equal(report.results[1].summary.accuracy.value, 0);
  assert.equal(report.results[0].summary.peakRssBytes.value, 400 * 1024 ** 2);
  assert.match(comparisonCsv(report), /peakRssBytes/);
  assert.doesNotMatch(JSON.stringify(report) + comparisonCsv(report), /Name a city|Lyon|confusionMatrix/);
  runs[0].metrics.count = 2;
  assert.throws(() => comparisonReport(runs), /fingerprint has changed/);
});
