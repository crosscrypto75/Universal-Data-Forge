import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhotoRecord } from '../src/photo-record.mjs';

test('normalizes fields and canonicalizes the URL', () => {
  const input = { photoId: '  photo-1  ', sourceUrl: '  https://EXAMPLE.com:443/photos/1\n', license: '  CC BY 4.0  ' };
  assert.deepEqual(normalizePhotoRecord(input), {
    photoId: 'photo-1',
    sourceUrl: 'https://example.com/photos/1',
    license: 'CC BY 4.0',
  });
});

test('returns only the three normalized fields without mutating input', () => {
  const input = { photoId: ' id ', sourceUrl: 'https://example.com/', license: ' MIT ', extra: true };
  const before = structuredClone(input);
  const result = normalizePhotoRecord(input);
  assert.deepEqual(result, { photoId: 'id', sourceUrl: 'https://example.com/', license: 'MIT' });
  assert.deepEqual(input, before);
  assert.notStrictEqual(result, input);
});

test('rejects invalid records and fields with TypeError', () => {
  for (const invalid of [
    null,
    [],
    'record',
    {},
    { photoId: '', sourceUrl: 'https://example.com/', license: 'MIT' },
    { photoId: 'id', sourceUrl: 'https://example.com/', license: '  ' },
    { photoId: 1, sourceUrl: 'https://example.com/', license: 'MIT' },
    { photoId: 'id', sourceUrl: 1, license: 'MIT' },
    { photoId: 'id', sourceUrl: 'https://example.com/', license: null },
    { photoId: 'id', sourceUrl: 'https://example.com/a b', license: 'MIT' },
    { photoId: 'id', sourceUrl: '/relative', license: 'MIT' },
  ]) {
    assert.throws(() => normalizePhotoRecord(invalid), TypeError);
  }
});

test('rejects non-HTTPS URLs and URLs with credentials', () => {
  for (const sourceUrl of [
    'http://example.com/',
    'ftp://example.com/file',
    'https://user@example.com/',
    'https://user:pass@example.com/',
  ]) {
    assert.throws(() => normalizePhotoRecord({ photoId: 'id', sourceUrl, license: 'MIT' }), TypeError);
  }
});
