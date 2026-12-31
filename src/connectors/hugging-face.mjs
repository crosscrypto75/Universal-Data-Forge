import { extname } from 'node:path';
import { HttpSourceConnector } from './http.mjs';
import { InputError } from '../workspace.mjs';
import { classifyRecordLicense } from '../collection/rights.mjs';
import { types } from '../collection/types.mjs';

const host = 'https://huggingface.co';
const repoId = /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)?$/;
const gitId = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
export const largeDownload = 100 * 1024 * 1024;

export class HuggingFace extends HttpSourceConnector {
  constructor(fetchImpl, token = process.env.UFD_HF_TOKEN) {
    super('Hugging Face', { fetchImpl, requestTimeoutMs: 120000 });
    this.headers = token ? { authorization: 'Bearer ' + token } : {};
    this.claims = new Map();
  }

  async metadata(path) {
    const response = await this.rateLimitedFetch(host + '/api/' + path, {
      headers: { ...this.headers, accept: 'application/json' },
    }, (url) => {
      if (new URL(url).origin !== host) throw new Error('Unexpected Hugging Face metadata origin');
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Hugging Face request failed (' + response.status + ')');
    }
    return response.json();
  }

  async probe() {
    const response = await this.metadata('models?limit=1');
    if (!response[0]?.id) throw new Error('Invalid Hugging Face catalog response');
    return response[0].id;
  }

  getMediaLicenseAssessment(url) {
    return this.claims.get(url);
  }

  fetchFile(url, options, guard) {
    return this.rateLimitedFetch(url, { ...options, headers: { ...options?.headers, ...this.headers } },
      (current, request) => {
        const target = new URL(current);
        if (target.protocol !== 'https:' || target.port || target.username || target.password ||
            !(target.origin === host || request.redirected &&
              (target.hostname.endsWith('.huggingface.co') || target.hostname.endsWith('.hf.co'))))
          throw new Error('Unexpected Hugging Face download origin');
        if (!request.redirected) guard(current, request);
      });
  }

  async search(query, { type, limit, filters = {} }) {
    const kind = type === 'model' ? 'models' : 'datasets';
    const { task = '', architecture = '', format = '', licenseId = '' } = filters;
    const descriptor = types[type];
    if (format && !descriptor.extensions.includes(format)) throw new InputError('Invalid file format');
    const term = query.trim();
    if (!term && !task && !architecture && !format && !licenseId)
      throw new InputError('Enter Hugging Face keywords or filters');
    const ids = term.includes('/') && repoId.test(term)
      ? [term]
      : (await this.metadata(kind + '?' + new URLSearchParams({
          search: term,
          limit: String(Math.min(limit, 5)),
          ...((task || licenseId || (format && type === 'model')) ? {
            filter: [task, licenseId && 'license:' + licenseId, type === 'model' && format]
              .filter(Boolean).join(','),
          } : {}),
        }))).map((repo) => repo.id);
    const records = [];
    const claims = new Map();
    for (const id of ids) {
      if (records.length >= limit || !repoId.test(id ?? '')) continue;
      const repo = await this.metadata(kind + '/' + id + '?blobs=true');
      if (repo.gated || !gitId.test(repo.sha ?? '')) continue;
      const tags = Array.isArray(repo.tags) ? repo.tags : [];
      const license = repo.cardData?.license ?? tags.find((tag) => tag.startsWith('license:'))?.slice(8);
      const taskName = repo.pipeline_tag ?? tags.find((tag) => tag.startsWith('task_categories:'))?.split(':')[1];
      const architectures = [repo.config?.model_type, ...(
        Array.isArray(repo.config?.architectures) ? repo.config.architectures : []
      )].filter((name) => typeof name === 'string');
      if ((task && task !== taskName && !tags.includes(task) && !tags.includes('task_categories:' + task)) ||
          (architecture && !architectures.some((name) => name.toLowerCase().includes(architecture.toLowerCase()))) ||
          (licenseId && licenseId !== license)) continue;
      const root = host + (kind === 'datasets' ? '/datasets/' : '/') + id;
      const available = (repo.siblings ?? []).filter((item) => Number.isSafeInteger(item.size) && item.size >= 0);
      const base = {
        source: this.name, type, repository: id, creator: repo.author ?? id.split('/')[0],
        sourceUrl: root + '/tree/' + repo.sha, revision: repo.sha,
        license: typeof license === 'string' ? license : null,
        task: taskName, architectures, updated: repo.lastModified,
        private: repo.private === true,
        totalSize: available.reduce((total, file) => total + file.size, 0),
      };
      const start = records.length;
      for (const item of available) {
        if (records.length >= limit) break;
        const path = item.rfilename?.split('/');
        if (!path?.length || path.some((part) => !part || part === '.' || part === '..' || part.includes('\\'))) continue;
        const extension = extname(item.rfilename).slice(1).toLowerCase();
        if (!descriptor.extensions.includes(extension) || (format && format !== extension)) continue;
        if (item.size <= 0 || item.size > descriptor.maxBytes) continue;
        const expectedSha256 = item.lfs?.sha256;
        const blobSha = item.blobId;
        if (!sha256.test(expectedSha256 ?? '') && !(item.size <= 16 * 1024 ** 2 && gitId.test(blobSha ?? '') && !item.lfs)) continue;
        const mediaUrl = root + '/resolve/' + repo.sha + '/' + path.map(encodeURIComponent).join('/');
        const record = {
          ...base, photoId: 'hf:' + kind + ':' + id + ':' + repo.sha + ':' + item.rfilename,
          title: id + '/' + item.rfilename, filename: item.rfilename, extension, mediaUrl,
          size: item.size, expectedSha256, blobSha,
          compatibility: extension === 'gguf' ? 'inference' : 'unknown',
        };
        claims.set(mediaUrl, { license: record.license, eligibility: classifyRecordLicense(record) });
        records.push(record);
      }
      if (records.length === start && type === 'model' && !format)
        records.push({ ...base, photoId: 'hf:model:' + id + ':' + repo.sha, title: id, compatibility: 'unknown' });
    }
    this.claims = claims;
    return { records, taxa: [] };
  }
}

export function huggingFaceAdapter(fetchImpl) {
  const client = new HuggingFace(fetchImpl);
  return {
    client, types: ['model', 'structured', 'text'], operations: ['search', 'reference', 'download'],
    search: (query, options) => client.search(query, options),
  };
}
