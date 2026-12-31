import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, lstat, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { classifyRecordLicense } from './rights.mjs';
import { types } from './types.mjs';
import { acquisitionSnapshot } from './pipeline.mjs';

export function createSha256Deduper() {
  const firstByHash = new Map();
  let queue = Promise.resolve();
  return {
    find(sha256) { return firstByHash.get(sha256) ?? null; },
    runExclusive(task) {
      const current = queue.then(task);
      queue = current.catch(() => {});
      return current;
    },
    add(sha256, recordId, path) {
      const first = firstByHash.get(sha256);
      if (first) return { duplicate: true, duplicateOf: first.recordId, path: first.path };
      firstByHash.set(sha256, { recordId, path });
      return { duplicate: false };
    },
  };
}

const defaultFs = { link, lstat, open, readFile, rename, stat, unlink, writeFile };
const activeDestinations = new Set();

async function acquireDestinationLock(destination, fs) {
  const lockPath = `${destination}.lock`;
  const owner = { pid: process.pid, token: randomUUID() };
  const publishOwner = async target => {
    const staged = `${target}.${owner.token}.owner`;
    await fs.writeFile(staged, JSON.stringify(owner), { encoding: 'utf8', flag: 'wx' });
    try { await fs.link(staged, target); } finally { await fs.unlink(staged).catch(() => {}); }
  };
  try { await publishOwner(lockPath); }
  catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let existing;
    try {
      if ((await fs.lstat(lockPath)).isSymbolicLink()) throw new Error('download lock must not be a symbolic link');
      existing = JSON.parse(await fs.readFile(lockPath, 'utf8'));
    } catch { throw new Error('download destination is locked'); }
    let stale = false;
    try { process.kill(existing.pid, 0); } catch (probeError) { stale = probeError?.code === 'ESRCH'; }
    if (!stale) throw new Error('download destination is locked');
    const reaperPath = `${lockPath}.reaper`;
    try { await publishOwner(reaperPath); }
    catch (claimError) {
      if (claimError?.code !== 'EEXIST') throw claimError;
      let priorReaper;
      try { priorReaper = JSON.parse(await fs.readFile(reaperPath, 'utf8')); } catch { throw new Error('stale destination lock is being recovered'); }
      let reaperIsStale = false;
      try { process.kill(priorReaper.pid, 0); } catch (probeError) { reaperIsStale = probeError?.code === 'ESRCH'; }
      if (!reaperIsStale) throw new Error('stale destination lock is being recovered');
      await fs.unlink(reaperPath);
      await publishOwner(reaperPath);
    }
    try {
      let current;
      try { current = JSON.parse(await fs.readFile(lockPath, 'utf8')); } catch { current = null; }
      if (current?.token === existing.token) await fs.unlink(lockPath);
    } finally { await fs.unlink(reaperPath).catch(() => {}); }
    await publishOwner(lockPath);
  }
  return async () => {
    try { const current = JSON.parse(await fs.readFile(lockPath, 'utf8')); if (current.token === owner.token) await fs.unlink(lockPath); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  };
}

export async function downloadEligible(record, options = {}) {
  if (options.deduper?.runExclusive && !options._dedupeLockHeld) {
    return options.deduper.runExclusive(() => downloadEligible(record, { ...options, _dedupeLockHeld: true }));
  }
  const { destination } = options;
  if (destination && activeDestinations.has(destination)) throw new Error('download already active for destination');
  if (destination) activeDestinations.add(destination);
  const fs = options.fs ?? defaultFs;
  let release;
  try {
    if (destination && fs === defaultFs) release = await acquireDestinationLock(destination, fs);
    return await downloadToDestination(record, { ...options, fs });
  }
  finally { try { await release?.(); } finally { if (destination) activeDestinations.delete(destination); } }
}

export async function recoverCompletedDownload(record, options = {}) {
  return downloadToDestination(record, { ...options, recoverOnly: true });
}

