import test from 'node:test';
import assert from 'node:assert/strict';
import { GbifOccurrenceConnector, classifyLicense } from '../src/connectors/gbif.mjs';
import { registryFor } from '../src/connectors/registry.mjs';
import { exactSpecies, resolveQuery } from '../src/connectors/taxonomy.mjs';
import { createUfdServer } from '../src/web-app.mjs';

const canonicalName = 'Rubroboletus satanas',
  key = 7722553;
const accepted = {
  usageKey: key,
  canonicalName,
  rank: 'SPECIES',
  kingdom: 'Fungi',
  status: 'ACCEPTED',
  matchType: 'EXACT',
};
const old = {
  ...accepted,
  usageKey: 5954954,
  canonicalName: 'Boletus satanas',
  status: 'SYNONYM',
  acceptedUsageKey: key,
  speciesKey: key,
  species: canonicalName,
};
const row = {
  ...accepted,
  key,
  taxonomicStatus: 'ACCEPTED',
  vernacularNames: [
    { language: 'fra', vernacularName: 'Bolet satan, Cèpe du diable' },
    { language: 'eng', vernacularName: "Devil's Bolete" },
  ],
};
const alias = {
  ...old,
  key: old.usageKey,
  taxonomicStatus: 'HOMOTYPIC_SYNONYM',
  acceptedKey: key,
  vernacularNames: row.vernacularNames,
};
const filters = { limit: 5, acceptLicense: (v) => classifyLicense(v) === 'eligible' };

function fixture() {
  const calls = [];
  const provider = new GbifOccurrenceConnector({
    minIntervalMs: 0,
    fetchImpl: async (url) => {
      const u = new URL(url);
      calls.push(u);
      assert.equal(u.origin, 'https://api.gbif.org');
      const p = u.searchParams;
      if (u.pathname.endsWith('/species/match')) {
        assert.equal(p.get('strict'), 'true');
        const name = p.get('name');
        return Response.json(
          name === canonicalName
            ? accepted
            : name === old.canonicalName
              ? old
              : { ...accepted, matchType: 'FUZZY' },
        );
      }
      if (u.pathname.endsWith('/species/search')) {
        assert.equal(p.get('rank'), 'SPECIES');
        const query = p.get('q');
        const other = {
          ...row,
          key: 12,
          canonicalName: 'Boletus edulis',
          vernacularNames: [{ language: 'fra', vernacularName: 'Bolet comestible' }],
        };
        const values = ['bolet satan', "devil's bolete", 'bolet sat*'].includes(query)
          ? [row, alias]
          : query === 'bolet'
            ? [row, other, alias]
            : [];
        return Response.json({ results: values });
      }
      assert.ok(u.pathname.endsWith('/occurrence/search'));
      assert.equal(p.get('taxonKey'), String(key));
      const image = (id, license) => ({
        type: 'StillImage',
        identifier: 'https://example.org/' + id + '.jpg',
        license,
      });
      const record = {
        key: 100,
        taxonKey: key,
        kingdom: 'Fungi',
        taxonRank: 'SPECIES',
        canonicalName,
        media: [
          image('safe', 'CC BY 4.0'),
          image('pending', 'CC BY-NC 4.0'),
          image('mixed', 'CC BY 4.0'),
        ],
      };
      return Response.json({
        endOfRecords: true,
        results: [
          record,
          { ...record, taxonKey: old.usageKey, media: [image('wrong-key', 'CC BY 4.0')] },
          {
            ...record,
            canonicalName: old.canonicalName,
            media: [image('wrong-name', 'CC BY 4.0')],
          },
          { ...record, taxonRank: 'GENUS', media: [image('mixed', 'CC BY-NC 4.0')] },
        ],
      });
    },
  });
  return { provider, calls, search: registryFor(provider).get('GBIF').search };
}

for (const input of [
  canonicalName,
  old.canonicalName,
  'Bolet satan',
  'Bolet de Satan',
  'PHOTOS DE BÔLET DE SATAN',
  'Devil’s bolete',
]) {
  test(input + ' resolves to the accepted taxon with strict media checks', async () => {
    const { search, provider } = fixture();
    const result = await search(input, filters);
    assert.deepEqual(result.taxa, [canonicalName]);
    assert.deepEqual(
      result.records.map((r) => r.mediaUrl),
      ['https://example.org/safe.jpg'],
    );
    assert.equal(
      provider.getMediaLicenseAssessment('https://example.org/mixed.jpg').eligibility,
      'pending',
    );
  });
}

test('ambiguous and approximate names require selection before collecting', async () => {
  const { provider, calls } = fixture();
  const server = createUfdServer({ connector: provider });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const post = async (query, taxonKey) =>
      fetch('http://127.0.0.1:' + server.address().port + '/api/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, taxonKey, license: 'eligible' }),
      });
    const vague = await (await post('bolet')).json();
    assert.equal(vague.choices.length, 2);
    assert.equal(vague.searchId, undefined);
    const typo = await (await post('bolet satam')).json();
    assert.deepEqual(
      typo.choices.map((c) => c.key),
      [key],
    );
    assert.equal((await post(canonicalName, 1234)).status, 400);
    assert.ok(!calls.some((u) => u.pathname.includes('/occurrence/')));
    const chosen = await (await post(typo.choices[0].name, typo.choices[0].key)).json();
    assert.equal(chosen.records.length, 1);
    assert.equal(chosen.records[0].taxonKey, key);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('reject inconsistent synonym targets, approximate matches and incorrect rank', async () => {
  for (const bad of [
    { usageKey: 7 },
    { kingdom: 'Plantae' },
    { rank: 'GENUS' },
    { matchType: 'FUZZY' },
    { status: 'DOUBTFUL' },
    { canonicalName: 'Other name' },
  ]) {
    const responses = [old, { ...accepted, ...bad }];
    assert.equal(await exactSpecies(old.canonicalName, async () => responses.shift()), null);
  }
});

test('French gender variation, accents and plurals use GBIF names from the response', async () => {
  const hits = await resolveQuery('LACTAIRE DÉLICIEUX', async (path) => ({
    results: path.includes('lactaire+delic*')
      ? [
          {
            ...row,
            key: 5248629,
            canonicalName: 'Lactarius deliciosus',
            vernacularNames: [{ language: 'fra', vernacularName: 'Lactaire délicieuse' }],
          },
        ]
      : [],
  }));
  assert.equal(hits[0].name, 'Lactarius deliciosus');
  assert.equal(hits[0].score, 0);
  const plural = await resolveQuery('bolets bais', async () => ({
    results: [
      {
        ...row,
        key: 7832732,
        canonicalName: 'Imleria badia',
        vernacularNames: [{ language: 'fra', vernacularName: 'Bolet bai' }],
      },
    ],
  }));
  assert.equal(plural[0].score, 0);
});
