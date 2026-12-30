import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createUfdServer } from '../src/web-app.mjs';
import { GbifOccurrenceConnector } from '../src/connectors/gbif.mjs';

async function withServer(options, run) {
  const server = createUfdServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}
const json = (base, path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('serves a disclosed local UI and searches through the injected connector with a hard cap', async () => {
  const requests = [];
  const connector = { search: async options => { requests.push(options); return [{ photoId: 'ok', scientificName: 'Boletus edulis', license: 'CC BY 4.0', identification: { status: 'unverified' } }]; } };
  await withServer({ connector }, async base => {
    const page = await fetch(base); const html = await page.text();
    assert.equal(page.status, 200); assert.match(html, /\.\/data\//); assert.match(html, /en attente/);
    assert.match(html, /prefers-color-scheme:dark/); assert.match(html, /id="theme"/); assert.match(html, /aria-pressed="false"/);
    assert.match(html, /@media\(max-width:760px\)/); assert.match(html, /prefers-reduced-motion:reduce/);
    assert.match(html, /@media\(prefers-reduced-transparency:reduce\)/);
    assert.match(html, /&Agrave; venir/); assert.match(html, /GBIF/); assert.match(html, /id="download"/);
    assert.doesNotMatch(html, /184 532|324 membres|12 480 \/ 17 200/);
    assert.match(html, /@supports not \(\(backdrop-filter:blur\(1px\)\)/);
    assert.match(html, /id="search"/); assert.match(html, /id="download"/); assert.match(html, /aria-live="polite"/);
    assert.match(html, /id="job-results"/); assert.match(html, /summary>D&eacute;tails de t&eacute;l&eacute;chargement par photo/);
    const result = await json(base, '/api/search', { limit: 500 });
    assert.equal(result.status, 400);
    const response = await json(base, '/api/search', { limit: 50 }); const payload = await response.json();
    assert.equal(response.status, 200); assert.deepEqual(requests[0].taxa.length, 6); assert.equal(requests[0].limit, 50);
    assert.equal(payload.records[0].eligibility, 'eligible'); assert.equal(payload.records[0].identification.status, 'unverified');
  });
});

test('HTTP search uses an injected GBIF fetch and keeps the configured taxon boundary', async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(new URL(url));
    if (String(url).includes('/species/match')) return { ok: true, json: async () => ({ usageKey: 42, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: 'Boletus edulis' }) };
    return { ok: true, json: async () => ({ results: [{ key: 7, kingdom: 'Fungi', scientificName: 'Boletus edulis', canonicalName: 'Boletus edulis', taxonRank: 'SPECIES', taxonKey: 42, media: [{ identifier: 'https://fixture.test/photo.jpg', type: 'StillImage', license: 'CC BY 4.0' }] }], endOfRecords: true }) };
  };
  await withServer({ fetchImpl }, async base => {
    const response = await json(base, '/api/search', { limit: 1 }); const payload = await response.json();
    assert.equal(response.status, 200); assert.equal(payload.records.length, 1);
    assert.equal(payload.records[0].occurrenceId, '7'); assert.equal(payload.records[0].eligibility, 'eligible');
  });
  assert.equal(calls.length, 7);
  assert.ok(calls.every(url => url.origin === 'https://api.gbif.org'));
  assert.ok(calls.filter(url => url.pathname.endsWith('/occurrence/search')).every(url => url.searchParams.get('taxonKey') === '42'));
});

test('rejects pending and unsearched records and runs selected downloads into the temporary data folder', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-web-'));
  const seen = [];
  const connector = { search: async () => [
    { photoId: 'allowed', license: 'CC BY 4.0', mediaUrl: 'https://fixture.test/a', scientificName: 'Boletus edulis' },
    { photoId: 'pending', license: 'CC BY-NC 4.0', mediaUrl: 'https://fixture.test/b' },
  ] };
  try {
    await withServer({ connector, dataDir: dir, download: async (record, options) => { seen.push(record.photoId); assert.match(options.destination, /downloads/); return { path: options.destination, bytes: 12, sha256: 'a'.repeat(64) }; } }, async base => {
      const search = await (await json(base, '/api/search', { limit: 50 })).json();
      assert.equal((await (await json(base, '/api/downloads', { searchId: search.searchId, photoIds: ['pending'] })).json()).error.includes('eligible'), true);
      assert.equal((await json(base, '/api/downloads', { searchId: search.searchId, photoIds: ['unknown'] })).status, 400);
      const started = await json(base, '/api/downloads', { searchId: search.searchId, photoIds: ['allowed'] });
      assert.equal(started.status, 202); const job = await started.json();
      let final;
      for (let i = 0; i < 50; i++) { final = await (await fetch(`${base}/api/jobs/${job.id}`)).json(); if (final.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
      assert.equal(final.status, 'complete'); assert.equal(final.completed, 1); assert.equal(final.results[0].eligibility, 'eligible');
      assert.deepEqual(seen, ['allowed']);
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
      assert.equal(manifest.records[0].photoId, 'allowed');
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('reports per-image progress while a download job is still running', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-progress-'));
  let finishSecond;
  const secondGate = new Promise(resolve => { finishSecond = resolve; });
  let secondStarted;
  const started = new Promise(resolve => { secondStarted = resolve; });
  const connector = { search: async () => [
    { photoId: 'one', license: 'CC BY 4.0', mediaUrl: 'https://fixture.test/one' },
    { photoId: 'two', license: 'CC BY 4.0', mediaUrl: 'https://fixture.test/two' },
  ] };
  try {
    await withServer({ connector, dataDir: dir, download: async record => {
      if (record.photoId === 'two') { secondStarted(); await secondGate; }
      return { path: record.photoId, bytes: 10, sha256: 'b'.repeat(64) };
    } }, async base => {
      const search = await (await json(base, '/api/search', { limit: 2 })).json();
      const response = await json(base, '/api/downloads', { searchId: search.searchId, photoIds: ['one', 'two'] });
      const job = await response.json();
      await started;
      const progress = await (await fetch(base + '/api/jobs/' + job.id)).json();
      assert.equal(progress.status, 'running');
      assert.equal(progress.completed, 1);
      assert.equal(progress.results.length, 1);
      finishSecond();
      let final;
      for (let i = 0; i < 50; i++) { final = await (await fetch(base + '/api/jobs/' + job.id)).json(); if (final.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
      assert.equal(final.status, 'complete');
      assert.equal(final.completed, 2);
    });
  } finally { finishSecond(); await rm(dir, { recursive: true, force: true }); }
});

test('downloads eligible GBIF media to disk and never fetches a pending image', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-real-download-'));
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
  const imageRequests = [];
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/species/match')) {
      const name = url.searchParams.get('name');
      return new Response(JSON.stringify(name === 'Boletus edulis'
        ? { usageKey: 42, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: name }
        : { usageKey: 100, rank: 'GENUS', kingdom: 'Fungi', canonicalName: name }), { status: 200 });
    }
    if (url.pathname.endsWith('/occurrence/search')) return new Response(JSON.stringify({ results: [{
      key: 7, kingdom: 'Fungi', scientificName: 'Boletus edulis', canonicalName: 'Boletus edulis',
      taxonRank: 'SPECIES', taxonKey: 42, media: [
        { identifier: 'https://fixture.test/eligible.png', type: 'StillImage', license: 'CC BY 4.0' },
        { identifier: 'https://fixture.test/pending.png', type: 'StillImage', license: 'CC BY-NC 4.0' },
      ],
    }], endOfRecords: true }), { status: 200 });
    imageRequests.push(url.href);
    return new Response(image, { status: 200, headers: { etag: '"fixture-v1"' } });
  };
  const connector = new GbifOccurrenceConnector({ fetchImpl, minIntervalMs: 0 });
  try {
    await withServer({ connector, dataDir: dir }, async base => {
      const search = await (await json(base, '/api/search', { limit: 50 })).json();
      const eligible = search.records.find(record => record.eligibility === 'eligible');
      const pending = search.records.find(record => record.eligibility === 'pending');
      assert.ok(eligible && pending);
      assert.match(await (await fetch(base)).text(), /createElement\('img'\)/);
      const denied = await json(base, '/api/downloads', { searchId: search.searchId, photoIds: [pending.photoId] });
      assert.equal(denied.status, 400);
      assert.deepEqual(imageRequests, []);
      const start = await json(base, '/api/downloads', { searchId: search.searchId, photoIds: [eligible.photoId] });
      assert.equal(start.status, 202);
      const job = await start.json();
      let final;
      for (let i = 0; i < 100; i++) { final = await (await fetch(base + '/api/jobs/' + job.id)).json(); if (final.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
      assert.equal(final.status, 'complete');
      assert.equal(imageRequests.length, 1);
      assert.match(imageRequests[0], /eligible\.png$/);
      const record = final.results[0];
      const bytes = await readFile(record.download.path);
      assert.deepEqual(bytes, image);
      assert.match(record.download.sha256, /^[a-f0-9]{64}$/);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('serializes new searches behind active collection so rights cannot change mid-download', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-serialized-'));
  let searches = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  let downloading;
  const started = new Promise(resolve => { downloading = resolve; });
  const record = { photoId: 'serial', license: 'CC BY 4.0', mediaUrl: 'https://fixture.test/serial' };
  const connector = {
    search: async () => { searches++; return [{ ...record, license: searches === 1 ? 'CC BY 4.0' : 'CC BY-NC 4.0' }]; },
    getMediaLicenseAssessment: () => searches === 1
      ? { eligibility: 'eligible', license: 'CC BY 4.0' }
      : { eligibility: 'pending', license: 'CC BY-NC 4.0' },
  };
  try {
    await withServer({ connector, dataDir: dir, download: async () => { downloading(); await gate; return { path: 'done', bytes: 1, sha256: 'c'.repeat(64) }; } }, async base => {
      const search = await (await json(base, '/api/search', { limit: 1 })).json();
      const start = await json(base, '/api/downloads', { searchId: search.searchId, photoIds: ['serial'] });
      const job = await start.json();
      await started;
      const nextSearch = json(base, '/api/search', { limit: 1 });
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(searches, 1);
      release();
      let final;
      for (let i = 0; i < 50; i++) { final = await (await fetch(base + '/api/jobs/' + job.id)).json(); if (final.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
      assert.equal(final.status, 'complete');
      await nextSearch;
      assert.equal(searches, 2);
    });
  } finally { release(); await rm(dir, { recursive: true, force: true }); }
});
test('rechecks selection after a queued search changes its license to pending', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-rights-race-'));
  let calls = 0, release, downloads = 0, signalSearch;
  const pendingSearch = new Promise(resolve => { release = resolve; });
  const searchStarted = new Promise(resolve => { signalSearch = resolve; });
  const eligible = { photoId: 'changing', license: 'CC BY 4.0', mediaUrl: 'https://fixture.test/changing' };
  const connector = { search: async () => {
    calls++;
    if (calls === 1) return [{ ...eligible }];
    signalSearch();
    await pendingSearch;
    return [{ ...eligible, license: 'CC BY-NC 4.0' }];
  } };
  try {
    await withServer({ connector, dataDir: dir, download: async () => { downloads++; return { path: 'unexpected', bytes: 1, sha256: 'd'.repeat(64) }; } }, async base => {
      const first = await (await json(base, '/api/search', { limit: 1 })).json();
      const queuedSearch = json(base, '/api/search', { limit: 1 });
      await searchStarted;
      const accepted = await json(base, '/api/downloads', { searchId: first.searchId, photoIds: ['changing'] });
      assert.equal(accepted.status, 202);
      const job = await accepted.json();
      release();
      await queuedSearch;
      let final;
      for (let i = 0; i < 50; i++) { final = await (await fetch(base + '/api/jobs/' + job.id)).json(); if (final.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
      assert.equal(final.status, 'error');
      assert.match(final.error, /license changed/i);
      assert.equal(downloads, 0);
    });
  } finally { release(); await rm(dir, { recursive: true, force: true }); }
});
test('rejects a stale reviewed search when an eligible license changes to different terms', async () => {
  let searches = 0;
  const connector = { search: async () => [{ photoId: 'terms', mediaUrl: 'https://fixture.test/terms.png', license: ++searches === 1 ? 'CC BY 4.0' : 'CC BY-SA 4.0' }] };
  await withServer({ connector }, async base => {
    const first = await (await json(base, '/api/search', { limit: 1 })).json();
    const current = await (await json(base, '/api/search', { limit: 1 })).json();
    assert.equal(current.records[0].license, 'CC BY-SA 4.0');
    const stale = await json(base, '/api/downloads', { searchId: first.searchId, photoIds: ['terms'] });
    assert.equal(stale.status, 409);
    assert.match((await stale.json()).error, /review the current license/);
  });
});
test('browser UI selects only eligible photos and polls visible progress', async () => {
  const connector = { search: async () => [{
    photoId: 'eligible-ui', scientificName: 'Boletus edulis', mediaUrl: 'https://fixture.test/ui.png',
    occurrenceId: '77', license: 'CC BY 4.0', identification: { status: 'unverified' }, eligibility: 'eligible',
  }, { photoId: 'pending-ui', scientificName: 'Boletus edulis', mediaUrl: 'https://fixture.test/pending.png',
    occurrenceId: '78', license: 'CC BY-NC 4.0', eligibility: 'pending' }] };
  await withServer({ connector }, async base => {
    const html = await (await fetch(base)).text();
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script);
    class Element {
      constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.attributes = {}; this.dataset = {}; this.checked = false; this.disabled = false; this.hidden = false; this.textContent = ''; this.style = { setProperty() {} }; }
      setAttribute(name, value) { this.attributes[name] = value; }
      append(...nodes) { this.children.push(...nodes); }
      replaceChildren(...nodes) { this.children = [...nodes]; }
      remove() { for (const element of elements.values()) element.children = element.children.filter(child => child !== this); }
      addEventListener(name, handler) { this.listeners[name] = handler; }
      querySelectorAll(selector) { const inputs = descendants(this).filter(node => node.tag === 'input'); return selector === 'input:checked' ? inputs.filter(node => node.checked) : selector === 'input' ? inputs : []; }
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
    }
    const descendants = node => node.children.flatMap(child => [child, ...descendants(child)]);
    const elements = new Map(['status', 'gallery', 'download', 'search', 'theme', 'sidebar', 'sidebar-toggle', 'floating-progress', 'floating-state', 'floating-fill', 'floating-percent', 'progress-gauge', 'job-details', 'job-results', 'result-count', 'selection-count', 'progress-state', 'progress-percent', 'progress-fill', 'progress-track'].map(id => [id, new Element(id)]));
    elements.get('progress-fill').style = {};
    const timers = [], jobs = [{ status: 'running', completed: 1, total: 2, results: [] }, { status: 'complete', completed: 2, total: 2, results: [{ photoId: 'eligible-ui', license: 'CC BY 4.0' }] }];
    const document = { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: selector => elements.get(selector.startsWith('#') ? selector.slice(1) : selector), querySelectorAll: selector => selector === '.photo-select' ? descendants(elements.get('gallery')).filter(node => node.className === 'photo-select') : [], createElement: tag => new Element(tag), createTextNode: text => ({ tag: '#text', textContent: text, children: [] }) };
    const fetchImpl = async (url, options) => {
      if (String(url) === '/api/search') return { ok: true, json: async () => ({ searchId: 'ui-search', records: await connector.search(), taxa: [] }) };
      if (String(url) === '/api/downloads') return { ok: true, json: async () => ({ id: 'ui-job' }) };
      return { ok: true, json: async () => jobs.shift() };
    };
    const systemTheme = { matches: true, listeners: {}, addEventListener(name, callback) { this.listeners[name] = callback; } };
    runInNewContext(script, { document, fetch: fetchImpl, setTimeout: callback => { timers.push(callback); }, matchMedia: () => systemTheme, encodeURIComponent, JSON, Error });
    const theme = elements.get('theme');
    assert.equal(theme.attributes['aria-pressed'], 'true');
    systemTheme.matches = false;
    systemTheme.listeners.change({ matches: false });
    assert.equal(theme.attributes['aria-pressed'], 'false');
    theme.onclick();
    assert.equal(document.documentElement.dataset.theme, 'dark');
    assert.equal(theme.attributes['aria-pressed'], 'true');
    theme.onclick();
    assert.equal(document.documentElement.dataset.theme, 'light');
    assert.equal(theme.attributes['aria-pressed'], 'false');
    await elements.get('search').onclick();
    const rows = elements.get('gallery').children;
    assert.equal(rows.length, 2);
    const [eligible, pending] = rows.map(row => descendants(row).find(node => node.tag === 'input'));
    assert.equal(eligible.disabled, false);
    assert.equal(pending.disabled, true);
    assert.match(eligible.attributes['aria-label'], /Boletus edulis.*77.*eligible-ui.*CC BY 4.0/);
    assert.match(pending.attributes['aria-label'], /Boletus edulis.*78.*pending-ui.*CC BY-NC 4.0/);
    assert.ok(descendants(rows[0]).some(node => node.tag === 'img'));
    const preview = descendants(rows[0]).find(node => node.tag === 'img');
    preview.listeners.error();
    assert.match(descendants(rows[0]).find(node => node.className === 'img-unavailable').textContent, /Aper\u00e7u indisponible/);
    assert.ok(descendants(rows[0]).some(node => node.tag === 'a'));
    eligible.checked = true;
    eligible.listeners.change();
    assert.equal(elements.get('download').disabled, false);
    elements.get('job-details').hidden = false;
    elements.get('job-results').textContent = 'previous job';
    await elements.get('download').onclick();
    assert.equal(elements.get('job-details').hidden, true);
    assert.equal(elements.get('job-results').textContent, '');
    for (let i = 0; i < 10 && timers.length === 0; i++) await Promise.resolve();
    assert.match(elements.get('status').textContent, /En cours · 1 \/ 2 photos/);
    await timers.shift()();
    assert.match(elements.get('status').textContent, /Terminé · 2 \/ 2 photos/);
    assert.equal(elements.get('job-details').hidden, false);
    assert.match(elements.get('job-results').textContent, /eligible-ui/);
    assert.equal(elements.get('download').disabled, false);
    assert.equal(elements.get('search').disabled, false);
    assert.equal(eligible.disabled, false);
  });
});
test('aborts a stalled image response body so the collection job can finish', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-body-timeout-'));
  const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const fetchImpl = async (input, { signal } = {}) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/species/match')) {
      const name = url.searchParams.get('name');
      return new Response(JSON.stringify(name === 'Boletus edulis'
        ? { usageKey: 42, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: name }
        : { usageKey: 100, rank: 'GENUS', kingdom: 'Fungi', canonicalName: name }), { status: 200 });
    }
    if (url.pathname.endsWith('/occurrence/search')) return new Response(JSON.stringify({ results: [{
      key: 7, kingdom: 'Fungi', scientificName: 'Boletus edulis', canonicalName: 'Boletus edulis',
      taxonRank: 'SPECIES', taxonKey: 42, media: [{ identifier: 'https://fixture.test/stalled.png', type: 'StillImage', license: 'CC BY 4.0' }],
    }], endOfRecords: true }), { status: 200 });
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(image);
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    } }), { status: 200, headers: { etag: '"stalled-v1"' } });
  };
  const connector = new GbifOccurrenceConnector({ fetchImpl, minIntervalMs: 0, requestTimeoutMs: 30 });
  try {
    await withServer({ connector, dataDir: dir }, async base => {
      const search = await (await json(base, '/api/search', { limit: 50 })).json();
      const record = search.records.find(item => item.eligibility === 'eligible');
      const started = await json(base, '/api/downloads', { searchId: search.searchId, photoIds: [record.photoId] });
      const job = await started.json();
      let final;
      for (let i = 0; i < 100; i++) { final = await (await fetch(base + '/api/jobs/' + job.id)).json(); if (final.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
      assert.equal(final.status, 'complete');
      assert.equal(final.completed, 1);
      assert.match(final.results[0].error, /abort|timed out|timeout/i);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('marks fragment variants with conflicting licenses pending before selection', async () => {
  const mediaRequests = [];
  const fetchImpl = async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/species/match')) {
      const name = url.searchParams.get('name');
      return new Response(JSON.stringify(name === 'Boletus edulis'
        ? { usageKey: 42, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: name }
        : { usageKey: 100, rank: 'GENUS', kingdom: 'Fungi', canonicalName: name }), { status: 200 });
    }
    if (url.pathname.endsWith('/occurrence/search')) return new Response(JSON.stringify({ results: [{
      key: 7, kingdom: 'Fungi', scientificName: 'Boletus edulis', canonicalName: 'Boletus edulis', taxonRank: 'SPECIES', taxonKey: 42,
      media: [
        { identifier: 'https://fixture.test/photo.png', type: 'StillImage', license: 'CC BY 4.0' },
        { identifier: 'https://fixture.test/photo.png#preview', type: 'StillImage', license: 'CC BY-NC 4.0' },
      ],
    }], endOfRecords: true }), { status: 200 });
    mediaRequests.push(url.href);
    return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { status: 200 });
  };
  const connector = new GbifOccurrenceConnector({ fetchImpl, minIntervalMs: 0 });
  await withServer({ connector }, async base => {
    const response = await json(base, '/api/search', { limit: 50 });
    const payload = await response.json();
    assert.equal(payload.records.length, 1);
    assert.equal(payload.records[0].eligibility, 'pending');
    assert.equal(connector.getMediaLicenseAssessment('https://fixture.test/photo.png#preview').eligibility, 'pending');
    const denied = await json(base, '/api/downloads', { searchId: payload.searchId, photoIds: [payload.records[0].photoId] });
    assert.equal(denied.status, 400);
    assert.deepEqual(mediaRequests, []);
  });
});
test('proxy previews and downloads stop before unverifiable redirects', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.ufd-redirect-rights-'));
  const imageRequests = [];
  const direct = 'https://fixture.test/direct.png';
  const source = 'https://fixture.test/eligible.png';
  const pending = 'https://fixture.test/pending.png';
  const fetchImpl = async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('/species/match')) {
      const name = url.searchParams.get('name');
      return new Response(JSON.stringify(name === 'Boletus edulis'
        ? { usageKey: 42, rank: 'SPECIES', kingdom: 'Fungi', canonicalName: name }
        : { usageKey: 100, rank: 'GENUS', kingdom: 'Fungi', canonicalName: name }), { status: 200 });
    }
    if (url.pathname.endsWith('/occurrence/search')) return new Response(JSON.stringify({ results: [{
      key: 7, kingdom: 'Fungi', scientificName: 'Boletus edulis', canonicalName: 'Boletus edulis', taxonRank: 'SPECIES', taxonKey: 42,
      media: [
        { identifier: direct, type: 'StillImage', license: 'CC BY 4.0' },
        { identifier: source, type: 'StillImage', license: 'CC BY 4.0' },
        { identifier: pending, type: 'StillImage', license: 'CC BY-NC 4.0' },
      ],
    }], endOfRecords: true }), { status: 200 });
    imageRequests.push(url.href);
    if (url.href === source) return new Response(null, { status: 302, headers: { location: pending } });
    return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), { status: 200, headers: { 'content-type': 'image/png' } });
  };
  const connector = new GbifOccurrenceConnector({ fetchImpl, minIntervalMs: 0 });
  try { await withServer({ connector, dataDir: dir }, async base => {
    const payload = await (await json(base, '/api/search', { limit: 50 })).json();
    const eligible = payload.records.find(record => record.mediaUrl === source);
    const previewable = payload.records.find(record => record.mediaUrl === direct);
    assert.ok(eligible); assert.ok(previewable);
    const safePreview = await fetch(`${base}/api/previews/${encodeURIComponent(previewable.photoId)}?searchId=${encodeURIComponent(payload.searchId)}`);
    assert.equal(safePreview.status, 200);
    assert.match(safePreview.headers.get('content-type'), /image\/png/);
    assert.equal((await safePreview.arrayBuffer()).byteLength, 8);
    const blockedPreview = await fetch(`${base}/api/previews/${encodeURIComponent(eligible.photoId)}?searchId=${encodeURIComponent(payload.searchId)}`);
    assert.notEqual(blockedPreview.status, 200);
    const started = await json(base, '/api/downloads', { searchId: payload.searchId, photoIds: [eligible.photoId] });
    const job = await started.json(); let final;
    for (let i = 0; i < 50; i++) { final = await (await fetch(`${base}/api/jobs/${job.id}`)).json(); if (final.status !== 'running') break; await new Promise(resolve => setTimeout(resolve, 10)); }
    assert.equal(final.status, 'complete');
    assert.equal(final.results[0].download, null);
    assert.match(final.results[0].error, /redirected/i);
    assert.ok(imageRequests.every(url => url !== pending));
  }); } finally { await rm(dir, { recursive: true, force: true }); }
});
test('GBIF response wrapper preserves the final redirect URL for resumable downloads', async () => {
  const first = 'https://fixture.test/original.png';
  const final = 'https://cdn.fixture.test/current.png';
  const connector = new GbifOccurrenceConnector({ minIntervalMs: 0, fetchImpl: async input => {
    if (String(input) === first) return new Response(null, { status: 302, headers: { location: final } });
    return new Response(new Uint8Array([137, 80, 78, 71]), { status: 206, headers: { etag: '"same"', 'content-range': 'bytes 4-7/8' } });
  } });
  const response = await connector.rateLimitedFetch(first);
  assert.equal(response.status, 206);
  assert.equal(response.url, final);
  assert.equal(response.headers.get('etag'), '"same"');
  await response.arrayBuffer();
});
test('default GBIF network client blocks loopback and private destinations', async () => {
  const connector = new GbifOccurrenceConnector({ minIntervalMs: 0 });
  await assert.rejects(connector.rateLimitedFetch('http://127.0.0.1:4173/'), /private network sources are blocked/);
  await assert.rejects(connector.rateLimitedFetch('http://localhost/'), /private network sources are blocked/);
});
test('local preview proxy rejects active SVG content', async () => {
  const connector = {
    search: async () => [{ photoId: 'svg', mediaUrl: 'https://fixture.test/photo.svg', license: 'CC BY 4.0' }],
    getMediaLicenseAssessment: () => ({ eligibility: 'eligible', license: 'CC BY 4.0' }),
    rateLimitedFetch: async () => new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }),
  };
  await withServer({ connector }, async base => {
    await json(base, '/api/search', { limit: 1 });
    const search = await (await json(base, '/api/search', { limit: 1 })).json();
    const response = await fetch(`${base}/api/previews/svg?searchId=${encodeURIComponent(search.searchId)}`);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /supported raster/);
  });
});
