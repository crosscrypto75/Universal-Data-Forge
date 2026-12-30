import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyLicense, GbifOccurrenceConnector, GBIF_TAXA } from '../src/connectors/gbif.mjs';
import { collect } from '../src/collection/pipeline.mjs';

test('license policy allows only clearly reusable families', () => {
  for (const x of ['CC0 1.0', 'CC BY 1.0', 'CC BY 4.0', 'CC BY-SA 4.0', 'CC-BY-4.0', 'https://creativecommons.org/licenses/by/4.0', 'https://creativecommons.org/licenses/by-sa/2.5/']) assert.equal(classifyLicense(x), 'eligible');
  for (const x of [null, '', 'CC0', 'CC BY', 'CC BY-SA', 'CC BY-NC 4.0', 'CC BY-ND 4.0', 'CC BY 14.0', 'CC BY 4.0 noncommercial', 'https://creativecommons.org/publicdomain/mark/1.0', 'unknown']) assert.equal(classifyLicense(x), 'pending');
});

test('GBIF connector queries only configured taxa and preserves occurrence and media metadata', async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(String(url));
    if (String(url).includes('/species/match')) return { ok: true, json: async () => ({ usageKey: 123, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: 'Boletus edulis' }) };
    return { ok: true, json: async () => ({ results: [{ key: 9, datasetKey: 'dataset', kingdom: 'Fungi', scientificName: 'Boletus edulis', taxonRank: 'SPECIES', taxonKey: 123, references: 'https://gbif.org/occurrence/9', media: [{ identifier: 'https://images.example/a.jpg', type: 'StillImage', creator: 'A. Author', license: 'CC BY 4.0' }, { identifier: 'https://images.example/movie.mp4', type: 'MovingImage', license: 'CC BY 4.0' }] }] }) };
  };
  const c = new GbifOccurrenceConnector({ fetchImpl, minIntervalMs: 0 });
  const rows = await c.search({ taxa: ['Boletus edulis'], limit: 1 });
  assert.equal(rows[0].occurrenceId, '9'); assert.equal(rows[0].taxonKey, 123); assert.equal(rows[0].creator, 'A. Author');
  assert.equal(rows[0].eligibility, 'eligible'); assert.equal(rows[0].identification.confidence, 'unverified');
  assert.equal(calls.length, 2);
  const search = new URL(calls[1]);
  assert.equal(search.searchParams.get('taxonKey'), '123');
  assert.equal(search.searchParams.get('mediaType'), 'StillImage');
  assert.equal(search.searchParams.get('limit'), '50');
  assert.equal(rows.length, 1);
  await assert.rejects(() => c.search({ taxa: ['Other mushroom'] }), RangeError);
  assert.equal(GBIF_TAXA.length, 6);
});

test('collection never requests ineligible records for download and caps records', async () => {
  const seen = [];
  const manifest = await collect({ search: async () => [
    { photoId: '1', license: 'CC BY 4.0', mediaUrl: 'https://x/1' },
    { photoId: '2', license: 'CC BY-NC 4.0', mediaUrl: 'https://x/2' },
  ] }, { limit: 2, downloadRecord: async r => { seen.push(r.photoId); return {}; } });
  assert.deepEqual(seen, ['1']); assert.equal(manifest.records[1].eligibility, 'pending');
});

test('download failures are recorded and the manifest still persists', async () => {
  let persisted;
  const manifest = await collect({ search: async () => [
    { photoId: 'licensed', license: 'CC BY 4.0', mediaUrl: 'https://x/1' },
  ] }, { downloadRecord: async () => { throw new Error('network interrupted'); }, persistManifest: value => { persisted = value; } });
  assert.equal(manifest.records.length, 1);
  assert.equal(manifest.records[0].downloadError, 'network interrupted');
  assert.equal(persisted.records[0].downloadError, 'network interrupted');
});

