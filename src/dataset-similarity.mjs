import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';

const textLimit = 64 * 1024;
const imageLimit = 2 * 1024 * 1024;

function shingles(text) {
  const tokens = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (tokens.length < 5) return null;
  return new Set(tokens.flatMap((token, i) =>
    i + 2 < tokens.length ? [JSON.stringify(tokens.slice(i, i + 3))] : []));
}

// Decode 8-bit, non-interlaced grayscale and RGB PNGs within bounded dimensions.
function pngFingerprint(bytes) {
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.length < 33) return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[bytes[25]];
  if (!channels || bytes[24] !== 8 || bytes[28] !== 0 || width < 9 || height < 8 ||
    width * height > 1024 ** 2 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  const blocks = [];
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(pos);
    if (pos + 12 + length > bytes.length) return null;
    const tag = bytes.toString('ascii', pos + 4, pos + 8);
    if (tag === 'IDAT') blocks.push(bytes.subarray(pos + 8, pos + 8 + length));
    if (tag === 'IEND') break;
    pos += 12 + length;
  }
  const stride = width * channels;
  const expected = (stride + 1) * height;
  const raw = inflateSync(Buffer.concat(blocks), { maxOutputLength: expected });
  if (raw.length !== expected) return null;
  let previous = Buffer.alloc(stride);
  let current = Buffer.alloc(stride);
  const samples = new Uint8Array(72);
  let sampleY = 0;
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const filter = raw[start];
    if (filter > 4) return null;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? current[x - channels] : 0;
      const up = previous[x];
      const diagonal = x >= channels ? previous[x - channels] : 0;
      let predict = 0;
      if (filter === 1) predict = left;
      if (filter === 2) predict = up;
      if (filter === 3) predict = (left + up) >> 1;
      if (filter === 4) {
        const p = left + up - diagonal;
        const a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - diagonal);
        predict = a <= b && a <= c ? left : b <= c ? up : diagonal;
      }
      current[x] = raw[start + 1 + x] + predict;
    }
    if (sampleY < 8 && Math.floor((sampleY + 0.5) * height / 8) === y) {
      for (let x = 0; x < 9; x++) {
        const p = Math.floor((x + 0.5) * width / 9) * channels;
        const gray = channels < 3 ? current[p] : (77 * current[p] + 150 * current[p + 1] + 29 * current[p + 2]) >> 8;
        samples[sampleY * 9 + x] = gray;
      }
      sampleY++;
    }
    [previous, current] = [current, previous];
  }
  const bits = [];
  for (let i = 0; i < 72; i++) if (i % 9 !== 8) bits.push(samples[i] > samples[i + 1]);
  return { kind: 'png', samples, bits, aspect: width / height };
}

export async function fingerprint(row, file) {
  const image = row.type === 'image' && row.format === 'png' && file.bytes <= imageLimit;
  const text = ['text', 'code'].includes(row.type) && file.bytes <= textLimit;
  if (!image && !text) return null;
  try {
    const bytes = await readFile(file.path);
    if (image) return pngFingerprint(bytes);
    const tokens = shingles(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return tokens && { kind: 'text', tokens };
  } catch {
    return null;
  }
}

export function similar(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'text') {
    if (Math.min(a.tokens.size, b.tokens.size) < 0.8 * Math.max(a.tokens.size, b.tokens.size)) return false;
    let shared = 0;
    for (const word of a.tokens) if (b.tokens.has(word)) shared++;
    return shared >= 0.8 * (a.tokens.size + b.tokens.size - shared);
  }
  if (Math.abs(Math.log(a.aspect / b.aspect)) > 0.08) return false;
  let differing = 0;
  let distance = 0;
  for (let i = 0; i < a.bits.length; i++) if (a.bits[i] !== b.bits[i]) differing++;
  for (let i = 0; i < a.samples.length; i++) distance += Math.abs(a.samples[i] - b.samples[i]);
  return differing <= 6 && distance / a.samples.length <= 20;
}
