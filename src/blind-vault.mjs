import { open } from 'node:fs/promises';
import { check, sha } from './dataset-library.mjs';
import { samplePng } from './png-sampling.mjs';
import { classificationMetrics } from './blind-metrics.mjs';

const digest = /^[a-f0-9]{64}$/;
const neutral = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const slot = (folder) => 'folder:' + folder.toLowerCase();
const finalRows = (plan) => plan.rows.filter((row) => row.partition === 'test');
const stable = (keys) => [...keys].sort((a, b) => a.blindId.localeCompare(b.blindId));

export function blindSeal(plan, keys) {
  const rows = finalRows(plan).map((row) => [row.id, row.origin, row.sha256, row.type, row.format,
    row.rights, row.license, row.annotation, row.bytes]);
  return sha(JSON.stringify(['ufd-reference-v1', plan.id, plan.version, plan.lockedAt, rows, stable(keys)]));
}

// The benchmark receives only opaque identities. Reference rows stay in the vault.
export async function protectedEvaluationSets(library) {
  const state = await library.state();
  const result = [];
  for (const plan of Object.values(state.splits).filter((entry) => entry.lockedAt)) {
    const keys = state.answerKeys?.[plan.id];
    if (!Array.isArray(keys)) continue;
    const digest = blindSeal(plan, keys);
    check(!plan.blindSeal || digest === plan.blindSeal, 'A locked final-test reference has changed');
    result.push({ id: plan.id, version: plan.version, digest });
  }
  return result;
}

export function isSealedDigest(state, value) {
  return typeof value === 'string' && Object.values(state.splits).some((plan) =>
    plan.lockedAt && plan.rows.some((row) => row.partition === 'test' && row.sha256 === value));
}

export async function readBlindFile(library, row) {
  const file = await library.verifySnapshot(row);
  check(file.bytes === row.bytes, 'Stored test file size differs from its locked snapshot');
  const handle = await open(file.path, 'r');
  const raw = Buffer.alloc(file.bytes);
  try {
    const stat = await handle.stat();
    const { bytesRead } = await handle.read(raw, 0, raw.length, 0);
    check(stat.isFile() && stat.size === file.bytes && bytesRead === file.bytes && sha(raw) === file.digest,
      'Stored test file changed after verification');
    return raw;
  } finally { await handle.close(); }
}

export function referenceVault(library, rights) {
  function inspect(state, folder, model) {
    const plan = state.splits[slot(folder)];
    check(plan?.lockedAt, 'Blind evaluation requires a locked final test');
    check(model.splitId === plan.id && model.datasetVersion === plan.version,
      'The model was not trained on this locked dataset version');
    const rows = finalRows(plan);
    const keys = state.answerKeys?.[plan.id];
    check(rows.length > 0 && rows.length <= 1000 && Array.isArray(keys) && keys.length === rows.length,
      'Locked reference index is missing or incomplete');
    const keyset = new Set();
    const expectedIds = new Set();
    const byId = new Map(rows.map((row) => [row.id, row]));
    const examples = [];
    for (const key of stable(keys)) {
      const row = byId.get(key.itemId);
      check(row && neutral.test(key.blindId) && !keyset.has(key.blindId) && !expectedIds.has(key.itemId) &&
        digest.test(key.digest) && key.digest === row.sha256, 'Locked reference index has changed');
      keyset.add(key.blindId);
      expectedIds.add(key.itemId);
      const expected = key.expected;
      const history = state.annotations[row.id]?.find((revision) => revision.version === expected?.version);
      check(expected?.status === 'verified' && JSON.stringify(expected) === JSON.stringify(row.annotation) &&
        JSON.stringify(expected) === JSON.stringify(history), 'Locked reference has changed or is not human verified');
      const target = model.classes.indexOf(expected.fields.class);
      check(target >= 0, 'Model classes do not cover the locked references');
      const formats = model.vision ? ['png', 'jpg', 'jpeg', 'webp'] : ['png'];
      const limit = (model.vision ? 20 : 2) * 1024 ** 2;
      check(row.type === 'image' && formats.includes(row.format) && Number.isSafeInteger(row.bytes) &&
        row.bytes > 0 && row.bytes <= limit, 'Locked test contains unsupported inputs for this engine');
      examples.push({ id: key.blindId, row, target });
    }
    const referenceSha256 = blindSeal(plan, keys);
    check(!plan.blindSeal || plan.blindSeal === referenceSha256, 'Locked reference fingerprint has changed');
    return { plan, examples, referenceSha256 };
  }

  async function authorize(folder, model) {
    folder = await library.canonical(folder);
    let result = inspect(await library.state(), folder, model);
    if (!result.plan.blindSeal) {
      // Legacy locks already pin a revision in their answer key and its annotation history.
      // Pin their checked contents before allowing the first final evaluation.
      result = await library.update((state) => {
        const checked = inspect(state, folder, model);
        checked.plan.blindSeal = checked.referenceSha256;
        return checked;
      });
    }
    const { plan, examples, referenceSha256 } = result;
    await rights?.requireRows(folder, examples.map(({ row }) => row), 'evaluate');
    await rights?.requireRows(folder, examples.map(({ row }) => row), 'retain');
    return {
      folder, splitId: plan.id, datasetVersion: plan.version, referenceSha256, count: examples.length,
      async *inputs() {
        for (const { id, row } of examples) {
          await rights?.requireRows(folder, [row], 'evaluate');
          const raw = await readBlindFile(library, row);
          if (model.vision) {
            yield { id, bytes: raw.toString('base64') };
            continue;
          }
          const sample = samplePng(raw, 12, 12);
          check(sample, 'Locked test contains unsupported PNG encoding or dimensions');
          yield { id, pixels: Array.from(sample.pixels) };
        }
      },
      finish(predictions) {
        check(predictions.size === examples.length, 'Inference returned an incomplete result');
        const pairs = examples.map(({ id, target }) => {
          const prediction = predictions.get(id);
          check(prediction && ((prediction.index === null && Number.isFinite(model.blindThreshold)) ||
            (Number.isInteger(prediction.index) && prediction.index >= 0 && prediction.index < model.classes.length)) &&
            Number.isSafeInteger(prediction.elapsedNs) &&
            prediction.elapsedNs >= 0, 'Invalid prediction from the inference process');
          return { target, ...prediction };
        });
        return classificationMetrics(model.classes, pairs, {
          abstention: Number.isFinite(model.blindThreshold), criticalConfusion: model.config?.criticalConfusion,
        });
      },
    };
  }
  return { authorize };
}
