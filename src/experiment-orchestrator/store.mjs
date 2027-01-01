// One document, changed only inside `transaction`, so that reservations across campaigns are atomic.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, ensure } from './core.mjs';

const empty = () => ({ schemaVersion: 1, revision: 0, campaigns: {} });

function serialized() {
  let tail = Promise.resolve();
  return (work) => {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };
}

export function memoryStore() {
  let saved = empty();
  const queue = serialized();
  return {
    read: async () => structuredClone(saved),
    transaction: (change) => queue(async () => {
      const next = structuredClone(saved);
      const result = change(next);
      next.revision++;
      saved = next;
      return result;
    }),
  };
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

/** Local files. The lock works for processes of one machine, not over a network share. */
export function fileStore(directory, { lockTimeoutMs = 10_000, maxBytes = 64 * 1024 ** 2 } = {}) {
  const file = join(directory, 'orchestrator.json');
  const lock = join(directory, 'orchestrator.lock');
  const queue = serialized();

  async function read() {
    let text;
    try {
      const info = await lstat(file);
      ensure(info.isFile() && !info.isSymbolicLink() && info.size <= maxBytes, 'corrupt-store');
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return empty();
      throw error;
    }
    let document;
    try { document = JSON.parse(text); } catch { ensure(false, 'corrupt-store', 'not JSON'); }
    // Detects damage, not a deliberate edit.
    ensure(document.sha256 === digest(document.state), 'corrupt-store', 'checksum');
    return document.state;
  }

  // Only one process at a time may remove a lock, after reading it again: otherwise two waiters could
  // both remove it, the second one removing the lock the first has just taken.
  async function removeDeadLock() {
    const guard = `${lock}.remove`;
    let handle;
    try { handle = await open(guard, 'wx', 0o600); } catch { return; }
    try {
      const owner = Number(await readFile(lock, 'utf8').catch(() => ''));
      if (Number.isInteger(owner) && owner > 0 && !alive(owner)) await unlink(lock).catch(() => {});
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
      const owner = Number(await readFile(lock, 'utf8').catch(() => ''));
      if (Number.isInteger(owner) && owner > 0 && !alive(owner)) await removeDeadLock();
      ensure(Date.now() < deadline, 'store-locked');
      await delay(10);
    }
  }

  async function write(state) {
    // Checked before anything is published: what cannot be read back is never written.
    const text = JSON.stringify({ sha256: digest(state), state });
    ensure(Buffer.byteLength(text) <= maxBytes, 'store-full');
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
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
    maxBytes,
    transaction: (change) => queue(async () => {
      await acquire();
      try {
        const state = await read();
        const result = change(state);
        state.revision++;
        await write(JSON.parse(JSON.stringify(state)));
        return result;
      } finally {
        await unlink(lock).catch(() => {});
      }
    }),
  };
}