test('selected records are checkpointed before the first download starts', async () => {
  let staged;
  await collect({ search: async () => [{ photoId: 'staged', license: 'CC BY 4.0', mediaUrl: 'https://x/staged' }] }, {
    limit: 1, persistManifest: value => { staged = value; }, downloadRecord: async () => { assert.equal(staged.records[0].photoId, 'staged'); throw new Error('interrupted'); },
  });
  assert.equal(staged.records[0].eligibility, 'eligible');
});

test('a resumed manifest preserves completed downloads when retrying the same sample', async () => {
  let downloadCalls = 0;
  const previousManifest = { records: [{ photoId: 'done', license: 'CC BY 4.0', download: { path: 'saved.img', sha256: 'a'.repeat(64) } }] };
  const manifest = await collect({ search: async () => [{ photoId: 'done', license: 'CC BY 4.0', mediaUrl: 'https://x/done' }] }, {
    limit: 1, previousManifest, downloadRecord: async () => { downloadCalls += 1; throw new Error('must not redownload'); },
  });
  assert.equal(downloadCalls, 0); assert.equal(manifest.records[0].download.path, 'saved.img'); assert.equal(manifest.records[0].download.sha256, 'a'.repeat(64));
});

test('a failed download retry preserves the prior path and digest in the manifest', async () => {
  const saved = { path: 'old.img', sha256: 'b'.repeat(64) };
  const manifest = await collect({ search: async () => [{ photoId: 'retry', license: 'CC BY 4.0', mediaUrl: 'https://x/retry' }] }, {
    limit: 1, previousManifest: { records: [{ photoId: 'retry', license: 'CC BY 4.0', download: saved, downloadError: 'file missing' }] },
    downloadRecord: async () => { throw new Error('network interrupted'); },
  });
  assert.deepEqual(manifest.records[0].download, saved); assert.equal(manifest.records[0].downloadError, 'network interrupted');
});

test('a successful retry clears the previous download error', async () => {
  const manifest = await collect({ search: async () => [{ photoId: 'retry-ok', license: 'CC BY 4.0', mediaUrl: 'https://x/retry-ok' }] }, {
    limit: 1, previousManifest: { records: [{ photoId: 'retry-ok', license: 'CC BY 4.0', downloadError: 'interrupted' }] },
    downloadRecord: async () => ({ path: 'done.img', sha256: 'c'.repeat(64) }),
  });
  assert.equal(manifest.records[0].download.path, 'done.img'); assert.equal(manifest.records[0].downloadError, undefined);
});

test('a saved failed record is retried even when GBIF no longer returns it', async () => {
  let downloads = 0;
  const manifest = await collect({ search: async () => [] }, {
    limit: 1, previousManifest: { records: [{ photoId: 'missing-from-current-page', license: 'CC BY 4.0', mediaUrl: 'https://x/old', eligibility: 'eligible', downloadError: 'interrupted' }] },
    downloadRecord: async () => { downloads += 1; return { path: 'recovered.img', sha256: 'd'.repeat(64) }; },
  });
  assert.equal(downloads, 1); assert.equal(manifest.records[0].download.path, 'recovered.img'); assert.equal(manifest.records[0].downloadError, undefined);
});

test('current rights assessment does not erase the acquisition attribution', async () => {
  const manifest = await collect({ search: async () => [{ photoId: 'attributed', license: null, creator: null, mediaUrl: 'https://x/attributed' }] }, {
    limit: 1, previousManifest: { records: [{ photoId: 'attributed', license: 'CC BY 4.0', creator: 'A. Author', mediaUrl: 'https://x/attributed', download: { path: 'kept.img', sha256: 'e'.repeat(64) } }] },
  });
  assert.equal(manifest.records[0].eligibility, 'pending'); assert.equal(manifest.records[0].license, null);
  assert.equal(manifest.records[0].acquisition.license, 'CC BY 4.0'); assert.equal(manifest.records[0].acquisition.creator, 'A. Author');
});

