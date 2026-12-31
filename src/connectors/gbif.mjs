import { exactSpecies } from './taxonomy.mjs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { SourceConnector } from './source.mjs';
import { normalizePhotoRecord } from '../photo-record.mjs';

export const GBIF_TAXA = Object.freeze([
  'Boletus edulis', 'Imleria badia', 'Craterellus tubaeformis',
  'Cantharellus cibarius', 'Lactarius deliciosus', 'Amanita phalloides',
]);
const API = 'https://api.gbif.org/v1';

export function classifyLicense(value) {
  const s = String(value ?? '').trim().toLowerCase().replaceAll('_', '-').replace(/\/$/, '');
  if (['cc0 1.0', 'cc0-1.0', 'cc-by-1.0', 'cc-by-2.0', 'cc-by-2.5', 'cc-by-3.0', 'cc-by-4.0', 'cc-by-sa-1.0', 'cc-by-sa-2.0', 'cc-by-sa-2.5', 'cc-by-sa-3.0', 'cc-by-sa-4.0'].includes(s)) return 'eligible';
  if (/^cc by(?:-sa| sa)? (?:1\.0|2\.0|2\.5|3\.0|4\.0)$/.test(s)) return 'eligible';
  if (/^https?:\/\/creativecommons\.org\/(?:licenses\/(?:by|by-sa)\/(?:1\.0|2\.0|2\.5|3\.0|4\.0)|publicdomain\/zero\/1\.0)$/.test(s)) return 'eligible';
  return 'pending';
}

function mediaIdentity(value) {
  try { const url = new URL(normalizePhotoRecord({ photoId: 'media-identity', sourceUrl: value, license: 'identity' }).sourceUrl); url.hash = ''; return url.href; }
  catch { return null; }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a,b,c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2))) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0 && c === 113));
  }
  if (isIP(address) === 6) {
    const value = address.toLowerCase();
    return !(value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') ||
      /^fe[89ab]/.test(value) || value.startsWith('ff') || value.startsWith('::ffff:'));
  }
  return false;
}

async function publicInternetFetch(input, options = {}) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('unsupported source protocol');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal'))
    throw new Error('local and private network sources are blocked');
  const literalFamily = isIP(hostname);
  const addresses = literalFamily ? [{ address: hostname, family: literalFamily }] : await dnsLookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw new Error('local and private network sources are blocked');
  const selected = addresses[0];
  const requestImpl = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const headers = options.headers instanceof Headers ? Object.fromEntries(options.headers) : options.headers;
    const request = requestImpl(url, {
      method: options.method ?? 'GET', headers, signal: options.signal,
      lookup: (_name, opts, callback) => opts.all ? callback(null, [selected]) : callback(null, selected.address, selected.family),
    }, incoming => {
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined) {
        try { responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value); } catch {}
      }
      const noBody = [204, 205, 304].includes(incoming.statusCode);
      const response = new Response(noBody ? null : Readable.toWeb(incoming), { status: incoming.statusCode, statusText: incoming.statusMessage, headers: responseHeaders });
      Object.defineProperty(response, 'url', { value: url.href });
      resolve(response);
    });
    request.once('error', reject);
    if (options.body !== undefined && options.body !== null) request.write(options.body);
    request.end();
  });
}

