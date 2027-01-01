// Streams files to check size and SHA-256. Content is never parsed, loaded or executed.
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { compare, safePath } from './schema.mjs';

const CHUNK = 1024 ** 2;
// Only results produced here can later be reported as verified.
const genuine = new WeakSet();
export const isVerification = (value) => genuine.has(value);

async function resolveBelow(root, path) {
  let current = await realpath(root);
  let info;
  for (const part of safePath(path).split('/')) {
    current = join(current, part);
    info = await lstat(current);
    if (info.isSymbolicLink()) return { refused: 'linked-path' };
  }
  return info.isFile() ? { path: current, info } : { refused: 'not-a-file' };
}

async function check(root, artifact, signal, onChunk) {
  let handle;
  try {
    const found = await resolveBelow(root, artifact.path);
    if (found.refused) return { status: 'refused', reason: found.refused };
    handle = await open(found.path, 'r');
    const before = await handle.stat();
    if (!before.isFile() || before.ino !== found.info.ino)
      return { status: 'refused', reason: 'changed-during-check' };
    if (artifact.size !== undefined && before.size !== artifact.size)
      return { status: 'altered', reason: 'size-mismatch', size: before.size };
    if (!artifact.sha256) return { status: 'unverifiable', reason: 'no-digest', size: before.size };
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK);
    let bytes = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, bytes);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
      onChunk?.(bytesRead);
    }
    const after = await handle.stat();
    if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      return { status: 'altered', reason: 'changed-during-check' };
    return hash.digest('hex') === artifact.sha256
      ? { status: 'intact', size: bytes }
      : { status: 'altered', reason: 'digest-mismatch', size: bytes };
  } catch (error) {
    if (signal?.aborted) throw error;
    return ['ENOENT', 'ENOTDIR'].includes(error.code)
      ? { status: 'missing' }
      : { status: 'unverifiable', reason: 'unreadable' };
  } finally {
    await handle?.close();
  }
}

/** `roots` maps the root names used by artifacts to directories chosen by the host. */
export async function verifyArtifacts(graph, { roots = {}, signal, onChunk } = {}) {
  const results = [];
  for (const node of graph.nodes)
    for (const artifact of node.artifacts ?? []) {
      signal?.throwIfAborted();
      const outcome = Object.hasOwn(roots, artifact.root)
        ? await check(roots[artifact.root], artifact, signal, onChunk)
        : { status: 'unverifiable', reason: 'unknown-root' };
      results.push(Object.freeze({
        nodeId: node.id, root: artifact.root, path: artifact.path,
        ...(artifact.role ? { role: artifact.role } : {}),
        ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
        ...outcome,
      }));
    }
  results.sort((a, b) => compare(a.nodeId, b.nodeId) || compare(a.root + a.path, b.root + b.path));
  const verification = Object.freeze({ graphDigest: graph.digest, results: Object.freeze(results) });
  genuine.add(verification);
  return verification;
}