test('the first restart checkpoint retains a completed download and its acquisition metadata', async () => {
  const saved = { path: 'old.img', sha256: 'f'.repeat(64) }; const acquisition = { license: 'CC BY 4.0', creator: 'Original author' }; let writes = 0; let first;
  await assert.rejects(() => collect({ search: async () => [{ photoId: 'checkpointed', license: null, mediaUrl: 'https://x/checkpointed' }] }, {
    limit: 1, previousManifest: { records: [{ photoId: 'checkpointed', license: 'CC BY 4.0', mediaUrl: 'https://x/checkpointed', download: saved, acquisition }] },
    persistManifest: value => { writes += 1; if (writes === 1) first = value; else throw new Error('simulated stop'); },
  }), /simulated stop/);
  assert.equal(first.records[0].eligibility, 'pending'); assert.deepEqual(first.records[0].download, saved); assert.deepEqual(first.records[0].acquisition, acquisition);
});

test('pending current rights still allow local-only recovery of a completed image', async () => {
  let fetchDownloads = 0;
  const savedAcquisition = { license: 'CC BY 4.0', creator: 'Original author' };
  const manifest = await collect({ search: async () => [{ photoId: 'published-before-crash', license: null, mediaUrl: 'https://x/old' }] }, {
    limit: 1,
    recoverRecord: async () => ({ path: 'recovered.img', sha256: '9'.repeat(64), acquisition: savedAcquisition }),
    downloadRecord: async () => { fetchDownloads += 1; },
  });
  assert.equal(fetchDownloads, 0); assert.equal(manifest.records[0].eligibility, 'pending');
  assert.equal(manifest.records[0].download.path, 'recovered.img'); assert.deepEqual(manifest.records[0].acquisition, savedAcquisition);
});

test('conflicting licenses for one photo remain pending and block download', async () => {
  const connector = new GbifOccurrenceConnector({ minIntervalMs: 0, fetchImpl: async url => {
    if (new URL(url).pathname.endsWith('/species/match')) return { ok: true, json: async () => ({ usageKey: 123, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: 'Boletus edulis' }) };
    return { ok: true, json: async () => ({ results: [
      { key: 9, kingdom: 'Fungi', taxonKey: 123, taxonRank: 'SPECIES', scientificName: 'Boletus edulis', media: [
        { identifier: 'https://img.test/shared.jpg', type: 'StillImage', license: 'CC BY 4.0' },
        { identifier: 'https://img.test/shared.jpg', type: 'StillImage', license: 'CC BY-NC 4.0' },
      ] },
      { key: 10, kingdom: 'Fungi', taxonKey: 123, taxonRank: 'GENUS', scientificName: 'Boletus', media: [
        { identifier: 'https://img.test/shared.jpg', type: 'StillImage', license: 'CC0 1.0' },
      ] },
    ] }) };
  } });
  const rows = await connector.search({ taxa: ['Boletus edulis'], limit: 1 }); let downloads = 0;
  const manifest = await collect({ search: args => connector.search({ taxa: ['Boletus edulis'], ...args }) }, { limit: 1, downloadRecord: async () => { downloads += 1; } });
  assert.equal(rows.length, 1); assert.equal(rows[0].eligibility, 'pending'); assert.equal(manifest.records[0].eligibility, 'pending'); assert.equal(downloads, 0);
});

