import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaConnector } from '../src/connectors/media.mjs';
import { createUfdServer } from '../src/web-app.mjs';
import { classifyLicense } from '../src/connectors/gbif.mjs';

const license = 'https://creativecommons.org/licenses/by/4.0/';
const entry = {
  id: 'img',
  title: 'Bridge',
  url: 'https://images.example.org/bridge.jpg',
  creator: 'Artist',
  foreign_landing_url: 'https://example.org/bridge',
  license: 'by',
  license_version: '4.0',
  license_url: license,
};
function page(overrides = {}) {
  const values = {
    License: 'cc-by-4.0',
    LicenseShortName: 'CC BY 4.0',
    LicenseUrl: license,
    Artist: '<a href="#">A. Artist</a>',
    Restrictions: '',
    ...overrides,
  };
  return {
    pageid: 41,
    ns: 6,
    title: 'File:Bridge.jpg',
    imageinfo: [
      {
        mime: 'image/jpeg',
        url: 'https://upload.wikimedia.org/wikipedia/commons/b/b2/Bridge.jpg',
        descriptionurl: 'https://commons.wikimedia.org/wiki/File:Bridge.jpg',
        extmetadata: Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value }])),
      },
    ],
  };
}
const opts = { limit: 5, acceptLicense: () => true };
function client(name, reply) {
  return new MediaConnector(name, {
    minIntervalMs: 0,
    fetchImpl: async (url) => Response.json(reply(new URL(url))),
  });
}
test('Commons validates license evidence, text attribution and embedded errors', async () => {
  let data = { query: { pages: [page()] } };
  const api = client('Wikimedia Commons', (url) => {
    assert.equal(url.hostname, 'commons.wikimedia.org');
    assert.equal(url.searchParams.get('gsrnamespace'), '6');
    return data;
  });
  const {
    records: [r],
  } = await api.search('bridge', opts);
  assert.equal(r.source, 'Wikimedia Commons');
  assert.equal(r.creator, 'A. Artist');
  assert.equal(r.license, license);
  for (const change of [
    { Restrictions: 'personality rights' },
    { License: 'cc-by-nc-4.0' },
    { LicenseUrl: '' },
    { Artist: '' },
    { LicenseShortName: 'CC BY-NC 4.0' },
  ]) {
    data = { query: { pages: [page(change)] } };
    assert.equal((await api.search('bridge', opts)).records[0].eligibility, 'pending');
  }
  data = { error: { info: 'Temporarily unavailable' } };
  await assert.rejects(api.search('bridge', opts), /Temporarily unavailable/);
});

test('Openverse bounds anonymous searches, rejects unsafe links and reconciles conflicts before filtering', async () => {
  const api = client('Openverse', (url) => {
    assert.equal(url.hostname, 'api.openverse.org');
    assert.equal(url.searchParams.get('page_size'), '20');
    assert.equal(url.searchParams.get('q'), 'a & b');
    return {
      results: [
        entry,
        { ...entry, id: 'collision', url: entry.url + '#fragment', license: 'by-nc' },
        { ...entry, id: 'bad', foreign_landing_url: 'javascript:alert(1)' },
        { ...entry, id: 'svg', url: 'https://example.org/bad.svg' },
        { ...entry, id: 'mismatch', license_version: '3.0', url: 'https://example.org/other.jpg' },
      ],
    };
  });
  const { records } = await api.search('a & b', { ...opts, limit: 50 });
  assert.equal(records.length, 2);
  assert.ok(records.every((r) => r.eligibility === 'pending'));
  assert.equal(api.getMediaLicenseAssessment(entry.url).eligibility, 'pending');
  const filtered = await api.search('a & b', {
    limit: 50,
    acceptLicense: (value) => classifyLicense(value) === 'eligible',
  });
  assert.equal(filtered.records.length, 0);
});

test('provider checks do not replace reviewed rights or bypass source switches', async () => {
  const calls = [];
  const server = createUfdServer({
    fetchImpl: async (u) => {
      const url = new URL(u);
      calls.push(url);
      if (url.hostname === 'commons.wikimedia.org')
        return Response.json({ query: { pages: [page()] } });
      assert.equal(url.hostname, 'api.openverse.org');
      return Response.json({ results: [entry] });
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + server.address().port + '/api/';
    const post = (path, input) =>
      fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
    for (const source of ['Openverse', 'Wikimedia Commons']) {
      const request = { source, query: 'bridge', license: 'by', type: 'image' };
      const { records, searchId } = await (await post('search', request)).json();
      assert.equal(records[0].source, source);
      assert.equal(records[0].eligibility, 'eligible');
      assert.equal((await post('connectors/check', { source })).status, 200);
      await post('workspace', { action: 'source', name: source, enabled: false });
      assert.equal((await post('search', request)).status, 400);
      assert.equal(
        (await post('downloads', { searchId, photoIds: [records[0].photoId] })).status,
        400,
      );
      assert.equal(
        (
          await fetch(
            base + 'previews/' + encodeURIComponent(records[0].photoId) + '?searchId=' + searchId,
          )
        ).status,
        404,
      );
    }
    assert.equal(calls.length, 4);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
test('provider cooldown honors Retry-After without sending another request', async () => {
  let requests = 0;
  const api = new MediaConnector('Openverse', {
    minIntervalMs: 0,
    fetchImpl: async () => {
      requests++;
      return new Response('limit', { status: 429, headers: { 'retry-after': '90' } });
    },
  });
  await assert.rejects(api.probe(), /429/);
  await assert.rejects(api.probe(), /429/);
  assert.equal(requests, 1);
});
