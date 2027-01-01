// Synthetic example: node demo/rights-example.mjs
import {
  createRightsEngine, journalEntry, planDeletion, verifyJournal,
} from '../src/rights/index.mjs';

const now = () => '2027-01-01T00:00:00Z';
const catalog = {
  subjects: [
    {
      id: 'photo-1', kind: 'original', licenseClaim: 'CC-BY-4.0',
      evidence: [{
        id: 'permission-7', kind: 'written-permission', reference: 'synthetic letter 7',
        recordedBy: { type: 'person', id: 'curator' }, recordedAt: '2026-06-01',
      }],
      statements: [
        { id: 's-eval', uses: ['evaluate'], effect: 'grant', evidence: ['permission-7'],
          conditions: { expiresAt: '2028-01-01' } },
        { id: 's-ads', uses: ['commercial'], effect: 'deny' },
      ],
    },
    { id: 'crop-1', kind: 'transformed', parents: ['photo-1'] },
    { id: 'split-1', kind: 'dataset', parents: ['photo-1'] },
    { id: 'model-1', kind: 'model', parents: ['split-1'] },
  ],
};

const engine = createRightsEngine({ policy: { id: 'example', version: '1' }, catalog, now });
const context = { commercial: false, remote: false };
let last;
const journal = [];
for (const [use, extra] of [
  ['evaluate', {}], ['train', {}], ['evaluate', { commercial: true }], ['evaluate', { remote: true }],
]) {
  const decision = engine.decide({ subjectId: 'photo-1', use, context: { ...context, ...extra } });
  journal.push((last = journalEntry(decision, last)));
  console.log(use, JSON.stringify(extra), '->', decision.outcome,
    [...new Set(decision.reasons.map((r) => r.code))].join(', '));
}
console.log('journal head', verifyJournal(journal).slice(0, 12));

const plan = planDeletion({ catalog, now, subjectIds: ['photo-1'] });
console.log('to delete', plan.items.map((i) => i.subjectId), 'executed:', plan.executed);
console.log('models to review', plan.models.map((m) => m.subjectId));
console.log(plan.notice);
