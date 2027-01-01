import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { check } from './dataset-library.mjs';

const MiB = 1024 ** 2;
const files = Object.freeze({ 'config.json': 64 * 1024, 'tokenizer.json': 4 * MiB, 'model.safetensors': 24 * MiB });
const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function safeFile(path, limit) {
  const stat = await lstat(path);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= limit, 'Invalid local language model file');
  return stat.size;
}

export function languageModels(dataDir) {
  const root = process.env.UFD_LANGUAGE_MODELS_DIR || resolve(dataDir, '.ufd-language-bases');
  async function model(id, verify = false) {
    check(typeof id === 'string' && idPattern.test(id), 'Select a registered language base model');
    const path = join(root, id);
    for (const directory of [root, path]) {
      const stat = await lstat(directory);
      check(stat.isDirectory() && !stat.isSymbolicLink(), 'Invalid local language model directory');
    }
    const info = join(path, 'ufd-model.json');
    await safeFile(info, 8192);
    const manifest = JSON.parse(await readFile(info, 'utf8'));
    check(typeof manifest.license === 'string' && /^[A-Za-z0-9.+-]{1,48}$/.test(manifest.license) &&
      typeof manifest.revision === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(manifest.revision),
    'A local language model requires a license and revision');
    const reference = manifest.reference ?? null;
    check(reference === null || /^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/tree\/[a-f0-9]{40}$/.test(reference),
      'Use a pinned Hugging Face reference for provenance');
    const fingerprints = {};
    let bytes = 0;
    for (const [name, limit] of Object.entries(files)) {
      const file = join(path, name);
      bytes += await safeFile(file, limit);
      const digest = manifest.sha256?.[name];
      check(typeof digest === 'string' && hashPattern.test(digest), 'Missing language base fingerprint');
      if (verify || name === 'config.json') check(hash(await readFile(file)) === digest, 'Language base fingerprint changed');
      fingerprints[name] = digest;
    }
    const config = JSON.parse(await readFile(join(path, 'config.json'), 'utf8'));
    const integer = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
    const { vocab_size: vocab, n_positions: positions, n_embd: width, n_layer: layers, n_head: heads,
      n_inner: inner = null } = config;
    check(config.model_type === 'gpt2' && !config.auto_map && integer(vocab, 16, 8192) && integer(positions, 32, 1024) &&
      integer(width, 16, 256) && integer(layers, 1, 6) && integer(heads, 1, 16) && width % heads === 0 &&
      (inner === null || integer(inner, 16, 1024)), 'Unsupported bounded GPT-2 architecture');
    const middle = inner ?? 4 * width;
    const parameters = (vocab + positions) * width + layers * (4 * width ** 2 + 2 * width * middle + 9 * width + middle) + 2 * width;
    check(parameters <= 6_000_000, 'Language base exceeds six million parameters');
    const item = { id, license: manifest.license, revision: manifest.revision, reference, fingerprints,
      sha256: hash(JSON.stringify(fingerprints)), architecture: 'gpt2', parameters, maxContext: positions, bytes,
      format: 'safetensors', devices: ['cpu'], training: 'lora', inference: 'local-preview',
      estimates: { processRamBytes: 1536 * MiB, vramBytes: null, baseStorageBytes: bytes },
    };
    return { item, path };
  }
  return {
    async list() {
      let entries;
      try { entries = await readdir(root, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
      const result = [];
      for (const entry of entries.slice(0, 100)) if (entry.isDirectory() && idPattern.test(entry.name)) {
        try { result.push((await model(entry.name)).item); }
        catch { result.push({ id: entry.name, unavailable: true }); }
      }
      return result;
    },
    verified: (id) => model(id, true),
  };
}
