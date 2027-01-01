// Campaign walk-through. SIMULATED: the engine, its metrics, times and costs, the dataset authority and
// the comparison stand-in. REAL: the orchestrator, its checks, its reservations and its local store.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOrchestrator, fileStore, simulatedEngine } from '../src/experiment-orchestrator/index.mjs';
import { campaign, hostAuthority } from '../test-support/orchestrator-fixtures.mjs';

const directory = await mkdtemp(join(tmpdir(), 'ufd-orchestration-demo-'));
const actor = 'alice';
const engine = simulatedEngine({ cost: 2, score: (request) => 0.6 + request.seed / 20 });
const deps = {
  store: fileStore(directory), engine, authority: hostAuthority(),
  capacity: async () => ({ ramBytes: 1000, storageBytes: 100_000 }),
  ports: { compare: async ({ experiments }) => {
    const ranking = [...experiments].sort((a, b) => b.epochs.at(-1).metrics.accuracy - a.epochs.at(-1).metrics.accuracy);
    return { report: { standIn: true, ranking: ranking.map((x) => x.id) }, recommended: [ranking[0].id] };
  } },
};
let orchestrator = createOrchestrator(deps);
const show = async (title) => {
  const s = await orchestrator.status('campaign-a');
  const { cost } = s.budget;
  console.log(`\n== ${title} ==\ncampaign: ${s.status}${s.blocks.length ? ` (blocked: ${s.blocks})` : ''}`);
  for (const x of s.experiments)
    console.log(`  seed ${x.seed}: ${x.state.padEnd(11)} epochs ${x.epochs.length}${x.waiting ? `  waiting: ${x.waiting}` : ''}`);
  console.log(`  cost (EUR) consumed ${cost.consumed}, reserved ${cost.reserved}, limit ${cost.limit}`);
};
const step = async () => { engine.advance(); await orchestrator.tick(); };

try {
  const input = campaign({ seeds: [1, 2, 3, 4], budgets: { maxConcurrent: 2, maxCost: { amount: 18, currency: 'EUR' } },
    estimate: { ramBytes: 400, cost: { lower: 4, upper: 6, currency: 'EUR' } } });
  const id = await orchestrator.register(input);
  const ids = input.plan.experiments.map((x) => x.id);

  try { await orchestrator.start(id); } catch (error) { console.log(`start before approval: refused (${error.code})`); }
  const need = await orchestrator.requirements(id);
  await orchestrator.approve(id, { actor, approvalDigest: need.approvalDigest, acknowledges: need.acknowledge });
  await orchestrator.start(id);
  await orchestrator.tick();
  await show('Queued and launched: two in parallel');

  await step();
  engine.fail('status');
  engine.fail('status');
  orchestrator = createOrchestrator(deps);
  await orchestrator.recover();
  await show('Orchestrator restarted, engine unreachable: nothing is relaunched');
  console.log(`  engine runs: ${engine.runs.size}`);

  for (let i = 0; i < 8; i++) await step();
  await show('Cost budget: what does not fit stays queued');

  await orchestrator.amend(id, { actor, reason: 'demonstration', budgets: { maxCost: { amount: 100, currency: 'EUR' } } });
  await orchestrator.tick();
  await step();
  await orchestrator.suspend(id, ids[3], { actor });
  await orchestrator.tick();
  await show('Budget raised explicitly, then one experiment suspended');
  await orchestrator.resumeExperiment(id, ids[3], { actor });
  for (let i = 0; i < 8; i++) await step();
  await show('Resumed from its checkpoint');

  const report = await orchestrator.assess(id);
  console.log('\n== Comparison (stand-in for UFD-008) ==');
  for (const m of report.models)
    console.log(`  ${m.experimentId}: ${m.status}, accuracy ${m.metrics.accuracy}${m.recommended ? ', recommended' : ''}`);
  const best = report.models.find((m) => m.recommended).experimentId;
  await orchestrator.approveModel(id, best, { actor });
  await orchestrator.freeze(id, [best], { actor });
  try { await orchestrator.authorizeFinalEvaluation(id, { actor, datasetId: 'plants' }); }
  catch (error) { console.log(`\nfinal evaluation without a campaign policy allowing it: refused (${error.code})`); }
  const manifest = await orchestrator.provenance(id);
  console.log(`provenance nodes: ${manifest.nodes.length} (UFD-007 format)`);
  await orchestrator.close(id, { actor });
  await show('Closed');
} finally {
  await rm(directory, { recursive: true, force: true });
}
