import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createUfdServer } from '../src/web-app.mjs';
import { GbifOccurrenceConnector } from '../src/connectors/gbif.mjs';

async function session(options, run) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ufd-controls-'));
  const server = createUfdServer({ ...options, dataDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const api = async (path, input, expected = 200) => {
      const res = await fetch(
        'http://127.0.0.1:' + server.address().port + '/api/' + path,
        input
          ? {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(input),
            }
          : {},
      );
      const data = await res.json();
      assert.equal(res.status, expected, JSON.stringify(data));
      return data;
    };
    await run(api, dataDir);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
}

test(
  'stop at record boundary preserves prior manifest entries and completed downloads',
  { timeout: 10000 },
  async () => {
    const started = Promise.withResolvers(),
      release = Promise.withResolvers();
    const rows = ['a', 'b', 'c'].map((photoId) => ({
      photoId,
      license: 'CC BY 4.0',
      mediaUrl: 'https://example.org/' + photoId,
    }));
    const seen = [];
    await session(
      {
        connector: { search: async () => rows },
        recover: async () => null,
        download: async (r) => {
          seen.push(r.photoId);
          started.resolve();
          await release.promise;
          return { path: 'a.img', sha256: 'a'.repeat(64), bytes: 7 };
        },
      },
      async (api, dir) => {
        const path = join(dir, 'manifest.json');
        const first = { ...rows[0] },
          previous = { ...rows[1], creator: 'original author' };
        await writeFile(path, JSON.stringify({ records: [first, previous] }));
        const { searchId } = await api('search', {
          query: 'Vulpes vulpes',
          limit: 3,
          license: 'by',
        });
        const job = await api('downloads', { searchId, photoIds: ['a', 'b', 'c'] }, 202);
        const route = 'jobs/' + job.id;
        try {
          await started.promise;
          assert.equal((await api(route + '/stop', {}, 202)).stopRequested, true);
        } finally {
          release.resolve();
        }
        let result;
        for (let i = 0; i < 100; i++) {
          result = await api(route);
          if (result.status !== 'running') break;
          await delay(10);
        }
        assert.equal(result.status, 'stopped');
        assert.equal(result.completed, 1);
        assert.equal(result.limit, 3);
        assert.equal(result.license, 'by');
        const records = JSON.parse(await readFile(path, 'utf8')).records;
        assert.equal(records.length, 2);
        assert.equal(records.find((r) => r.photoId === seen[0]).download.bytes, 7);
        assert.deepEqual(seen, ['a']);
        assert.deepEqual(
          records.find((r) => r.photoId === 'b'),
          previous,
        );
        assert.equal(
          records.some((r) => r.photoId === 'c'),
          false,
        );
        await api(route + '/stop', {}, 409);
      },
    );
  },
);

test('probe uses the guarded provider without replacing the reviewed media assessment', async () => {
  let count = 0;
  const provider = new GbifOccurrenceConnector({
    minIntervalMs: 0,
    fetchImpl: async (url) => {
      count++;
      const u = new URL(url);
      assert.equal(u.origin, 'https://api.gbif.org');
      return Response.json(
        u.pathname.endsWith('/match')
          ? { canonicalName: 'Vulpes vulpes', usageKey: 17, rank: 'SPECIES', kingdom: 'Animalia' }
          : {
              endOfRecords: true,
              results: [
                {
                  key: 4,
                  taxonRank: 'SPECIES',
                  taxonKey: 17,
                  kingdom: 'Animalia',
                  canonicalName: 'Vulpes vulpes',
                  media: [
                    {
                      type: 'StillImage',
                      identifier: 'https://example.org/fox.jpg',
                      license: 'CC BY 4.0',
                    },
                  ],
                },
              ],
            },
      );
    },
  });
  await session({ connector: provider }, async (api) => {
    const { records } = await api('search', { query: 'Vulpes vulpes' });
    assert.equal((await api('connectors/check', { source: 'GBIF' })).sample, 'Vulpes vulpes');
    assert.equal(provider.getMediaLicenseAssessment(records[0].mediaUrl).eligibility, 'eligible');
    await api('workspace', { action: 'source', name: 'GBIF', enabled: false });
    await api('connectors/check', { source: 'GBIF' }, 400);
    await api('connectors/check', { source: 'iNaturalist' }, 400);
    assert.equal(count, 3);
  });
});

test('appearance changes do not replace saved collection defaults or re-enable search history', async () => {
  await session({ connector: { search: async () => [] } }, async (api) => {
    await api('search', { query: 'Vulpes vulpes' });
    const defaults = {
      theme: 'light',
      language: 'en',
      folder: 'Wildlife',
      license: 'cc0',
      limit: 7,
      historyEnabled: false,
    };
    await api('workspace', { action: 'settings', ...defaults });
    await api('workspace', { action: 'appearance', language: 'fr', theme: 'dark' });
    await api('search', { query: 'Quercus robur' });
    const state = await api('workspace');
    assert.deepEqual(state.settings, { ...defaults, language: 'fr', theme: 'dark' });
    assert.deepEqual(
      state.history.map((h) => h.query),
      ['Vulpes vulpes'],
    );
    await api('workspace', { action: 'appearance', language: 'xx', theme: 'dark' }, 400);
  });
});
