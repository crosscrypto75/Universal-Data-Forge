import test from 'node:test';
import assert from 'node:assert/strict';
import { HuggingFace } from '../src/connectors/hugging-face.mjs';

test('Hugging Face never forwards a read token to the file CDN', async () => {
  const seen = [];
  const connector = new HuggingFace(async (url, options) => {
    seen.push([url.hostname, options.headers.authorization]);
    if (url.hostname === 'huggingface.co')
      return new Response(null, { status: 302, headers: { location: 'https://cdn-lfs.hf.co/artifact' } });
    return new Response('data');
  }, 'fixture-token');
  const response = await connector.fetchFile('https://huggingface.co/team/model/resolve/revision/a', {}, () => {});
  assert.equal(await response.text(), 'data');
  assert.deepEqual(seen, [['huggingface.co', 'Bearer fixture-token'], ['cdn-lfs.hf.co', undefined]]);
});

test('Hugging Face refuses unexpected file redirects before network access', async () => {
  const connector = new HuggingFace(async (url) => {
    assert.equal(url.hostname, 'huggingface.co');
    return new Response(null, { status: 302, headers: { location: 'https://example.org/artifact' } });
  }, 'fixture-token');
  await assert.rejects(connector.fetchFile('https://huggingface.co/team/model/resolve/revision/a', {}, () => {}),
    /Unexpected Hugging Face download origin/);
});
