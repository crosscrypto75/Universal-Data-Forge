// The bytes that are hashed are the bytes handed to the engine: no second opening of the file.
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { verifyArtifacts } from '../provenance/index.mjs';
import { ensure, safePath } from './core.mjs';

export function localArtifacts(roots) {
  /** Containment, links and digests are checked by the provenance module. */
  async function verify(model) {
    const artifacts = model.artifacts.map(({ root, path, sha256, size }) => {
      try { safePath(path); } catch { ensure(false, 'unsafe-path'); }
      return { root, path, sha256, size };
    });
    ensure(artifacts.length && artifacts.every((a) => a.sha256), 'integrity', 'every artifact needs a digest');
    const { results } = await verifyArtifacts({ digest: model.revisionId,
      nodes: [{ id: model.revisionId, artifacts }] }, { roots });
    const bad = results.find((r) => r.status !== 'intact');
    ensure(!bad, 'integrity', bad && `${bad.path}: ${bad.status}`);
  }
  return {
    verify,
    async load(model, maxBytes) {
      // Sizes come from the disk: a declared size may be missing.
      let total = 0;
      for (const a of model.artifacts) {
        try { safePath(a.path); } catch { ensure(false, 'unsafe-path'); }
        total += (await stat(join(roots[a.root] ?? '', a.path)).catch(() => null))?.size ?? 0;
      }
      ensure(total <= maxBytes, 'model-too-large');
      await verify(model);
      const files = [];
      for (const a of model.artifacts) {
        const bytes = await readFile(join(roots[a.root], a.path));
        ensure(createHash('sha256').update(bytes).digest('hex') === a.sha256, 'integrity', `${a.path}: substituted`);
        files.push({ role: a.role, path: a.path, bytes });
      }
      return files;
    },
  };
}