test('a license conflict on a later GBIF page blocks the first selected photo', async () => {
  const offsets = [];
  const connector = new GbifOccurrenceConnector({ minIntervalMs: 0, fetchImpl: async url => {
    const request = new URL(url);
    if (request.pathname.endsWith('/species/match')) return { ok: true, json: async () => ({ usageKey: 123, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: 'Boletus edulis' }) };
    const offset = Number(request.searchParams.get('offset')); offsets.push(offset);
    const occurrence = (key, mediaUrl, license) => ({ key, kingdom: 'Fungi', taxonKey: 123, taxonRank: 'SPECIES', scientificName: 'Boletus edulis', media: [{ identifier: mediaUrl, type: 'StillImage', license }] });
    const results = offset === 0
      ? [occurrence(1, 'https://img.test/conflict.jpg', 'CC BY 4.0'), ...Array.from({ length: 49 }, (_, i) => occurrence(i + 2, `https://img.test/${i}.jpg`, 'CC BY 4.0'))]
      : [occurrence(100, 'https://img.test/conflict.jpg', 'CC BY-NC 4.0')];
    return { ok: true, json: async () => ({ results, endOfRecords: offset > 0 }) };
  } });
  const rows = await connector.search({ taxa: ['Boletus edulis'], limit: 1 });
  assert.deepEqual(offsets, [0, 50]); assert.equal(rows.length, 1); assert.equal(rows[0].eligibility, 'pending');
});

test('a current pending claim blocks an older eligible checkpoint for the same media URL', async () => {
  let downloads = 0;
  const mediaUrl = 'https://img.test/shared-rights.jpg';
  const manifest = await collect({ search: async () => [{ photoId: 'new-occurrence-id', mediaUrl, license: 'PENDING: conflicting media license claims', eligibility: 'pending' }] }, {
    limit: 2,
    previousManifest: { records: [{ photoId: 'old-occurrence-id', mediaUrl, license: 'CC BY 4.0', eligibility: 'eligible', downloadError: 'interrupted' }] },
    downloadRecord: async () => { downloads += 1; },
  });
  assert.equal(downloads, 0); assert.equal(manifest.records.find(r => r.photoId === 'old-occurrence-id').eligibility, 'pending');
});

test('a license conflict found outside the capped result rows blocks the saved URL at limit one', async () => {
  let downloads = 0;
  const savedUrl = 'https://img.test/saved-conflict.jpg';
  const connector = {
    search: async () => [{ photoId: 'other-result', mediaUrl: 'https://img.test/other.jpg', license: 'CC BY 4.0' }],
    getMediaLicenseAssessment: mediaUrl => mediaUrl === savedUrl ? { eligibility: 'pending', license: 'PENDING: conflicting media license claims' } : null,
  };
  const manifest = await collect(connector, {
    limit: 1, previousManifest: { records: [{ photoId: 'saved', mediaUrl: savedUrl, license: 'CC BY 4.0', downloadError: 'interrupted' }] },
    downloadRecord: async () => { downloads += 1; },
  });
  assert.equal(downloads, 0); assert.equal(manifest.records[0].eligibility, 'pending');
});

test('approximate GBIF species matches are excluded', async () => {
  const connector = new GbifOccurrenceConnector({ minIntervalMs: 0, fetchImpl: async () => ({
    ok: true,
    json: async () => ({ usageKey: 123, rank: 'SPECIES', canonicalName: 'Nearby species' }),
  }) });
  assert.deepEqual(await connector.search({ taxa: ['Boletus edulis'], limit: 1 }), []);
});

test('GBIF rejects occurrences with imprecise rank or a different canonical name', async () => {
  const c = new GbifOccurrenceConnector({ minIntervalMs: 0, fetchImpl: async url => {
    const parsed = new URL(url);
    return { ok: true, json: async () => parsed.pathname.endsWith('/species/match')
      ? { usageKey: 123, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: 'Boletus edulis' }
      : { results: [
        { key: 1, taxonKey: 123, taxonRank: 'GENUS', scientificName: 'Boletus', media: [{ identifier: 'https://x/genus', type: 'StillImage', license: 'CC0 1.0' }] },
        { key: 2, taxonKey: 123, taxonRank: 'SPECIES', scientificName: 'Boletus pinophilus', media: [{ identifier: 'https://x/other', type: 'StillImage', license: 'CC0 1.0' }] },
      ] },
    };
  } });
  assert.deepEqual(await c.search({ taxa: ['Boletus edulis'], limit: 5 }), []);
});