export class GbifOccurrenceConnector extends SourceConnector {
  constructor({ fetchImpl = publicInternetFetch, minIntervalMs = 250, sleep = wait, requestTimeoutMs = 30000 } = {}) {
    super('GBIF');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0 || minIntervalMs > 60000) throw new RangeError('minIntervalMs must be between 0 and 60000');
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 120000) throw new RangeError('requestTimeoutMs must be between 1 and 120000');
    this.fetchImpl = fetchImpl; this.minIntervalMs = minIntervalMs; this.sleep = sleep; this.requestTimeoutMs = requestTimeoutMs; this.lastRequest = 0;
    this.requestQueue = Promise.resolve();
  }
  speciesRequest(path) { return this.request(API + '/species/' + path); }
  async probe() {
    // A fixed taxonomic lookup leaves the reviewed media rights intact.
    const result = await this.request(API + '/species/match?name=Vulpes%20vulpes&strict=true');
    if (!Number.isInteger(result.usageKey) || result.rank !== 'SPECIES' || result.canonicalName !== 'Vulpes vulpes') {
      throw new Error('Unexpected GBIF species response');
    }
    return result.canonicalName;
  }
  async request(url) {
    const headers = { accept: 'application/json', 'user-agent': 'UniversalDataForge/1.0 (+https://github.com/crosscrypto75/Universal-Data-Forge)' };
    if (this.fetchImpl === publicInternetFetch && this.lastRequest) await this.sleep(1500);
    const response = await this.rateLimitedFetch(url, { headers });
    if (!response.ok) throw new Error(`GBIF request failed (${response.status})`);
    return response.json();
  }
  async rateLimitedFetch(url, options = {}, beforeFetch) {
    const request = this.requestQueue.then(async () => {
      let currentUrl = new URL(url);
      for (let redirects = 0; redirects <= 10; redirects++) {
        const delay = this.minIntervalMs - (Date.now() - this.lastRequest);
        if (this.lastRequest && delay > 0) await this.sleep(delay);
        beforeFetch?.(currentUrl.href, { redirected: redirects > 0 });
        this.lastRequest = Date.now();
        const controller = new AbortController();
        const timer = options.signal ? null : setTimeout(() => controller.abort(), this.requestTimeoutMs);
        let response;
        try { response = await this.fetchImpl(currentUrl, { ...options, redirect: 'manual', signal: options.signal ?? controller.signal }); }
        catch (error) { if (timer) clearTimeout(timer); throw error; }
        if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location')) {
          if (timer) clearTimeout(timer);
          await response.body?.cancel().catch(() => {});
          if (redirects === 10) throw new Error('too many redirects');
          currentUrl = new URL(response.headers.get('location'), currentUrl);
          if (!['http:', 'https:'].includes(currentUrl.protocol)) throw new Error('unsupported redirect protocol');
          continue;
        }
        if (!timer || !response?.body?.getReader) { if (timer) clearTimeout(timer); return response; }
        const reader = response.body.getReader();
        const body = new ReadableStream({
          async pull(stream) {
            try { const { done, value } = await reader.read(); if (done) { clearTimeout(timer); stream.close(); } else stream.enqueue(value); }
            catch (error) { clearTimeout(timer); stream.error(error); }
          },
          async cancel(reason) { clearTimeout(timer); await reader.cancel(reason); },
        });
        const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
        Object.defineProperty(wrapped, 'url', { value: response.url || currentUrl.href });
        return wrapped;
      }
    });
    this.requestQueue = request.catch(() => {});
    return request;
  }
  async search({ taxa = GBIF_TAXA, limit = 50, acceptLicense, requireExact = false, expectedKey, expectedKingdom, onMatch } = {}) {
    if (!Array.isArray(taxa) || taxa.length > 50 || taxa.some(t => typeof t !== 'string' || !/^[a-z][a-z-]{1,60} [a-z][a-z-]{1,60}$/i.test(t))) throw new RangeError('Expected scientific species names');
    if (!Number.isInteger(limit) || limit < 0 || limit > 50) throw new RangeError('limit must be an integer from 0 to 50');
    if (limit === 0) { this.mediaLicenseClaims = new Map(); return []; }
    const out = [];
    const claimsByMediaUrl = new Map();
    for (let index = 0; index < taxa.length; index += 1) {
      const requested = taxa[index];
      const match = await exactSpecies(requested, path => this.speciesRequest(path));
      if (!match || (expectedKey !== undefined && match.usageKey !== expectedKey) ||
          (expectedKingdom !== undefined && match.kingdom !== expectedKingdom)) {
        if (requireExact || !GBIF_TAXA.includes(requested)) throw new RangeError('unknownTaxon');
        continue;
      }
      const name = match.canonicalName;
      onMatch?.({canonicalName:name,usageKey:match.usageKey});
      const remaining = Math.max(1, limit - out.length);
      const taxaRemaining = taxa.length - index;
      const quota = Math.max(1, Math.ceil(remaining / taxaRemaining));
      const candidates = new Map();
      let offset = 0;
      for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
        const params = new URLSearchParams({ taxonKey: String(match.usageKey), mediaType: 'StillImage', limit: '50', offset: String(offset) });
        const page = await this.request(`${API}/occurrence/search?${params}`);
        const occurrences = page.results ?? [];
        for (const occurrence of occurrences) {
          for (const media of occurrence.media ?? []) {
            if (!media.identifier || media.type !== 'StillImage') continue;
            const normalizedMediaUrl = mediaIdentity(media.identifier);
            if (!normalizedMediaUrl) continue;
            const claims = claimsByMediaUrl.get(normalizedMediaUrl) ?? new Set();
            claims.add(media.license?.trim() || null);
            claimsByMediaUrl.set(normalizedMediaUrl, claims);
          }
          for (const media of occurrence.media ?? []) {
            const occurrenceName = occurrence.canonicalName || String(occurrence.scientificName || '').trim().split(/\s+/).slice(0, 2).join(' ');
            if (!media.identifier || media.type !== 'StillImage' || occurrence.kingdom?.toLowerCase() !== match.kingdom.toLowerCase() || occurrence.taxonKey !== match.usageKey || occurrence.taxonRank !== 'SPECIES' || occurrenceName.toLowerCase() !== name.toLowerCase()) continue;
            let record;
            try { record = normalizePhotoRecord({ photoId: `${occurrence.key}:${media.identifier}`, sourceUrl: media.identifier, license: media.license?.trim() || 'PENDING: license missing' }); }
            catch { continue; }
            const candidate = { ...record, source: 'GBIF', kingdom: match.kingdom, occurrenceId: String(occurrence.key), datasetUrl: occurrence.datasetKey ? `https://www.gbif.org/dataset/${occurrence.datasetKey}` : (occurrence.references || null), sourceUrl: occurrence.references || null, scientificName: occurrence.scientificName || name, taxonKey: occurrence.taxonKey ?? match.usageKey, creator: media.creator || media.rightsHolder || null, license: media.license || null, mediaUrl: record.sourceUrl, identification: { confidence: 'unverified', status: 'community occurrence; identification not independently verified' }, eligibility: classifyLicense(media.license) };
            const existing = candidates.get(media.identifier);
            if (!existing) { candidates.set(media.identifier, candidate); continue; }
            existing.occurrenceIds = [...new Set([...(existing.occurrenceIds ?? [existing.occurrenceId]), candidate.occurrenceId])];
            if (existing.license !== candidate.license) {
              existing.licenseClaims = [...new Set([...(existing.licenseClaims ?? [existing.license]), candidate.license])];
              existing.license = 'PENDING: conflicting media license claims';
              existing.eligibility = 'pending';
            }
          }
        }
        if (!occurrences.length || page.endOfRecords === true || (page.endOfRecords === undefined && occurrences.length < 50)) break;
        offset += occurrences.length;
      }
      const matches = [...candidates.values()];
      out.push(...(acceptLicense ? matches.filter(r => acceptLicense(r.license)) : matches).slice(0, quota));
    }
    this.mediaLicenseClaims = claimsByMediaUrl;
    const unique = new Map();
    for (const record of out) {
      const mediaKey = mediaIdentity(record.mediaUrl) ?? record.mediaUrl;
      const claims = claimsByMediaUrl.get(mediaKey);
      if (claims && (claims.size > 1 || claims.has(null))) {
        record.licenseClaims = [...claims];
        record.license = 'PENDING: conflicting media license claims';
        record.eligibility = 'pending';
      }
      const current = unique.get(mediaKey);
      if (!current) { unique.set(mediaKey, record); continue; }
      if (current.license !== record.license) {
        const claims = new Set([...(current.licenseClaims ?? [current.license]), record.license]);
        current.license = 'PENDING: conflicting media license claims';
        current.eligibility = 'pending';
        current.licenseClaims = [...claims];
      }
    }
    return [...unique.values()].filter(r => !acceptLicense || acceptLicense(r.license)).slice(0, limit);
  }
  getMediaLicenseAssessment(mediaUrl) {
    const normalizedMediaUrl = mediaIdentity(mediaUrl);
    if (!normalizedMediaUrl) return null;
    const claims = this.mediaLicenseClaims?.get(normalizedMediaUrl);
    if (!claims?.size) return null;
    const values = [...claims];
    if (values.length > 1 || values.includes(null)) return { eligibility: 'pending', license: 'PENDING: conflicting media license claims', licenseClaims: values };
    return { eligibility: classifyLicense(values[0]), license: values[0], licenseClaims: values };
  }
}
