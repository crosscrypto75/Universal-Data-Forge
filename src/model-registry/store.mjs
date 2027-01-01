// One document holding the registry, changed only inside `transaction`.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, ensure } from './core.mjs';

export const emptyState = () => ({ schemaVersion: 1, families: {}, models: {}, revisions: {}, policies: {},
  channels: {}, revokedDigests: {}, journal: [] });

function serialized() {
  let tail = Promise.resolve();
  return (work) => {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };
}

export function memoryStore() {
  let saved = emptyState();
  const queue = serialized();
  return {
    read: async () => structuredClone(saved),
    transaction: (change) => queue(async () => {
      const next = structuredClone(saved);
      const result = change(next);
      saved = next;
      return result;
    }),
  };
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

/** Local files, for processes of one machine. Not for a network share. */
export function fileStore(directory, { lockTimeoutMs = 10_000, maxBytes = 64 * 1024 ** 2 } = {}) {
  const file = join(directory, 'registry.json');
  const lock = join(directory, 'registry.lock');
  const queue = serialized();

  async function read() {
    let info;
    try { info = await lstat(file); } catch (error) {
      if (error.code === 'ENOENT') return emptyState();
      throw error;
    }
    ensure(info.isFile() && !info.isSymbolicLink() && info.size <= maxBytes, 'corrupt-store');
    let document;
    try { document = JSON.parse(await readFile(file, 'utf8')); } catch { ensure(false, 'corrupt-store', 'not JSON'); }
    ensure(document?.sha256 === digest(document.state), 'corrupt-store', 'checksum');
    return document.state;
  }

  const holder = async () => Number(await readFile(lock, 'utf8').catch(() => ''));
  const dead = (pid) => Number.isInteger(pid) && pid > 0 && !alive(pid);

  // One remover at a time, which reads the owner again: a waiter must not remove a newer lock.
  async function removeDeadLock() {
    const guard = `${lock}.remove`;
    let handle;
    try { handle = await open(guard, 'wx', 0o600); } catch { return; }
    try {
      if (dead(await holder())) await unlink(lock).catch(() => {});
    } finally {
      await handle.close();
      await unlink(guard).catch(() => {});
    }
  }

  async function acquire() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + lockTimeoutMs;
    for (;;) {
      try {
        const handle = await open(lock, 'wx', 0o600);
        await handle.writeFile(String(process.pid));
        await handle.close();
        return;
      } catch (error) {
        if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      }
      if (dead(await holder())) await removeDeadLock();
      ensure(Date.now() < deadline, 'store-locked');
      await delay(10);
    }
  }

  async function write(state) {
    const document = JSON.stringify({ sha256: digest(state), state });
    // Never write what could not be read back.
    ensure(Buffer.byteLength(document) <= maxBytes, 'store-full');
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(document);
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (let attempt = 0; ; attempt++) {
        try { await rename(temporary, file); return; } catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 6) throw error;
          await delay(20 * 2 ** attempt);
        }
      }
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  return {
    read,
    transaction: (change) => queue(async () => {
      await acquire();
      try {
        const state = await read();
        const result = change(state);
        await write(JSON.parse(JSON.stringify(state)));
        return result;
      } finally {
        await unlink(lock).catch(() => {});
      }
    }),
  };
}