async function downloadToDestination(record, { fetchImpl = fetch, fs = defaultFs, createStream = createWriteStream, maxBytes = 20 * 1024 * 1024, destination, chunkSize = 64 * 1024, deduper, recoverOnly = false } = {}) {
  if (!recoverOnly && classifyRecordLicense(record) !== 'eligible') throw new Error('record license is not eligible for download');
  if (!destination) throw new TypeError('destination is required');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('maxBytes must be positive');
  const typed = Boolean(record.extension && types[record.type]);
  const sourceKey = createHash('sha256').update(record.mediaUrl).digest('hex').slice(0, 20);
  const temp = join(dirname(destination), `.${sourceKey}-${basename(destination)}.part`);
  const metadataPath = `${temp}.json`;
  const completedPath = `${destination}.json`;
  const removePartial = async () => {
    for (const candidate of [temp, metadataPath]) {
      try { await fs.unlink(candidate); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
  };
  if (fs.lstat) for (const candidate of [temp, metadataPath, destination, completedPath]) {
    try { if ((await fs.lstat(candidate)).isSymbolicLink()) throw new Error('download paths must not be symbolic links'); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  try {
    const existing = await fs.stat(destination);
    let completed;
    try { completed = JSON.parse(await fs.readFile(completedPath, 'utf8')); } catch { throw Object.assign(new Error('download destination already exists'), { code: 'EEXIST' }); }
    if (!existing.isFile() || completed.sourceKey !== sourceKey || completed.bytes !== existing.size || !/^[a-f0-9]{64}$/.test(completed.sha256)) throw Object.assign(new Error('download destination already exists'), { code: 'EEXIST' });
    if (existing.size > maxBytes) throw new RangeError('existing image exceeds maxBytes');
    const existingHash = createHash('sha256');
    const existingHandle = await fs.open(destination, 'r');
    try { const buffer = new Uint8Array(chunkSize); let position = 0; while (position < existing.size) { const { bytesRead } = await existingHandle.read(buffer, 0, Math.min(buffer.length, existing.size - position), position); if (!bytesRead) throw new Error('published image changed during recovery'); existingHash.update(buffer.subarray(0, bytesRead)); position += bytesRead; } }
    finally { await existingHandle.close(); }
    if (existingHash.digest('hex') !== completed.sha256) throw Object.assign(new Error('download destination does not match its completion record'), { code: 'EEXIST' });
    const dedupeResult = deduper?.add(completed.sha256, record.photoId, destination);
    if (dedupeResult?.duplicate && dedupeResult.path !== destination) {
      await fs.unlink(destination);
      await fs.unlink(completedPath).catch(() => {});
      return { path: dedupeResult.path, bytes: completed.bytes, sha256: completed.sha256, duplicate: true, duplicateOf: dedupeResult.duplicateOf, recovered: true, acquisition: completed.acquisition ?? acquisitionSnapshot(record) };
    }
    return { path: destination, bytes: completed.bytes, sha256: completed.sha256, duplicate: false, recovered: true, acquisition: completed.acquisition ?? acquisitionSnapshot(record) };
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    if (recoverOnly) {
      let completed; let partial;
      try { completed = JSON.parse(await fs.readFile(completedPath, 'utf8')); partial = await fs.stat(temp); }
      catch (recoveryError) { if (recoveryError?.code === 'ENOENT') return null; throw recoveryError; }
      if (completed.sourceKey !== sourceKey || !partial.isFile() || partial.size !== completed.bytes || partial.size > maxBytes || !/^[a-f0-9]{64}$/.test(completed.sha256)) return null;
      const partialHash = createHash('sha256'); const partialHandle = await fs.open(temp, 'r');
      try { const buffer = new Uint8Array(chunkSize); let position = 0; while (position < partial.size) { const { bytesRead } = await partialHandle.read(buffer, 0, Math.min(buffer.length, partial.size - position), position); if (!bytesRead) return null; partialHash.update(buffer.subarray(0, bytesRead)); position += bytesRead; } }
      finally { await partialHandle.close(); }
      if (partialHash.digest('hex') !== completed.sha256) return null;
      await fs.link(temp, destination);
      await fs.unlink(temp);
      await fs.unlink(metadataPath).catch(() => {});
      return { path: destination, bytes: completed.bytes, sha256: completed.sha256, recovered: true, duplicate: false, acquisition: completed.acquisition ?? acquisitionSnapshot(record) };
    }
    if (fs.lstat) {
      try {
        await fs.lstat(completedPath);
        const completed = JSON.parse(await fs.readFile(completedPath, 'utf8'));
        if (completed.sourceKey !== sourceKey) throw new Error('completion metadata belongs to a different source');
        await fs.unlink(completedPath);
      } catch (unlinkError) { if (unlinkError?.code !== 'ENOENT') throw unlinkError; }
    }
  }
  let offset = 0;
  try { offset = (await fs.stat(temp)).size; } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  let savedEtag = null;
  let savedUrl = null;
  if (offset && fs.readFile) {
    try { const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8')); savedEtag = metadata.etag ?? null; savedUrl = typeof metadata.url === 'string' ? metadata.url : null; }
    catch { offset = 0; await removePartial(); }
  } else if (offset) {
    offset = 0;
    await removePartial();
  }
  if (offset > maxBytes) { await removePartial(); offset = 0; }
  if (offset && record.source === 'Hugging Face') { await removePartial(); offset = 0; }
  const headers = offset ? { range: `bytes=${offset}-` } : {};
  let response = await fetchImpl(record.mediaUrl, { headers });
  if (offset && response.status === 416) {
    await removePartial();
    offset = 0;
    response = await fetchImpl(record.mediaUrl);
  }
  if (!response.ok && response.status !== 206) throw new Error(`image request failed (${response.status})`);
  if (!offset && response.status === 206) throw new Error('partial response received without a resume request');
  let expectedTotal = null;
  let expectedRangeEnd = null;
  if (offset && response.status === 206) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers?.get?.('content-range') ?? '');
    const currentEtag = response.headers?.get?.('etag') ?? null;
    const currentUrl = response.url || record.mediaUrl;
    if (!match || Number(match[1]) !== offset || Number(match[2]) < offset || Number(match[3]) <= Number(match[2]) || !savedEtag || savedEtag.startsWith('W/') || currentEtag !== savedEtag || currentUrl !== savedUrl) {
      await removePartial();
      offset = 0;
      response = await fetchImpl(record.mediaUrl);
      if (!response.ok || response.status === 206) throw new Error('invalid resume response, and full restart failed');
    } else {
      expectedTotal = Number(match[3]);
      expectedRangeEnd = Number(match[2]);
    }
  }
  if (offset && response.status !== 206) {
    await removePartial();
    offset = 0;
    response = await fetchImpl(record.mediaUrl);
    if (!response.ok || response.status === 206) throw new Error('full image restart failed');
  }
  const etag = response.headers?.get?.('etag') ?? null;
  const responseUrl = response.url || record.mediaUrl;
  if (record.source !== 'Hugging Face' && fs.writeFile && etag && !etag.startsWith('W/')) await fs.writeFile(metadataPath, JSON.stringify({ etag, url: responseUrl }), { encoding: 'utf8', flag: 'w' });
  else await fs.unlink(metadataPath).catch(() => {});
  const hash = createHash('sha256');
  const sourceMd5 = record.expectedMd5 ? createHash('md5') : null;
  let total = offset;
  const prefix = [];
  if (offset) { const fh = await fs.open(temp, 'r'); try { const buf = new Uint8Array(chunkSize); let pos = 0; while (pos < offset) { const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, offset - pos), pos); if (!bytesRead) break; const chunk = buf.subarray(0, bytesRead); hash.update(chunk); sourceMd5?.update(chunk); if (prefix.reduce((n, b) => n + b.length, 0) < 12) prefix.push(Buffer.from(chunk).subarray(0, 12 - prefix.reduce((n, b) => n + b.length, 0))); pos += bytesRead; } } finally { await fh.close(); } }
  let received = 0;
  let completionCreated = false;
  let published = false;
  const meter = new Transform({ transform(chunk, _enc, cb) { total += chunk.length; received += chunk.length; if (total > maxBytes) return cb(new Error('maximum download size exceeded')); if (expectedRangeEnd !== null && received > expectedRangeEnd - offset + 1) return cb(new Error('response exceeded its declared byte range')); if (prefix.reduce((n, b) => n + b.length, 0) < 12) prefix.push(Buffer.from(chunk).subarray(0, 12 - prefix.reduce((n, b) => n + b.length, 0))); hash.update(chunk); sourceMd5?.update(chunk); cb(null, chunk); }, flush(cb) { if (typed) return cb(); const head = Buffer.concat(prefix); const jpeg = head[0] === 255 && head[1] === 216 && head[2] === 255; const png = Buffer.from([137,80,78,71,13,10,26,10]).every((v,i) => head[i] === v); const gif = head.subarray(0,6).toString('ascii').match(/^GIF8[79]a$/); const webp = head.subarray(0,4).toString('ascii') === 'RIFF' && head.subarray(8,12).toString('ascii') === 'WEBP'; const tiff = (head[0] === 73 && head[1] === 73 && head[2] === 42 && head[3] === 0) || (head[0] === 77 && head[1] === 77 && head[2] === 0 && head[3] === 42); if (!jpeg && !png && !gif && !webp && !tiff) return cb(new Error('downloaded content is not a recognized image')); cb(); } });
  try {
    await pipeline(response.body, meter, createStream(temp, { flags: offset ? 'a' : 'wx' }));
    if (expectedTotal !== null) {
      const rangeLength = expectedRangeEnd - offset + 1;
      if (received > rangeLength || total > expectedTotal) { await removePartial(); throw new Error('resumed image exceeded its declared range'); }
      if (received < rangeLength || total < expectedTotal) throw new Error('resumed image remains incomplete; valid progress was retained');
    }
    const digest = hash.digest('hex');
    if (typed) {
      try {
        if (!(types[record.type].extensions.includes('*') || types[record.type].extensions.includes(record.extension)) || (Number.isSafeInteger(record.size) && total !== record.size))
          throw new Error('File format or size differs from the reviewed metadata');
        await types[record.type].inspect(temp, record.extension, total);
        if (sourceMd5 && sourceMd5.digest('hex') !== record.expectedMd5)
          throw new Error('Downloaded file differs from the reviewed source checksum');
        if (record.expectedSha256 && digest !== record.expectedSha256)
          throw new Error('Downloaded SHA-256 differs from the reviewed checksum');
        if (!record.expectedSha256 && record.blobSha) {
          const bytes = await fs.readFile(temp);
          const blob = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
          if (blob !== record.blobSha) throw new Error('Downloaded blob does not match the reviewed revision');
        }
        if (record.type === 'code') {
          const text = (await fs.readFile(temp)).toString('utf8');
          const claims = [...text.matchAll(/SPDX-License-Identifier:\s*([^\r\n*]+)/gi)];
          const license = record.license.toLowerCase().replace(/-license$/, '');
          if (claims.some((claim) => claim[1].trim().toLowerCase() !== license))
            throw new Error('File SPDX declaration conflicts with the reviewed license');
        }
      } catch (error) {
        await removePartial();
        throw error;
      }
    }
    const duplicate = deduper?.find(digest);
    if (duplicate) {
      await fs.unlink(temp).catch(() => {});
      return { path: duplicate.path, bytes: total, sha256: digest, duplicate: true, duplicateOf: duplicate.recordId };
    }
    if (!fs.link) throw new Error('filesystem adapter must support atomic no-clobber link');
    const stagedCompletion = `${completedPath}.${randomUUID()}.tmp`;
    const acquisition = acquisitionSnapshot(record);
    await fs.writeFile(stagedCompletion, JSON.stringify({ sourceKey, bytes: total, sha256: digest, acquisition }), { encoding: 'utf8', flag: 'wx' });
    try { await fs.link(stagedCompletion, completedPath); completionCreated = true; }
    finally { await fs.unlink(stagedCompletion).catch(() => {}); }
    await fs.link(temp, destination);
    published = true;
    await fs.unlink(temp);
    await fs.unlink(metadataPath).catch(() => {});
    deduper?.add(digest, record.photoId, destination);
    return { path: destination, bytes: total, sha256: digest, duplicate: false, acquisition };
  } catch (error) {
    if (completionCreated && !published) await fs.unlink(completedPath).catch(() => {});
    if (total > maxBytes) await removePartial().catch(() => {});
    if (fs.stat) {
      try { if ((await fs.stat(temp)).size === 0) await fs.unlink(temp); }
      catch { /* no temporary file to clean */ }
    }
    throw error;
  }
}
