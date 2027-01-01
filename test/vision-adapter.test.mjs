import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { visionWeights } from '../src/vision-weights.mjs';
import { torchVisionAdapter } from '../src/torch-vision.mjs';
import { pngBands, similar } from '../src/dataset-similarity.mjs';

test('pretrained catalog requires confirmation before any request', async () => {
  let requested = false;
  const cache = visionWeights(await mkdtemp(join(tmpdir(), 'ufd-vision-test-')), async () => {
    requested = true;
    throw Error('network should not be used');
  });
  const [weight] = await cache.list();
  assert.equal(weight.cached, false);
  await assert.rejects(cache.download({ id: weight.id }), /Explicitly confirm/);
  await assert.rejects(cache.download({ id: weight.id, confirmedSha256: weight.sha256, confirmedBytes: weight.bytes + 1 }),
    /Explicitly confirm/);
  assert.equal(requested, false);
});

test('ResNet head export is a Safetensors tensor file with pinned provenance', () => {
  const weights = Array.from({ length: 1026 }, (_, i) => i / 16);
  const checkpoint = {
    schemaVersion: 1, classes: ['A', 'B'], engine: 'pytorch-resnet18',
    pretrained: { id: 'resnet', revision: 'frozen', sha256: 'a'.repeat(64) }, weights,
  };
  const artifact = torchVisionAdapter.artifact(checkpoint);
  assert.equal(artifact.name, 'model.safetensors');
  const headerLength = Number(artifact.data.readBigUInt64LE());
  const header = JSON.parse(artifact.data.toString('utf8', 8, 8 + headerLength));
  const data = artifact.data.subarray(8 + headerLength);
  assert.deepEqual(header['fc.weight'].shape, [2, 512]);
  assert.deepEqual(header['fc.bias'].shape, [2]);
  assert.equal(data.readFloatLE(2048), weights[513]);
  assert.equal(data.readFloatLE(4096), weights[512]);
  assert.equal(data.readFloatLE(4100), weights[1025]);
  assert.equal(JSON.parse(header.__metadata__.ufd).pretrained.sha256, checkpoint.pretrained.sha256);
});

test('the PNG candidate index retains every possible six-bit near match', () => {
  const base = Array.from({ length: 64 }, (_, index) => index % 2 === 0);
  const samples = new Uint8Array(72);
  for (let start = 0; start < 64; start++) {
    const bits = [...base];
    for (let step = 0; step < 6; step++) {
      const index = (start + step * 9) % 64;
      bits[index] = !bits[index];
    }
    assert.equal(similar({ kind: 'png', bits: base, aspect: 1, samples },
      { kind: 'png', bits, aspect: 1, samples }), true);
    const indexed = new Set(pngBands(bits));
    assert.ok(pngBands(base).some((band) => indexed.has(band)));
  }
});
