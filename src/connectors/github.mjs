import { extname } from 'node:path';
import { HttpSourceConnector } from './http.mjs';
import { classifyRecordLicense } from '../collection/rights.mjs';
import { types } from '../collection/types.mjs';
import { InputError } from '../workspace.mjs';

const api = 'https://api.github.com';
const repository = /^[\w.-]+\/[\w.-]+$/;
const sha = /^[a-f0-9]{40}$/;
export const maxCodeBytes = 256 * 1024;

class GitHubConnector extends HttpSourceConnector {
  constructor(fetchImpl) {
    super('GitHub', { fetchImpl });
    this.claims = new Map();
  }

  async probe() {
    return (await this.request(api + '/repos/octocat/Hello-World')).full_name;
  }

  getMediaLicenseAssessment(url) {
    return this.claims.get(url);
  }

  async search(query, { limit, acceptLicense }) {
    const term = query.trim();
    if (!term) throw new InputError('Enter GitHub keywords or owner/repository');
    const repos = repository.test(term)
      ? [await this.request(api + '/repos/' + term)]
      : (await this.request(api + '/search/repositories?' + new URLSearchParams({
          q: term + ' is:public', per_page: '3',
        }))).items;
    const records = [];
    const claims = new Map();
    if (!Array.isArray(repos)) throw new Error('Invalid GitHub search response');
    for (const repo of repos) {
      if (records.length >= limit) break;
      const { full_name: name, default_branch: branch } = repo;
      if (repo.private !== false || !repository.test(name ?? '') || !branch) continue;
      const base = api + '/repos/' + name;
      const commit = await this.request(base + '/commits/' + encodeURIComponent(branch));
      const revision = commit.sha;
      const treeId = commit.commit?.tree?.sha;
      if (!sha.test(revision ?? '') || !sha.test(treeId ?? '')) continue;
      const licenseInfo = await this.request(base + '/license?ref=' + revision).catch((error) => {
        if (error.message === 'GitHub request failed (404)') return null;
        throw error;
      });
      const license = licenseInfo?.license?.spdx_id;
      const eligibility = classifyRecordLicense({ source: 'GitHub', type: 'code', license });
      if (eligibility !== 'eligible' || !acceptLicense(license)) continue;
      const tree = await this.request(base + '/git/trees/' + treeId);
      const root = tree.tree ?? [];
      const src = root.find((entry) => entry.mode === '040000' && entry.path === 'src' && sha.test(entry.sha));
      const files = root.map((entry) => ({ ...entry, prefix: '' }));
      if (src) {
        const folder = await this.request(base + '/git/trees/' + src.sha);
        files.push(...(folder.tree ?? []).map((entry) => ({ ...entry, prefix: 'src/' })));
      }
      for (const file of files) {
        const extension = extname(file.path ?? '').slice(1).toLowerCase();
        if (!['100644', '100755'].includes(file.mode) || file.type !== 'blob' ||
            !/^[\w.-]+$/.test(file.path ?? '') || !types.code.extensions.includes(extension) ||
            !sha.test(file.sha ?? '') || !Number.isSafeInteger(file.size) ||
            file.size < 1 || file.size > maxCodeBytes) continue;
        const path = file.prefix + file.path;
        const mediaUrl = 'https://raw.githubusercontent.com/' + name + '/' + revision + '/' + path;
        const record = {
          source: 'GitHub', type: 'code', photoId: 'github:' + name + ':' + revision + ':' + path,
          title: name + '/' + path, creator: repo.owner?.login ?? name.split('/')[0],
          sourceUrl: 'https://github.com/' + name + '/blob/' + revision + '/' + path,
          licenseUrl: 'https://github.com/' + name + '/blob/' + revision + '/' +
            encodeURIComponent(licenseInfo.path),
          mediaUrl, revision, blobSha: file.sha, extension, size: file.size, license,
        };
        claims.set(mediaUrl, { eligibility, license });
        records.push(record);
        if (records.length >= limit) break;
      }
    }
    // Review state is bounded and refreshed by a new search.
    this.claims = claims;
    return { records, taxa: [] };
  }
}

export function githubAdapter(fetchImpl) {
  const client = new GitHubConnector(fetchImpl);
  return {
    client, types: ['code'], operations: ['search', 'download'],
    search: (query, options) => client.search(query, options),
  };
}
