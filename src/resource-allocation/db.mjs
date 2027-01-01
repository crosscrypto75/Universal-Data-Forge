// SQLite (built into Node) gives the transactions shared by independent processes.
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AllocationError, canonical, ensure } from './core.mjs';

export const SCHEMA_VERSION = '1';
const PAGE = 4096;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const hash = (text) => createHash('sha256').update(text).digest('hex');

const TABLES = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, owner TEXT NOT NULL, idem TEXT NOT NULL,
  state TEXT NOT NULL, doc TEXT NOT NULL, sum TEXT NOT NULL, UNIQUE(owner, idem));
CREATE INDEX IF NOT EXISTS by_state ON reservations(state);
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, rid TEXT, doc TEXT NOT NULL, prev TEXT NOT NULL,
  hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS anchors(seq INTEGER PRIMARY KEY, reference TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS events_frozen BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'history'); END;
CREATE TRIGGER IF NOT EXISTS events_kept BEFORE DELETE ON events
  WHEN (SELECT v FROM meta WHERE k = 'compacting') IS NOT '1' BEGIN SELECT RAISE(ABORT, 'history'); END;`;

const translate = (error) => {
  if (error instanceof AllocationError) return error;
  const text = `${error.errstr ?? ''} ${error.message}`;
  if (/full/i.test(text)) return new AllocationError('store-full');
  if (/locked|busy/i.test(text)) return new AllocationError('store-busy');
  if (/malformed|not a database|corrupt/i.test(text)) return new AllocationError('corrupt-store', error.message);
  return new AllocationError('store-unavailable', error.message);
};

/**
 * `maxPages` bounds admissions. `reservePages` beyond it are kept for releases and reconciliation, so that a
 * full store never stops them for good. The same total bounds what is accepted when reading.
 */
export function openDatabase(path, { maxPages = 4096, reservePages = 256, busyMs = 30_000 } = {}) {
  let db;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    let info;
    try { info = lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (info) {
      ensure(info.isFile() && !info.isSymbolicLink(), 'corrupt-store', 'not a regular file');
      ensure(info.size <= (maxPages + reservePages) * PAGE, 'store-too-large');
    }
    db = new DatabaseSync(path);
    // Several processes may open the same new store at once: these settings can be refused for a moment.
    for (const deadline = Date.now() + busyMs; ;) {
      try {
        db.exec(`PRAGMA busy_timeout=0; PRAGMA page_size=${PAGE}; PRAGMA journal_mode=DELETE;
          PRAGMA synchronous=FULL;`);
        break;
      } catch (error) {
        if (translate(error).code !== 'store-busy' || Date.now() >= deadline) throw error;
        Atomics.wait(sleeper, 0, 0, 1 + Math.random() * 25);
      }
    }
  } catch (error) {
    db?.close();
    throw translate(error);
  }
  const statements = new Map();
  const q = (sql) => {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  };
  const meta = (k) => q('SELECT v FROM meta WHERE k = ?').get(k)?.v;
  const setMeta = (k, v) => q('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
    .run(k, String(v));
  const used = () => q('PRAGMA page_count').get().page_count - q('PRAGMA freelist_count').get().freelist_count;

  /** All or nothing, and exclusive of every other writer. `work` is synchronous. */
  let released = 0;
  function transaction(work, options) {
    // A process chaining transactions leaves a gap in which a waiting one can take the lock.
    const since = Date.now() - released;
    if (since < 8) Atomics.wait(sleeper, 0, 0, 8 - since);
    const deadline = Date.now() + busyMs;
    for (;;) {
      try { return attempt(work, options); } catch (error) {
        if (error.code !== 'store-busy' || Date.now() >= deadline) throw error;
        // Short random polls: SQLite's own growing wait lets one writer starve the others.
        Atomics.wait(sleeper, 0, 0, 1 + Math.random() * 4);
      } finally { released = Date.now(); }
    }
  }
  function attempt(work, { safety = false } = {}) {
    try {
      db.exec(`PRAGMA max_page_count=${safety ? maxPages + reservePages : maxPages}`);
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back by SQLite */ }
        throw error;
      }
    } catch (error) { throw translate(error); }
  }

  const rows = (where = '', ...values) => q(`SELECT doc, sum FROM reservations ${where}`).all(...values)
    .map((row) => {
      ensure(hash(row.doc) === row.sum, 'corrupt-store', 'reservation checksum');
      return JSON.parse(row.doc);
    });
  function save(r) {
    const doc = canonical(r);
    q(`INSERT INTO reservations(id, owner, idem, state, doc, sum) VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, doc = excluded.doc,
      sum = excluded.sum`).run(r.id, r.requester, r.key, r.state, doc, hash(doc));
  }
  function append(rid, value) {
    const seq = Number(meta('sequence') ?? 0) + 1;
    const prev = meta('head') ?? '';
    const doc = canonical({ seq, ...value });
    const own = hash(prev + doc);
    q('INSERT INTO events(seq, rid, doc, prev, hash) VALUES(?, ?, ?, ?, ?)').run(seq, rid, doc, prev, own);
    setMeta('sequence', seq);
    setMeta('head', own);
    return seq;
  }
  /** Drops the oldest history and finished reservations beyond the retention bounds. */
  function compact({ events, terminal }, finalStates) {
    // Under pressure history gives way first, so that it never shuts out admissions for good.
    if (used() > maxPages * 0.6) {
      events = Math.min(events, Math.floor(q('SELECT COUNT(*) AS n FROM events').get().n / 2));
      terminal = Math.min(terminal, 50);
    }
    const drop = Number(meta('sequence') ?? 0) - events;
    if (drop > 0) {
      setMeta('compacting', 1);
      q('DELETE FROM events WHERE seq <= ?').run(drop);
      q('DELETE FROM anchors WHERE seq <= ?').run(drop);
      setMeta('compacting', 0);
    }
    const marks = finalStates.map(() => '?').join(',');
    q(`DELETE FROM reservations WHERE id IN (SELECT id FROM reservations WHERE state IN (${marks})
      ORDER BY rowid DESC LIMIT -1 OFFSET ?)`).run(...finalStates, terminal);
  }
  /** Every retained event follows the one before it, and the last one is the recorded head. */
  function verifyHistory() {
    let previous;
    for (const row of q('SELECT doc, prev, hash FROM events ORDER BY seq').iterate()) {
      ensure(row.hash === hash(row.prev + row.doc) && (previous === undefined || row.prev === previous),
        'corrupt-store', 'history');
      previous = row.hash;
    }
    ensure(previous === undefined || previous === meta('head'), 'corrupt-store', 'history head');
  }

  try {
    transaction(() => {
      db.exec(TABLES);
      const version = meta('schema');
      if (!version) {
        setMeta('schema', SCHEMA_VERSION);
        setMeta('secret', randomBytes(32).toString('hex'));
      } else ensure(version === SCHEMA_VERSION, 'unsupported-schema', version);
    });
    transaction(() => {
      ensure(q('PRAGMA quick_check').get().quick_check === 'ok', 'corrupt-store', 'quick_check');
      verifyHistory();
    }, { safety: true });
  } catch (error) {
    db.close();
    throw translate(error);
  }
  return { transaction, q, meta, setMeta, used, rows, save, append, compact, verifyHistory: () => transaction(verifyHistory, { safety: true }), maxPages,
    close: () => db.close() };
}
