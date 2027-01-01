import { readFile } from 'node:fs/promises';
import { samplePng } from './png-sampling.mjs';

const textLimit = 64 * 1024;
const imageLimit = 2 * 1024 * 1024;

function shingles(text) {
  const tokens = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (tokens.length < 5) return null;
  return new Set(tokens.flatMap((token, i) =>
    i + 2 < tokens.length ? [JSON.stringify(tokens.slice(i, i + 3))] : []));
}

function pngFingerprint(bytes) {
  const sample = samplePng(bytes, 9, 8, false);
  if (!sample) return null;
  const { pixels, width, height } = sample;
  const samples = new Uint8Array(72);
  for (let i = 0; i < samples.length; i++) {
    const p = i * 3;
    samples[i] = (77 * pixels[p] + 150 * pixels[p + 1] + 29 * pixels[p + 2]) >> 8;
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

// Six differing bits leave at least one of seven disjoint bands unchanged.
export function pngBands(bits) {
  return Array.from({ length: 7 }, (_, i) => i + ':' + bits.slice(
    Math.floor(i * bits.length / 7), Math.floor((i + 1) * bits.length / 7)).map(Number).join(''));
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
