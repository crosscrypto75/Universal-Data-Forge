// One JSON file per execution, replaced atomically. Claims are files created exclusively.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, openSync, writeSync, fsyncSync,
  closeSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensure } from './core.mjs';

export function openJournal(dataDir) {
  for (const name of ['records', 'claims', 'receipts', 'stage']) mkdirSync(join(dataDir, name), { recursive: true });
  // One supervisor at a time: another one would take live executions for orphans. An exclusive SQLite
  // transaction is held for the life of the supervisor; the system drops it when the process dies.
  const lock = new DatabaseSync(join(dataDir, 'supervisor.lock.db'));
  try { lock.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE'); } catch {
    lock.close();
    ensure(false, 'supervisor-active', 'another supervisor holds this directory');
  }
  const file = (id) => join(dataDir, 'records', `${id}.json`);
  return {
    claimPath: (key) => join(dataDir, 'claims', key),
    receiptPath: (id) => join(dataDir, 'receipts', `${id}.json`),
    stageDir: (id) => join(dataDir, 'stage', id),
    load() {
      const records = [];
      for (const name of readdirSync(join(dataDir, 'records'))) {
        if (!name.endsWith('.json')) continue;
        // A damaged record is an execution of unknown state: never skip it silently.
        try { records.push(JSON.parse(readFileSync(join(dataDir, 'records', name), 'utf8'))); }
        catch { ensure(false, 'journal-damaged', name); }
      }
      return records;
    },
    write(record) {
      const temporary = `${file(record.id)}.tmp`;
      const fd = openSync(temporary, 'w');
      try { writeSync(fd, JSON.stringify(record)); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary, file(record.id));
    },
    claim(key, id) {
      try { writeFileSync(this.claimPath(key), id, { flag: 'wx' }); } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // Left by this same execution before a crash: still its own.
        ensure(readFileSync(this.claimPath(key), 'utf8') === id, 'reservation-in-use',
          'this reservation already has an execution');
      }
    },
    unclaim(key) { rmSync(this.claimPath(key), { force: true }); },
    receipt(id) {
      try { return JSON.parse(readFileSync(this.receiptPath(id), 'utf8')); } catch { return null; }
    },
    remove(record) {
      rmSync(this.stageDir(record.id), { recursive: true, force: true });
      rmSync(this.receiptPath(record.id), { force: true });
      if (record.claim) this.unclaim(record.claim);
      rmSync(file(record.id), { force: true });
    },
    close() { try { lock.close(); } catch { /* already */ } },
  };
}
