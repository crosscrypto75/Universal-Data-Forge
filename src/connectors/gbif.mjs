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

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
export class GbifOccurrenceConnector extends SourceConnector {
  constructor({ fetchImpl = globalThis.fetch, minIntervalMs = 250, sleep = wait } = {}) {
    super('GBIF');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0 || minIntervalMs > 60000) throw new RangeError('minIntervalMs must be between 0 and 60000');
    this.fetchImpl = fetchImpl; this.minIntervalMs = minIntervalMs; this.sleep = sleep; this.lastRequest = 0;
    this.requestQueue = Promise.resolve();
  }
  async request(url) {
    const response = await this.rateLimitedFetch(url, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`GBIF request failed (${response.status})`);
    return response.json();
  }
  async rateLimitedFetch(url, options = {}) {
    const request = this.requestQueue.then(async () => {
      const delay = this.minIntervalMs - (Date.now() - this.lastRequest);
      if (this.lastRequest && delay > 0) await this.sleep(delay);
      this.lastRequest = Date.now();
      return this.fetchImpl(url, options);
    });
    this.requestQueue = request.catch(() => {});
    return request;
  }
  async search({ taxa = GBIF_TAXA, limit = 50 } = {}) {
    if (!Array.isArray(taxa) || taxa.some(t => !GBIF_TAXA.includes(t))) throw new RangeError('Only the six configured taxa may be searched');
    if (!Number.isInteger(limit) || limit < 0 || limit > 50) throw new RangeError('limit must be an integer from 0 to 50');
    if (limit === 0) { this.mediaLicenseClaims = new Map(); return []; }
    const out = [];
    const claimsByMediaUrl = new Map();
    for (let index = 0; index < taxa.length; index += 1) {
      const name = taxa[index];
      const match = await this.request(`${API}/species/match?name=${encodeURIComponent(name)}&strict=true`);
      if (!Number.isInteger(match.usageKey) || match.rank !== 'SPECIES' || match.kingdom?.toLowerCase() !== 'fungi' || match.canonicalName?.toLowerCase() !== name.toLowerCase()) continue;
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
            const claims = claimsByMediaUrl.get(media.identifier) ?? new Set();
            claims.add(media.license?.trim() || null);
            claimsByMediaUrl.set(media.identifier, claims);
          }
          for (const media of occurrence.media ?? []) {
            const occurrenceName = occurrence.canonicalName || String(occurrence.scientificName || '').trim().split(/\s+/).slice(0, 2).join(' ');
            if (!media.identifier || media.type !== 'StillImage' || occurrence.kingdom?.toLowerCase() !== 'fungi' || occurrence.taxonKey !== match.usageKey || occurrence.taxonRank !== 'SPECIES' || occurrenceName.toLowerCase() !== name.toLowerCase()) continue;
            let record;
            try { record = normalizePhotoRecord({ photoId: `${occurrence.key}:${media.identifier}`, sourceUrl: media.identifier, license: media.license?.trim() || 'PENDING: license missing' }); }
            catch { continue; }
            const candidate = { ...record, occurrenceId: String(occurrence.key), datasetUrl: occurrence.datasetKey ? `https://www.gbif.org/dataset/${occurrence.datasetKey}` : (occurrence.references || null), sourceUrl: occurrence.references || null, scientificName: occurrence.scientificName || name, taxonKey: occurrence.taxonKey ?? match.usageKey, creator: media.creator || media.rightsHolder || null, license: media.license || null, mediaUrl: record.sourceUrl, identification: { confidence: 'unverified', status: 'community occurrence; identification not independently verified' }, eligibility: classifyLicense(media.license) };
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
      out.push(...[...candidates.values()].slice(0, quota));
    }
    this.mediaLicenseClaims = claimsByMediaUrl;
    const unique = new Map();
    for (const record of out) {
      const claims = claimsByMediaUrl.get(record.mediaUrl);
      if (claims && (claims.size > 1 || claims.has(null))) {
        record.licenseClaims = [...claims];
        record.license = 'PENDING: conflicting media license claims';
        record.eligibility = 'pending';
      }
      const current = unique.get(record.mediaUrl);
      if (!current) { unique.set(record.mediaUrl, record); continue; }
      if (current.license !== record.license) {
        const claims = new Set([...(current.licenseClaims ?? [current.license]), record.license]);
        current.license = 'PENDING: conflicting media license claims';
        current.eligibility = 'pending';
        current.licenseClaims = [...claims];
      }
    }
    return [...unique.values()].slice(0, limit);
  }
  getMediaLicenseAssessment(mediaUrl) {
    const claims = this.mediaLicenseClaims?.get(mediaUrl);
    if (!claims?.size) return null;
    const values = [...claims];
    if (values.length > 1 || values.includes(null)) return { eligibility: 'pending', license: 'PENDING: conflicting media license claims', licenseClaims: values };
    return { eligibility: classifyLicense(values[0]), license: values[0], licenseClaims: values };
  }
}
