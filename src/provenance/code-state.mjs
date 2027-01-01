import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compare, digest } from './schema.mjs';

const git = promisify(execFile);
const source = fileURLToPath(new URL('../', import.meta.url));
const checkout = fileURLToPath(new URL('../../', import.meta.url));

async function files(dir, prefix = '') {
  const result = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => compare(a.name, b.name))) {
    const path = join(dir, entry.name);
    const name = prefix + entry.name;
    if (entry.isDirectory() && !entry.name.startsWith('.'))
      result.push(...await files(path, name + '/'));
    else if (entry.isFile() && /\.(mjs|js|py|css|html)$/i.test(name)) {
      const bytes = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
      result.push([name, createHash('sha256').update(bytes).digest('hex')]);
    }
  }
  return result;
}

export async function codeState() {
  const sourceSha256 = digest(await files(source));
  const run = (args) => git('git', ['--no-optional-locks', '-C', checkout, ...args],
    { timeout: 4000, maxBuffer: 1024 ** 2, windowsHide: true });
  try {
    const head = (await run(['rev-parse', '--verify', 'HEAD'])).stdout.trim();
    const work = await run(['status', '--porcelain=v1', '-z', '--untracked-files=normal']);
    if (/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(head))
      return { commit: head, dirty: work.stdout.length > 0, sourceSha256 };
  } catch {
    // Official source archives and deployed workers can lack a Git worktree.
  }
  return { sourceSha256 };
}
