import { extname } from 'node:path';
import { HttpSourceConnector } from './http.mjs';
import { InputError } from '../workspace.mjs';
import { types } from '../collection/types.mjs';
import { classifyRecordLicense } from '../collection/rights.mjs';

const origin = 'https://zenodo.org';
const api = origin + '/api/records';
const sourceTypes = ['document', 'structured', 'text', 'code', 'file', 'geo', 'mesh'];

function fileUrl(file, id) {
  try {
    const url = new URL(file.links?.self);
    if (url.origin !== origin || url.username || url.password || url.search || url.hash) return;
    const uri = decodeURIComponent(url.pathname);
    const safeKey = file.key.split('/').every((part) => part && part !== '.' && part !== '..' && !part.includes('\\'));
    const current = uri === '/api/records/' + id + '/files/' + file.key + '/content';
    const legacy = /^\/api\/files\/[a-f0-9-]{36}\//i.test(uri) && uri.split('/').slice(4).join('/') === file.key;
    if (safeKey && (current || legacy)) return url.href;
  } catch {
    return undefined;
  }
}

export class Zenodo extends HttpSourceConnector {
  constructor(fetchImpl) {
    super('Zenodo', { fetchImpl, requestTimeoutMs: 120000 });
    this.claims = new Map();
  }

  async probe() {
    const data = await this.request(api + '?size=1&q=access_right%3Aopen');
    if (!data.hits?.hits?.[0]?.id) throw new Error('Invalid Zenodo response');
    return String(data.hits.hits[0].id);
  }

  getMediaLicenseAssessment(url) {
    return this.claims.get(url);
  }

  async search(query, { limit, type, acceptLicense }) {
    const term = query.trim();
    if (!term) throw new InputError('Enter Zenodo keywords or a record DOI');
    const recordId = /^(?:10\.5281\/zenodo\.)?(\d{1,15})$/i.exec(term)?.[1];
    const rows = recordId ? [await this.request(api + '/' + recordId)] :
      (await this.request(api + '?' + new URLSearchParams({ q: term, size: String(Math.min(limit, 25)) }))).hits?.hits;
    if (!Array.isArray(rows)) throw new Error('Invalid Zenodo search response');
    const records = [];
    const claims = new Map();
    const descriptor = types[type];
    for (const row of rows) {
      const m = row.metadata;
      if (!m || m.access_right !== 'open' || !Number.isSafeInteger(row.id)) continue;
      const license = m.license?.id?.toLowerCase();
      if (!acceptLicense(license)) continue;
      const authors = (Array.isArray(m.creators) ? m.creators : [])
        .map((author) => author.name).filter((name) => typeof name === 'string' && name.trim());
      if (!authors.length) continue;
      for (const file of row.files ?? []) {
        if (typeof file.key !== 'string') continue;
        const extension = extname(file.key).slice(1).toLowerCase();
        if (!/^[a-z0-9]{1,12}$/.test(extension) ||
            !(descriptor.extensions.includes('*') || descriptor.extensions.includes(extension))) continue;
        if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > descriptor.maxBytes) continue;
        const expectedMd5 = /^md5:([a-f0-9]{32})$/i.exec(file.checksum)?.[1]?.toLowerCase();
        const mediaUrl = fileUrl(file, row.id);
        if (!mediaUrl || !expectedMd5 || claims.has(mediaUrl)) continue;
        const record = {
          source: this.name, type, extension, license,
          photoId: 'zenodo:' + row.id + ':' + file.key + ':' + expectedMd5,
          title: m.title + ' / ' + file.key, filename: file.key,
          creator: authors.join(', '), authors, publicationDate: m.publication_date,
          version: m.version, doi: row.doi ?? m.doi, repository: String(row.id),
          sourceUrl: origin + '/records/' + row.id, mediaUrl, expectedMd5, size: file.size,
        };
        claims.set(mediaUrl, { license, eligibility: classifyRecordLicense(record) });
        records.push(record);
        if (records.length === limit) break;
      }
      if (records.length === limit) break;
    }
    this.claims = claims;
    return { records, taxa: [] };
  }
}

export function zenodoAdapter(fetchImpl) {
  const client = new Zenodo(fetchImpl);
  return {
    client, types: sourceTypes, operations: ['search', 'download'],
    search: (query, options) => client.search(query, options),
  };
}
