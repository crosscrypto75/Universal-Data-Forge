import { exactSpecies } from './taxonomy.mjs';
import {HttpSourceConnector} from './http.mjs';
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

export class GbifOccurrenceConnector extends HttpSourceConnector {
  constructor(options){super('GBIF',options)}
  speciesRequest(path) { return this.request(API + '/species/' + path); }
  async probe() {
    // A fixed taxonomic lookup leaves the reviewed media rights intact.
    const result = await this.request(API + '/species/match?name=Vulpes%20vulpes&strict=true');
    if (!Number.isInteger(result.usageKey) || result.rank !== 'SPECIES' || result.canonicalName !== 'Vulpes vulpes') {
      throw new Error('Unexpected GBIF species response');
    }
    return result.canonicalName;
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
