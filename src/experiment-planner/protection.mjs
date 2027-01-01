// What a split is comes from the host's authority, never from the manifest or an agent.
import { ensure } from './core.mjs';

export function confirmSplits(manifest, splitAuthority, sealed = []) {
  ensure(typeof splitAuthority === 'function', 'protected-evaluation', 'a split authority is required');
  const splits = manifest.splits.map((split) => {
    const found = splitAuthority(split.id, split.role);
    const version = manifest.datasets.find((d) => d.id === split.datasetId).version;
    ensure(found && found.role === split.role && /^[a-f0-9]{64}$/.test(found.digest ?? ''),
      'protected-evaluation', `split ${split.id} is not confirmed as ${split.role}`);
    ensure(found.datasetVersion === version, 'invalid-input', `split ${split.id} is of another dataset version`);
    ensure(!sealed.includes(found.digest), 'protected-evaluation', 'sealed final-test set');
    return { id: split.id, datasetId: split.datasetId, role: split.role, digest: found.digest };
  });
  ensure(!splits.some((a) => a.role === 'train' &&
    splits.some((b) => b.role === 'validation' && b.digest === a.digest)),
  'protected-evaluation', 'training and validation are the same set');
  return splits;
}

/** Results may steer the search only if they come from a confirmed validation split. */
export function checkEvidence(result, splits, sealed = []) {
  ensure(['development', 'validation'].includes(result.stage), 'protected-evaluation',
    'only development or validation results may be used');
  ensure(!sealed.includes(result.evaluationSha256), 'protected-evaluation', 'sealed final-test set');
  ensure(splits.some((s) => s.role === 'validation' && s.digest === result.evaluationSha256),
    'protected-evaluation', 'result is not from a confirmed validation split');
}

export function approvedValidation(plan) {
  const validations = plan.splits.filter((split) => split.role === 'validation');
  return plan.validationSplitId ? validations.find(({ id }) => id === plan.validationSplitId) :
    validations.length === 1 ? validations[0] : null;
}
