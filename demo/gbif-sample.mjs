import { GbifOccurrenceConnector, GBIF_TAXA } from '../src/connectors/gbif.mjs';
import { collect } from '../src/collection/pipeline.mjs';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { createSha256Deduper, recoverCompletedDownload } from '../src/collection/download.mjs';

export function safeDownloadName(photoId) {
  return `${createHash('sha256').update(String(photoId)).digest('hex').slice(0, 40)}.img`;
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function runDemo(args = process.argv.slice(2)) {
  const download = args.includes('--download');
  const limitIndex = args.indexOf('--limit');
  const limit = limitIndex < 0 ? 50 : Number(args[limitIndex + 1]);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RangeError('--limit must be an integer from 1 to 50');
  const connector = new GbifOccurrenceConnector();
  const deduper = createSha256Deduper();
  const manifestPath = join(process.cwd(), 'data', 'manifest.json');
  let previousManifest = { records: [] };
  try { previousManifest = JSON.parse(await readFile(manifestPath, 'utf8')); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  for (const record of previousManifest.records ?? []) {
    if (record.download?.path && record.download?.sha256) {
      try {
        await access(record.download.path);
        if (await hashFile(record.download.path) !== record.download.sha256) throw new Error('saved image SHA-256 mismatch');
        deduper.add(record.download.sha256, record.photoId, record.download.path);
      }
      catch (error) { record.downloadError = error instanceof Error ? error.message : 'previous image verification failed'; }
    }
  }
  const manifest = await collect(connector, {
    limit,
    previousManifest,
    recoverRecord: record => recoverCompletedDownload(record, { destination: join(process.cwd(), 'data', 'downloads', safeDownloadName(record.photoId)) }),
    persistManifest: async value => {
      const directory = join(process.cwd(), 'data');
      await mkdir(directory, { recursive: true });
      const stagedPath = `${manifestPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(stagedPath, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
        await rename(stagedPath, manifestPath);
      } finally { await unlink(stagedPath).catch(() => {}); }
    },
    ...(download ? { downloadRecord: async record => {
      const { downloadEligible } = await import('../src/collection/download.mjs');
      const directory = join(process.cwd(), 'data', 'downloads');
      await mkdir(directory, { recursive: true });
      return downloadEligible(record, { deduper, fetchImpl: (url, options) => connector.rateLimitedFetch(url, options), destination: join(directory, safeDownloadName(record.photoId)) });
    } } : {}),
  });
  console.log(JSON.stringify({ mode: download ? 'download' : 'dry-run', maximum: limit, taxa: GBIF_TAXA, manifest }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runDemo();
