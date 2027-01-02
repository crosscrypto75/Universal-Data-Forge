import { check, sha } from './dataset-library.mjs';
import { blindSeal, readBlindFile } from './blind-vault.mjs';
import { accuracyMetrics } from './blind-metrics.mjs';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const neutral = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const normalize = (text) => text.normalize('NFC').trim();

function parseCases(bytes, fileId) {
  try {
    return utf8.decode(bytes).split(/\r?\n/).filter((line) => line.trim()).map((line, index) => {
      const row = JSON.parse(line);
      check(row && Object.keys(row).length === 2 && typeof row.question === 'string' &&
        typeof row.answer === 'string', 'Invalid exact-match fields');
      const question = normalize(row.question);
      const target = normalize(row.answer);
      check(question && target && Buffer.byteLength(question) <= 1023 &&
        Buffer.byteLength(target) <= 128 && !/[\r\n]/.test(target) &&
        !question.toLowerCase().includes(target.toLowerCase()), 'Invalid or revealing exact-match prompt');
      return { id: sha(JSON.stringify([fileId, index])), prompt: question + '\n', target };
    });
  } catch {
    // Never include JSON excerpts or the underlying exception in history.
    check(false, 'Locked text cases must be UTF-8 JSONL question/answer pairs with neutral prompts');
  }
}

export async function authorizeLanguageTest(library, inputFolder, run, rights) {
  const folder = await library.canonical(inputFolder);
  const state = await library.state();
  const plan = state.splits['folder:' + folder.toLowerCase()];
  check(plan?.lockedAt && plan.id === run.splitId && plan.version === run.datasetVersion,
    'Text evaluation requires the same locked dataset version used for training');
  const rows = plan.rows.filter(({ partition }) => partition === 'test');
  const keys = state.answerKeys?.[plan.id];
  check(rows.length > 0 && rows.length <= 64 && Array.isArray(keys) && keys.length === rows.length &&
    plan.blindSeal && blindSeal(plan, keys) === plan.blindSeal, 'Locked text reference fingerprint changed');
  await rights?.requireRows(folder, rows, 'evaluate');
  await rights?.requireRows(folder, rows, 'retain');
  const byId = new Map(rows.map((row) => [row.id, row]));
  const cases = [];
  const seen = new Set();
  for (const key of [...keys].sort((a, b) => a.blindId.localeCompare(b.blindId))) {
    const row = byId.get(key.itemId);
    check(row && row.sha256 === key.digest && neutral.test(key.blindId) && !seen.has(key.blindId) &&
      row.type === 'structured' && row.format === 'jsonl' && Number.isSafeInteger(row.bytes) &&
      row.bytes > 0 && row.bytes <= 64 * 1024, 'Locked test contains an unsupported text case');
    seen.add(key.blindId);
    byId.delete(key.itemId);
    await rights?.requireRows(folder, [row], 'evaluate');
    const parsed = parseCases(await readBlindFile(library, row), key.blindId);
    check(parsed.length && cases.length + parsed.length <= 64, 'Use between 1 and 64 locked text cases');
    cases.push(...parsed);
  }
  return {
    folder, splitId: plan.id, datasetVersion: plan.version, referenceSha256: plan.blindSeal, count: cases.length,
    async *inputs() { for (const { id, prompt } of cases) yield { id, prompt }; },
    finish(predictions) {
      check(predictions.size === cases.length, 'Restricted text worker returned an incomplete result');
      let correct = 0;
      const timings = cases.map(({ id, target }) => {
        const prediction = predictions.get(id);
        check(prediction && typeof prediction.output === 'string' &&
          Number.isSafeInteger(prediction.elapsedNs) && prediction.elapsedNs >= 0, 'Invalid restricted text prediction');
        correct += Number(normalize(prediction.output.split(/\r?\n/, 1)[0]) === target);
        return prediction.elapsedNs;
      });
      return { kind: 'text-exact-match', ...accuracyMetrics(correct, timings), limitations: { smallSample: cases.length < 30 } };
    },
  };
}