test('search advances after an occurrence page with only rejected taxonomic records', async () => {
  const offsets = [];
  const connector = new GbifOccurrenceConnector({ minIntervalMs: 0, fetchImpl: async url => {
    const request = new URL(url);
    if (request.pathname.endsWith('/species/match')) return { ok: true, json: async () => ({ usageKey: 123, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: 'Boletus edulis' }) };
    const offset = Number(request.searchParams.get('offset')); offsets.push(offset);
    const record = offset === 0
      ? { key: 1, kingdom: 'Fungi', taxonKey: 123, taxonRank: 'GENUS', scientificName: 'Boletus' }
      : { key: 2, kingdom: 'Fungi', taxonKey: 123, taxonRank: 'SPECIES', scientificName: 'Boletus edulis' };
    return { ok: true, json: async () => ({ results: [{ ...record, media: [{ identifier: `https://img.test/${record.key}`, type: 'StillImage', license: 'CC BY 4.0' }] }], endOfRecords: offset > 0 }) };
  } });
  const rows = await connector.search({ taxa: ['Boletus edulis'], limit: 1 });
  assert.deepEqual(offsets, [0, 1]); assert.equal(rows.length, 1); assert.equal(rows[0].occurrenceId, '2');
});

test('search shares the 50-image budget across taxa and rejects descendant records', async () => {
  let currentName = '';
  const c = new GbifOccurrenceConnector({ minIntervalMs: 0, fetchImpl: async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/species/match')) {
      currentName = parsed.searchParams.get('name');
      return { ok: true, json: async () => ({ usageKey: GBIF_TAXA.indexOf(currentName) + 10, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: currentName }) };
    }
    const key = Number(parsed.searchParams.get('taxonKey'));
    return { ok: true, json: async () => ({ results: [
      { key: 999, taxonKey: 999, scientificName: 'descendant', media: [{ identifier: 'https://img.test/wrong', type: 'StillImage', license: 'CC0' }] },
      { key: key * 100, kingdom: 'Fungi', taxonKey: key, taxonRank: 'SPECIES', scientificName: currentName, media: Array.from({ length: 60 }, (_, i) => ({ identifier: `https://img.test/${key}/${i}`, type: 'StillImage', license: 'CC0 1.0' })) },
    ] }) };
  } });
  const rows = await c.search({ limit: 50 });
  assert.equal(rows.length, 50);
  assert.equal(new Set(rows.map(row => row.taxonKey)).size, GBIF_TAXA.length);
});
test('verifies saved image files before reporting them as complete', async () => {
  const saved = { photoId: 'cached', sourceUrl: 'https://source.test/1', mediaUrl: 'https://image.test/1', license: 'CC BY 4.0', eligibility: 'eligible', download: { path: 'old.jpg', bytes: 12, sha256: 'a'.repeat(64) } };
  let recovered = 0, downloaded = 0;
  const manifest = await collect({ search: async () => [{ ...saved }] }, {
    limit: 1,
    previousManifest: { records: [saved] },
    recoverRecord: async () => { recovered++; return null; },
    downloadRecord: async () => { downloaded++; return { path: 'new.jpg', bytes: 13, sha256: 'b'.repeat(64) }; },
  });
  assert.equal(recovered, 1);
  assert.equal(downloaded, 1);
  assert.equal(manifest.records[0].download.path, 'new.jpg');
  assert.equal(manifest.records[0].downloadError, undefined);
});

test('times out a stalled GBIF request', async () => {
  const connector = new GbifOccurrenceConnector({ minIntervalMs: 0, requestTimeoutMs: 10, fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  await assert.rejects(connector.search({ taxa: [GBIF_TAXA[0]], limit: 1 }), error => error?.name === 'AbortError');
});
