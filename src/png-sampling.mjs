import { inflateSync } from 'node:zlib';

// Decode 8-bit, non-interlaced grayscale and RGB PNGs within bounded dimensions.
export function samplePng(bytes, columns, rows, compositeAlpha = true) {
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.length < 33) return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[bytes[25]];
  if (!channels || bytes[24] !== 8 || bytes[28] !== 0 || width < columns || height < rows ||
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
  const pixels = new Uint8Array(columns * rows * 3);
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
    if (sampleY < rows && Math.floor((sampleY + 0.5) * height / rows) === y) {
      for (let x = 0; x < columns; x++) {
        const p = Math.floor((x + 0.5) * width / columns) * channels;
        const target = (sampleY * columns + x) * 3;
        const alpha = compositeAlpha && (channels === 2 || channels === 4) ? current[p + channels - 1] : 255;
        for (let c = 0; c < 3; c++) {
          const value = current[p + (channels < 3 ? 0 : c)];
          pixels[target + c] = Math.round((value * alpha + 255 * (255 - alpha)) / 255);
        }
      }
      sampleY++;
    }
    [previous, current] = [current, previous];
  }
  return { pixels, width, height };
}
