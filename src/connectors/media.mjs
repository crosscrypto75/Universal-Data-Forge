import { HttpSourceConnector } from './http.mjs';
import { classifyLicense } from './gbif.mjs';
import { normalizePhotoRecord } from '../photo-record.mjs';
import { InputError } from '../workspace.mjs';

const plain = (value) =>
  typeof value === 'string'
    ? value
        .replace(/<[^>]*>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
function https(value) {
  try {
    const url = new URL(
      normalizePhotoRecord({ photoId: 'url', sourceUrl: value, license: 'pending' }).sourceUrl,
    );
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}
function terms(url) {
  const match =
    /^https?:\/\/creativecommons\.org\/(licenses\/(by-sa|by)|publicdomain\/zero)\/(\d\.\d)(?:\/deed\.[a-z-]+)?\/?$/i.exec(
      url ?? '',
    );
  if (!match) return null;
  const license = 'https://creativecommons.org/' + match[1].toLowerCase() + '/' + match[3] + '/';
  return classifyLicense(license) === 'eligible'
    ? { license, code: match[2]?.toLowerCase() ?? 'cc0', version: match[3] }
    : null;
}
function commons(page) {
  const info = page.imageinfo?.[0],
    m = info?.extmetadata;
  if (
    page.ns !== 6 ||
    !Number.isSafeInteger(page.pageid) ||
    !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(info?.mime)
  )
    return;
  const mediaUrl = https(info.url),
    sourceUrl = https(info.descriptionurl);
  if (
    !mediaUrl?.startsWith('https://upload.wikimedia.org/wikipedia/commons/') ||
    !sourceUrl?.startsWith('https://commons.wikimedia.org/')
  )
    return;
  const t = terms(m?.LicenseUrl?.value);
  const code = m?.License?.value?.toLowerCase();
  const short = plain(m?.LicenseShortName?.value).toLowerCase();
  const consistent =
    t &&
    (t.code === 'cc0'
      ? ['cc0', 'cc0 1.0'].includes(short)
      : short === 'cc ' + t.code + ' ' + t.version);
  const allowed =
    consistent &&
    !m?.Restrictions?.value &&
    (t.code === 'cc0'
      ? ['cc-zero', 'cc0', 'cc0-1.0'].includes(code)
      : code === 'cc-' + t.code + '-' + t.version);
  return {
    photoId: 'commons:' + page.pageid,
    title: plain(page.title).replace(/^File:/, ''),
    creator: plain(m?.Artist?.value),
    sourceUrl,
    mediaUrl,
    license: allowed ? t.license : null,
    reportedLicense: plain(m?.LicenseShortName?.value),
    size: info.size,
    width: info.width,
    height: info.height,
  };
}
function openverse(item) {
  const mediaUrl = https(item.url),
    sourceUrl = https(item.foreign_landing_url);
  if (
    !mediaUrl ||
    !sourceUrl ||
    item.mature ||
    typeof item.id !== 'string' ||
    !item.id ||
    (item.filetype &&
      !['jpeg', 'jpg', 'png', 'gif', 'webp'].includes(item.filetype.toLowerCase())) ||
    /\.(svg|tiff?|avif|pdf)$/i.test(new URL(mediaUrl).pathname)
  )
    return;
  const t = terms(item.license_url);
  const allowed = t && item.license === t.code && item.license_version === t.version;
  return {
    photoId: 'openverse:' + item.id,
    title: plain(item.title),
    creator: plain(item.creator),
    creatorUrl: https(item.creator_url),
    sourceUrl,
    mediaUrl,
    license: allowed ? t.license : null,
    reportedLicense: plain(item.license),
    provider: plain(item.provider),
    attribution: plain(item.attribution),
    size: item.filesize,
    width: item.width,
    height: item.height,
  };
}

const services = {
  'Wikimedia Commons': {
    url: (query, n, license, offset) =>
      'https://commons.wikimedia.org/w/api.php?' +
      new URLSearchParams({
        action: 'query',
        format: 'json',
        formatversion: 2,
        generator: 'search',
        gsrnamespace: 6,
        gsrsearch: query + ' filetype:bitmap',
        gsrlimit: Math.min(n, 5),
        ...(offset ? { gsroffset: offset } : {}),
        prop: 'imageinfo',
        iiprop: 'url|mime|size|extmetadata',
        iiextmetadatafilter: 'LicenseShortName|LicenseUrl|Artist|License|Restrictions',
      }),
    parse(data) {
      if (data.error)
        throw new Error('Wikimedia Commons: ' + plain(data.error.info || data.error.code));
      if (!data.query?.pages && data.batchcomplete !== true)
        throw new Error('Invalid Commons response');
      return (data.query?.pages ?? []).sort((a, b) => a.index - b.index).map(commons);
    },
  },
  Openverse: {
    url: (query, n, license) =>
      'https://api.openverse.org/v1/images/?' +
      new URLSearchParams({
        q: query,
        page_size: Math.min(n, 20),
        mature: false,
        ...(license && license !== 'all'
          ? { license: license === 'eligible' ? 'cc0,by,by-sa' : license }
          : {}),
      }),
    parse(data) {
      if (!Array.isArray(data.results)) throw new Error('Invalid Openverse response');
      return data.results.map(openverse);
    },
  },
};

export class MediaConnector extends HttpSourceConnector {
  constructor(name, options) {
    super(name, { minIntervalMs: 1000, ...options });
    this.service = services[name];
    this.claims = new Map();
  }
  async lookup(query, count, license) {
    const data = await this.request(this.service.url(query, count, license));
    return this.service.parse(data).filter(Boolean);
  }
  async probe() {
    const [first] = await this.lookup('lighthouse', 5);
    if (!first) throw new Error(this.name + ' · No supported result for connection check');
    return first.title || first.photoId;
  }
  getMediaLicenseAssessment(url) {
    return this.claims.get(https(url)) ?? null;
  }
  async search(query, { limit, acceptLicense, license }) {
    if (!query.trim()) throw new InputError('Enter an image search term');
    const rows = [];
    let warning,
      offset = 0;
    for (let page = 0; page < 10; page++) {
      try {
        const data = await this.request(
          this.service.url(query.trim(), Math.max(5, limit), license, offset),
        );
        rows.push(...this.service.parse(data).filter(Boolean));
        const next = data.continue?.gsroffset;
        if (!Number.isInteger(next) || next <= offset || next >= limit) break;
        offset = next;
      } catch (error) {
        if (!rows.length) throw error;
        warning = error.message;
        break;
      }
    }
    const claims = new Map(),
      unique = new Map(),
      links = new Map();
    for (const r of rows) {
      const url = r.mediaUrl;
      if (!links.has(r.photoId)) links.set(r.photoId, new Set());
      links.get(r.photoId).add(url);
      const permitted = r.license && (r.creator || r.license.includes('/zero/'));
      const old = claims.get(url);
      const license = permitted && (!old || old.license === r.license) ? r.license : null;
      claims.set(url, { license, eligibility: classifyLicense(license) });
      if (!unique.has(url)) unique.set(url, r);
    }
    this.claims = claims;
    const records = [];
    const ids = new Set();
    for (const r of unique.values()) {
      const assessment = claims.get(r.mediaUrl);
      if (
        links.get(r.photoId).size > 1 ||
        ids.has(r.photoId) ||
        !acceptLicense(assessment.license) ||
        r.size > 20 * 1024 * 1024
      )
        continue;
      ids.add(r.photoId);
      records.push({ ...r, ...assessment, source: this.name, type: 'image' });
      if (records.length === limit) break;
    }
    return { records, taxa: [], warning };
  }
}

export function mediaAdapter(name, fetchImpl) {
  const client = new MediaConnector(name, { fetchImpl });
  return {
    client,
    types: ['image'],
    operations: ['search', 'preview', 'download'],
    search: (query, options) => client.search(query, options),
  };
}
