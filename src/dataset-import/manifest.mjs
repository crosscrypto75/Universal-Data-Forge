// CSV and JSONL import manifests. They list files; they never grant rights.
import { ensure, ImportError, pathKey, safePath } from './paths.mjs';

export const MAX_MANIFEST_BYTES = 5 * 1024 ** 2;
export const columns = [
  'path', 'type', 'sha256', 'class', 'identification', 'category', 'metadata', 'language', 'task',
  'labels', 'group', 'annotator', 'sourceUrl', 'creator', 'license',
];

function csvRows(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  const endCell = () => {
    row.push(cell);
    cell = '';
    closed = false;
  };
  const endRow = () => {
    endCell();
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else {
        quoted = false;
        closed = true;
      }
    } else if (c === ',') endCell();
    else if (c === '\n') endRow();
    else if (c === '\r' && text[i + 1] === '\n') continue;
    else {
      ensure(!closed && !(c === '"' && cell), 'bad-manifest');
      if (c === '"') quoted = true;
      else cell += c;
    }
  }
  ensure(!quoted, 'bad-manifest');
  if (cell || row.length || closed) endRow();
  return rows;
}

function fromCsv(text) {
  const [header, ...body] = csvRows(text);
  ensure(header && new Set(header).size === header.length, 'bad-manifest');
  ensure(header.includes('path') && header.every((c) => columns.includes(c)), 'unknown-column');
  return body.map((values) => {
    ensure(values.length === header.length, 'bad-manifest');
    const row = Object.fromEntries(header.map((key, i) => [key, values[i]]).filter(([, v]) => v));
    if (row.labels) row.labels = row.labels.split(';').map((v) => v.trim()).filter(Boolean);
    return row;
  });
}

function fromJsonl(text) {
  return text.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      // The parser message quotes file content, so it is not propagated.
      throw new ImportError('bad-manifest');
    }
    ensure(row && typeof row === 'object' && !Array.isArray(row), 'bad-manifest');
    ensure(Object.keys(row).every((key) => columns.includes(key)), 'unknown-column');
    for (const [key, value] of Object.entries(row))
      ensure(
        key === 'labels'
          ? Array.isArray(value) && value.every((v) => typeof v === 'string')
          : typeof value === 'string',
        'bad-manifest',
      );
    return row;
  });
}

export function parseManifest(bytes, name, maxRows) {
  ensure(bytes.length <= MAX_MANIFEST_BYTES, 'bad-manifest');
  const format = /\.(csv|jsonl)$/i.exec(name)?.[1].toLowerCase();
  ensure(format, 'unsupported-manifest');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ImportError('bad-manifest');
  }
  ensure(!text.includes('\0'), 'bad-manifest');
  const rows = format === 'csv' ? fromCsv(text.replace(/^\uFEFF/, '')) : fromJsonl(text);
  ensure(rows.length > 0 && rows.length <= maxRows, 'bad-manifest');
  const seen = new Set();
  for (const row of rows) {
    safePath(row.path);
    ensure(!seen.has(pathKey(row.path)), 'name-collision');
    seen.add(pathKey(row.path));
  }
  return rows;
}
