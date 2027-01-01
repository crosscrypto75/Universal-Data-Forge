import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, unlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HuggingFace } from './connectors/hugging-face.mjs';
import { check } from './dataset-library.mjs';

const catalog = Object.freeze([Object.freeze({
  id: 'resnet18-imagenet1k-tv', architecture: 'resnet18', repository: 'timm/resnet18.tv_in1k',
  revision: 'bbd144b3e5565108aad885f145491d11bc6ce807',
  sha256: '694f673df6520a3158624e8a89af086f59923ee4cd7436fe5bc3bc71d295ad81',
  bytes: 46807446, license: 'BSD-3-Clause',
})]);
const remote = (item) => 'https://huggingface.co/' + item.repository + '/resolve/' + item.revision + '/model.safetensors';

export function visionWeights(dataDir, fetchImpl) {
  const root = join(dataDir, '.ufd-vision-weights');
  const source = new HuggingFace(fetchImpl, '');
  const busy = new Set();
  const destination = (item) => join(root, item.sha256 + '.safetensors');

  async function present(item) {
    try {
      const rootStat = await lstat(root);
      check(rootStat.isDirectory() && !rootStat.isSymbolicLink(), 'Invalid vision weight cache');
      const stat = await lstat(destination(item));
      check(stat.isFile() && !stat.isSymbolicLink(), 'Invalid cached weights file');
      return stat.size === item.bytes;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async function verified(id) {
    const item = catalog.find((candidate) => candidate.id === id);
    check(item && await present(item), 'Download the chosen pretrained weights before starting');
    const path = destination(item);
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    check(hash.digest('hex') === item.sha256, 'Cached pretrained weights fail integrity verification');
    return { item, path };
  }

  async function download(input) {
    const item = catalog.find((candidate) => candidate.id === input.id);
    check(item && input.confirmedSha256 === item.sha256 && input.confirmedBytes === item.bytes,
      'Explicitly confirm the source, size and SHA-256 of the pretrained weights');
    check(!busy.has(item.id), 'This weight download is already active');
    busy.add(item.id);
    const staged = join(root, randomUUID() + '.part');
    try {
      if (await present(item)) {
        await verified(item.id);
        return { ...item, cached: true };
      }
      await mkdir(root, { recursive: true, mode: 0o700 });
      const info = await lstat(root);
      check(info.isDirectory() && !info.isSymbolicLink(), 'Invalid vision weight cache');
      const response = await source.fetchFile(remote(item), {}, (url) => {
        check(url === remote(item), 'Unexpected pretrained weight origin');
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw Error('Pretrained weight download failed (' + response.status + ')');
      }
      const hash = createHash('sha256');
      let size = 0;
      await pipeline(response.body, async function* (chunks) {
        for await (const part of chunks) {
          size += part.length;
          check(size <= item.bytes, 'Pretrained download exceeded the confirmed size');
          hash.update(part);
          yield part;
        }
      }, createWriteStream(staged, { flags: 'wx', mode: 0o600 }));
      check(size === item.bytes && hash.digest('hex') === item.sha256, 'Pretrained weights failed size or SHA-256 verification');
      await link(staged, destination(item));
      return { ...item, cached: true };
    } finally {
      await unlink(staged).catch(() => {});
      busy.delete(item.id);
    }
  }

  return {
    async list() {
      return Promise.all(catalog.map(async (item) => ({
        ...item, url: remote(item), cached: await present(item), downloading: busy.has(item.id),
      })));
    },
    verified, download,
  };
}
