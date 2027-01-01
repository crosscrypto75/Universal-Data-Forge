// Registry walk-through. SIMULATED: the authority and its people, benchmark results, provenance, rights
// and the model files (a few bytes each). REAL: the registry, its gates, its store and the digest checks.
// Nothing is deployed: a channel is only a logical reference.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createModelRegistry, fileStore } from '../src/model-registry/index.mjs';
import { alice, setup } from '../test-support/registry-fixtures.mjs';

const c = await setup();
const registry = createModelRegistry({ ...c.deps, store: fileStore(join(c.root, '.registry')) });
Object.assign(c.registry, registry);
const say = (title) => console.log(`\n== ${title} ==`);
const attempt = async (label, work) => {
  try { await work(); console.log(`${label}: accepted`); } catch (error) { console.log(`${label}: refused (${error.message})`); }
};
const where = async () => {
  const r = await registry.resolve('plants', 'production');
  const version = r.revisionId ? (await registry.show(r.revisionId)).version : 'nothing';
  console.log(`production -> ${version}; usable: ${r.usable}${r.usable ? '' : ` (${r.reasons})`}`);
};

try {
  await c.prepared();
  say('1-2. A base model and two derived revisions');
  const base = await c.revision('plants', '1.0', { declared: { origin: { type: 'pretrained' } } });
  const parents = [{ revisionId: base.id, relation: 'fine-tuned-from' }];
  const weak = await c.revision('plants', '1.1', { parents, declared: { origin: { type: 'fine-tuning' } } });
  const good = await c.revision('plants', '1.2', { parents, declared: { origin: { type: 'fine-tuning' } } });
  console.log('registered: 1.0, and 1.1 and 1.2 derived from it');

  say('3. Artifact verification (real digests)');
  for (const r of [base, weak, good]) {
    const result = await registry.verify(r.id, alice);
    console.log(`${(await registry.show(r.id)).version}: ${result.integrity.map((a) => a.status)} -> ${result.state}`);
  }

  say('4-6. Benchmarks (simulated), rejection, qualification, human approval');
  const approve = async (r, accuracy) => {
    await registry.addEvidence(r.id, c.benchmark(r, accuracy), alice);
    const verdict = await registry.qualify(r.id, { policy: 'release@1', ...alice });
    const { version } = await registry.show(r.id);
    console.log(`${version}: accuracy ${accuracy} -> ${verdict.passed ? 'qualified' : `rejected (${verdict.blockers})`}`);
    if (!verdict.passed) return;
    await attempt(`${version}: approval by a program`, () => registry.approve(r.id,
      { policy: 'release@1', digest: verdict.digest, actor: 'bot' }));
    await registry.approve(r.id, { policy: 'release@1', digest: verdict.digest, ...alice });
    console.log(`${version}: approved by alice`);
  };
  await approve(weak, 0.55);
  await approve(base, 0.85);

  say('7. Promotion');
  await registry.promote('plants', 'production', base.id, { ...alice, expected: null });
  await where();
  say('8. A newer admissible revision');
  await approve(good, 0.92);
  await registry.promote('plants', 'production', good.id, { ...alice, expected: base.id });
  await where();
  say('9. Return to the previous revision');
  await registry.rollback('plants', 'production', base.id, { ...alice, expected: good.id });
  await where();
  say('10. Revocation');
  await registry.revoke(good.id, { ...alice, reason: 'demonstration: withdrawn training data' });
  await attempt('promoting the revoked revision', () =>
    registry.promote('plants', 'production', good.id, { ...alice, expected: base.id }));
  await where();
  console.log(`\njournal entries: ${(await registry.history()).length}`);
} finally {
  await rm(c.root, { recursive: true, force: true });
}
