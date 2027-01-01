// One verdict from the authorities UFD already has. Anything missing or unreachable refuses.
import { compare } from './core.mjs';

export const VERDICTS = Object.freeze(['authorized', 'revoked', 'ancestor-blocked', 'awaiting-reevaluation',
  'denied', 'unavailable']);

export async function authorize({ registry, rights, provenance }, deployment) {
  const say = (verdict, reasons, model) => ({ verdict, reasons: reasons.sort(compare), model });
  let model;
  try { model = await registry.describe(deployment.revisionId, deployment.channel); } catch {
    return say('unavailable', ['registry']);
  }
  if (!model || model.revisionId !== deployment.revisionId || model.modelId !== deployment.modelId)
    return say('denied', ['unknown-revision']);
  const restrictions = model.restrictions ?? ['unknown'];
  // A direct revocation and an inherited block are different facts, and both are kept.
  if (restrictions.some((r) => r.startsWith('revoked'))) return say('revoked', [...restrictions], model);
  if (restrictions.includes('ancestor-revoked')) return say('ancestor-blocked', [...restrictions], model);
  if (restrictions.length) return say('denied', [...restrictions], model);
  if (model.approval !== 'approved')
    return say(model.approval === 'stale' || model.approval === 'pending' ? 'awaiting-reevaluation' : 'denied',
      [`approval-${model.approval ?? 'unknown'}`], model);
  let decision;
  try { decision = await rights.decide({ revisionId: model.revisionId, use: 'inference', model }); } catch {
    return say('unavailable', ['rights'], model);
  }
  if (decision?.outcome !== 'allowed') return say('denied', [`rights-${decision?.outcome ?? 'unknown'}`], model);
  let origin;
  try { origin = await provenance.check(model); } catch { return say('unavailable', ['provenance'], model); }
  if (origin?.status !== 'verified') return say('denied', [`provenance-${origin?.status ?? 'absent'}`], model);
  return { verdict: 'authorized', reasons: [], model,
    references: { rights: decision.reference ?? null, provenance: origin.reference ?? null } };
}

/** Defaults: no authority, no permission. */
export const denyAll = Object.freeze({
  rights: { decide: async () => ({ outcome: 'unknown' }) },
  provenance: { check: async () => ({ status: 'absent' }) },
});
