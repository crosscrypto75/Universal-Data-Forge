import { readFile, open } from 'node:fs/promises';
import { importPersonalPhoto } from './personal-import.mjs';
import { InputError } from '../workspace.mjs';

function requireFormat(valid) {
  if (!valid) throw new InputError('Invalid file format');
}
async function text(path) {
  const bytes = await readFile(path);
  requireFormat(!bytes.includes(0));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new InputError('Expected UTF-8');
  }
}
async function lines(path) {
  const value = await text(path);
  return { lines: value.split(/\r\n?|\n/).length, characters: value.length };
}
async function header(path) {
  const fh = await open(path, 'r');
  try {
    const b = Buffer.alloc(64);
    const { bytesRead } = await fh.read(b);
    return b.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
export const mediaTypes = {
  audio: { wav: 'audio/wav', flac: 'audio/flac', mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg' },
  video: { mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg' },
};

export function matchesMediaHeader(type, extension, b) {
  const ogg = b.subarray(0, 4).toString('latin1') === 'OggS';
  if (type === 'video') {
    if (extension === 'mp4') return b.toString('latin1', 4, 8) === 'ftyp';
    if (extension === 'webm') return b.subarray(0, 4).toString('hex') === '1a45dfa3' && b.includes('webm');
    return extension === 'ogv' && ogg && b.includes('theora');
  }
  if (extension === 'wav') return b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE';
  if (extension === 'flac') return b.toString('latin1', 0, 4) === 'fLaC';
  if (extension === 'mp3') return b.toString('latin1', 0, 3) === 'ID3' || (b[0] === 255 && (b[1] & 224) === 224);
  return ogg && (b.includes('OpusHead') || b.includes('vorbis') || b.includes('Speex   ') || b.includes('FLAC'));
}

const MiB = 1024 ** 2;
function type(fr, en, extensions, inspect, maxBytes = 16 * MiB) {
  return { fr, en, extensions: extensions.split(' '), inspect, maxBytes };
}
export const types = {
  image: type(
    'Images',
    'Images',
    'png jpg jpeg gif webp tif tiff',
    async (path, ext) => {
      await importPersonalPhoto(path);
      const b = await header(path);
      const actual = { 255: 'jpg', 137: 'png', 71: 'gif', 82: 'webp', 73: 'tif', 77: 'tif' }[b[0]];
      requireFormat((ext === 'jpeg' ? 'jpg' : ext === 'tiff' ? 'tif' : ext) === actual);
      return { format: actual };
    },
    50 * MiB,
  ),
  video: type(
    'Vidéos',
    'Video',
    Object.keys(mediaTypes.video).join(' '),
    async (path, ext) => {
      requireFormat(matchesMediaHeader('video', ext, await header(path)));
      return { container: ext };
    },
    2048 * MiB,
  ),
  audio: type(
    'Audio',
    'Audio',
    Object.keys(mediaTypes.audio).join(' '),
    async (path, ext) => {
      requireFormat(matchesMediaHeader('audio', ext, await header(path)));
      return { container: ext };
    },
    512 * MiB,
  ),
  text: type('Textes', 'Text', 'txt md rst', lines),
  document: type(
    'Documents',
    'Documents',
    'pdf',
    async (path) => {
      const b = await header(path);
      requireFormat(b.toString('latin1', 0, 5) === '%PDF-');
      return { pdfVersion: b.toString('latin1', 5, 8) };
    },
    256 * MiB,
  ),
  code: type(
    'Code source',
    'Source code',
    'js mjs ts py rs go java c cpp h css html sql',
    async (path, ext) => ({ syntax: ext, ...(await lines(path)) }),
  ),
  file: type('Fichiers', 'Files', '*', async () => ({ opaque: true }), 512 * MiB),
  mesh: type('Modèles 3D', '3D models', 'obj glb', async (path, ext, size) => {
    if (ext === 'glb') {
      const b = await header(path);
      requireFormat(
        b.length >= 12 && b.toString('latin1', 0, 4) === 'glTF' && b.readUInt32LE(8) === size,
      );
      return { version: b.readUInt32LE(4) };
    }
    const vertices = (await text(path)).match(/^v\s+[-+.\d]/gm)?.length || 0;
    requireFormat(vertices);
    return { vertices };
  }),
  structured: type(
    'Données structurées',
    'Structured data',
    'json csv tsv jsonl parquet',
    async (path, ext, size) => {
      if (ext === 'parquet') {
        const file = await open(path, 'r');
        try {
          const tail = Buffer.alloc(8);
          requireFormat(size >= 12 && (await header(path)).subarray(0, 4).toString() === 'PAR1');
          const { bytesRead } = await file.read(tail, 0, 8, size - 8);
          requireFormat(bytesRead === 8 && tail.subarray(4).toString() === 'PAR1' && tail.readUInt32LE() <= size - 12);
          return { format: 'parquet' };
        } finally { await file.close(); }
      }
      const value = await text(path);
      if (ext === 'json') {
        const data = JSON.parse(value);
        requireFormat(data && typeof data === 'object');
        return { entries: Object.keys(data).length };
      }
      const rows = value.split(/\r?\n/).filter((s) => s.trim());
      requireFormat(rows.length);
      if (ext === 'jsonl') {
        for (const row of rows) JSON.parse(row);
      } else requireFormat(ext === 'tsv' ? rows[0].includes('\t') : /[,;]/.test(rows[0]));
      return { physicalLines: rows.length };
    },
  ),
  geo: type('Géographie', 'Geography', 'geojson', async (path) => {
    const data = JSON.parse(await text(path));
    requireFormat(
      data?.type === 'FeatureCollection' &&
        Array.isArray(data.features) &&
        data.features.every((f) => f?.type === 'Feature' && 'geometry' in f),
    );
    return { features: data.features.length };
  }),
  model: type(
    'Modèles IA',
    'AI models',
    'gguf safetensors',
    async (path, ext, size) => {
      const b = await header(path);
      requireFormat(b.length >= 9);
      if (ext === 'gguf') {
        requireFormat(
          b.length >= 24 &&
            b.toString('latin1', 0, 4) === 'GGUF' &&
            [2, 3].includes(b.readUInt32LE(4)),
        );
        return { version: b.readUInt32LE(4), usage: 'storage-only' };
      }
      const length = Number(b.readBigUInt64LE());
      requireFormat(length >= 2 && length <= 8 * MiB && length + 8 <= size && b[8] === 123);
      const fh = await open(path, 'r');
      try {
        const bytes = Buffer.alloc(length);
        await fh.read(bytes, 0, length, 8);
        const fields = JSON.parse(bytes.toString('utf8'));
        return { headerEntries: Object.keys(fields).length, usage: 'storage-only' };
      } finally {
        await fh.close();
      }
    },
    8192 * MiB,
  ),
};
export const descriptors = Object.entries(types).map(([id, { inspect, ...descriptor }]) => ({
  id,
  ...descriptor,
}));
