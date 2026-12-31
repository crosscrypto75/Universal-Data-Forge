import assert from 'node:assert/strict';
import test from 'node:test';
import { MediaConnector } from '../src/connectors/media.mjs';
import { matchesMediaHeader } from '../src/collection/types.mjs';

test('Openverse queries audio and uses the extension of the served file', async () => {
  const connector = new MediaConnector('Openverse', { fetchImpl: async (url) => {
    assert.equal(url.pathname, '/v1/audio/');
    return Response.json({ results: [{
      id: 'sample', title: 'Field recording', url: 'https://example.org/sound.ogg',
      foreign_landing_url: 'https://example.org/item', creator: 'Author',
      license: 'by', license_version: '4.0', license_url: 'https://creativecommons.org/licenses/by/4.0/',
      filesize: 20,
    }] });
  } });
  const result = await connector.search('field recording', { type: 'audio', limit: 1, acceptLicense: Boolean });
  assert.equal(result.records[0].extension, 'ogg');
  assert.equal(result.records[0].size, undefined);
  assert.equal(result.records[0].reportedSize, 20);
});

test('Ogg media inspection distinguishes an audio stream from a Theora video stream', () => {
  const audio = Buffer.from('OggS' + '\0'.repeat(24) + 'OpusHead');
  const video = Buffer.from('OggS' + '\0'.repeat(24) + '\u0080theora');
  assert.equal(matchesMediaHeader('audio', 'opus', audio), true);
  assert.equal(matchesMediaHeader('audio', 'ogg', video), false);
  assert.equal(matchesMediaHeader('video', 'ogv', video), true);
  assert.equal(matchesMediaHeader('video', 'ogv', audio), false);
});
