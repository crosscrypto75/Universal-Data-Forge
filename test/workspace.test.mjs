import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUfdServer } from '../src/web-app.mjs';
import { GbifOccurrenceConnector } from '../src/connectors/gbif.mjs';
import { resolveQuery } from '../src/connectors/taxonomy.mjs';

async function withStore(run) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ufd-store-'));
  async function session(callback) {
    const connector = {
      search: async ({ taxa }) =>
        taxa.map((name) => ({ photoId: name, scientificName: name, license: 'CC BY 4.0' })),
    };
    const server = createUfdServer({ dataDir, connector });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const api = async (path, body, status = 200) => {
        const response = await fetch(
          'http://127.0.0.1:' + server.address().port + '/api/' + path,
          body
            ? {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
              }
            : {},
        );
        const data = await response.json();
        assert.equal(response.status, status, JSON.stringify(data));
        return data;
      };
      await callback(api);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
  try {
    await run(session, dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

test('projects, dataset membership, settings and history survive a server restart', () =>
  withStore(async (session, dir) => {
    await session(async (api) => {
      const { projects } = await api('workspace', { action: 'project', name: 'Europe' });
      await api('workspace', {
        action: 'dataset',
        folder: 'Wildlife',
        name: 'Mammals',
        project: projects[0].id,
      });
      await api('workspace', { action: 'project', name: 'Europe 2', id: projects[0].id });
      await api('workspace', {
        action: 'settings',
        theme: 'light',
        language: 'en',
        limit: 8,
        license: 'by',
        folder: 'Wildlife',
      });
      const response = await api('search', {
        query: 'Photos de Vulpes vulpes',
        limit: 8,
        license: 'by',
      });
      assert.deepEqual(response.taxa, ['Vulpes vulpes']);
    });
    await mkdir(join(dir, 'Wildlife'));
    const manifest = {
      records: [
        {
          source: 'GBIF',
          occurrenceId: '98',
          license: 'CC BY 4.0',
          download: { sha256: 'f'.repeat(64) },
        },
      ],
    };
    await writeFile(join(dir, 'Wildlife', 'manifest.json'), JSON.stringify(manifest));
    await session(async (api) => {
      const data = await api('workspace');
      assert.equal(data.settings.language, 'en');
      assert.equal(data.settings.limit, 8);
      assert.equal(data.projects[0].name, 'Europe 2');
      assert.equal(data.datasets[0].project, data.projects[0].id);
      assert.equal(data.datasets[0].downloaded, 1);
      assert.deepEqual(await api('manifest?folder=Wildlife'), manifest);
      assert.equal(data.history[0].query, 'Photos de Vulpes vulpes');
      assert.equal(
        (await api('workspace', { action: 'forget', id: data.history[0].id })).history.length,
        0,
      );
      assert.deepEqual(await api('jobs'), []);
    });
  }));

test('connector availability and dataset paths are enforced by the server', () =>
  withStore(async (session) => {
    await session(async (api) => {
      await api('workspace', { action: 'source', name: 'Wikimedia Commons', enabled: true }, 400);
      await api('workspace', { action: 'dataset', folder: '../outside', name: 'Outside' }, 400);
      await api('manifest?folder=..', undefined, 400);
      await api(
        'workspace',
        { action: 'dataset', folder: 'Nature', name: 'Plants', project: 'missing' },
        400,
      );
      await api('workspace', { action: 'source', name: 'GBIF', enabled: false });
    });
    await session(async (api) => {
      await api('search', { query: 'Quercus robur' }, 400);
      await api('workspace', { action: 'source', name: 'GBIF', enabled: true });
      assert.equal((await api('search', { query: 'Quercus robur' })).records.length, 1);
    });
  }));

test('GBIF supports non-fungal species, checks kingdom, exact match and media claims', async () => {
  const cepes = await resolveQuery('photos de cèpes', async () => ({
    results: [
      {
        key: 5954958,
        rank: 'SPECIES',
        kingdom: 'Fungi',
        taxonomicStatus: 'ACCEPTED',
        canonicalName: 'Boletus edulis',
        vernacularNames: [{ language: 'fra', vernacularName: 'Cèpe' }],
      },
    ],
  }));
  assert.deepEqual(
    cepes.map((item) => item.name),
    ['Boletus edulis'],
  );
  const canonicalName = 'Quercus robur';
  const media = {
    type: 'StillImage',
    identifier: 'https://example.org/oak.jpg',
    license: 'CC BY 4.0',
  };
  const row = {
    key: 1,
    kingdom: 'Plantae',
    canonicalName,
    taxonKey: 4,
    taxonRank: 'SPECIES',
    media: [media],
  };
  let matchType = 'EXACT';
  const connector = new GbifOccurrenceConnector({
    minIntervalMs: 0,
    fetchImpl: async (url) =>
      Response.json(
        String(url).includes('species/match')
          ? { kingdom: 'Plantae', canonicalName, rank: 'SPECIES', usageKey: 4, matchType }
          : {
              endOfRecords: true,
              results: [
                row,
                {
                  ...row,
                  key: 2,
                  kingdom: 'Animalia',
                  media: [{ ...media, identifier: 'https://example.org/other.jpg' }],
                },
              ],
            },
      ),
  });
  const search = () => connector.search({ taxa: [canonicalName] });
  const results = await search();
  assert.equal(results.length, 1);
  assert.equal(results[0].kingdom, 'Plantae');
  row.media.push({ ...media, license: 'CC BY-NC 4.0' });
  assert.equal((await search())[0].eligibility, 'pending');
  matchType = 'FUZZY';
  await assert.rejects(search, /unknownTaxon/);
});
