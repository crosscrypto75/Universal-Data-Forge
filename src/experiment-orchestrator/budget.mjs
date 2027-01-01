// Planned, reserved, consumed and unknown are kept apart. Unknown is never counted as zero.
import { ACTIVE } from './machines.mjs';
import { compare, known } from './core.mjs';

export function elapsedSeconds(campaign, now) {
  return (campaign.activeMs + (campaign.activeSince ? now - campaign.activeSince : 0)) / 1000;
}

export function limitsOf(campaign) {
  const { budgets, hardware } = campaign.manifest;
  return { ...budgets, ...campaign.policy.limits, ...campaign.amendments.at(-1)?.budgets,
    maxRamBytes: hardware.maxRamBytes, maxVramBytes: hardware.maxVramBytes,
    storageBytes: campaign.amendments.at(-1)?.budgets.storageBytes ?? hardware.storageBytes };
}

const add = (list) => list.reduce((a, b) => a + b, 0);

export function usage(campaign, now) {
  const experiments = Object.values(campaign.experiments);
  const attempts = experiments.flatMap((x) => x.attempts);
  const held = experiments.filter((x) => x.reservation);
  const figure = (key, done, limit) => {
    const consumed = add(done.map((a) => a[key]).filter(known));
    const unknown = done.filter((a) => !known(a[key])).length;
    const reserved = add(held.map((x) => x.reservation[key]).filter(known));
    return { limit: limit ?? null, reserved, consumed, unknownEntries: unknown,
      reservedUnknown: held.filter((x) => !known(x.reservation[key])).length,
      remaining: limit === undefined || unknown ? null : limit - consumed - reserved };
  };
  const limits = limitsOf(campaign);
  const closed = attempts.filter((a) => a.closed);
  // What an unmetered attempt had reserved stays charged against the limit.
  const assumed = (measured, reserved) => add(closed.filter((a) => !known(a[measured]))
    .map((a) => a[reserved]).filter(known));
  const hours = (gpu) => closed.filter((a) => (a.device !== 'cpu') === gpu)
    .map((a) => ({ hours: known(a.seconds) ? a.seconds / 3600 : null }));
  const reservedHours = (gpu) => held.filter((x) => (x.reservation.device !== 'cpu') === gpu)
    .map((x) => ({ reservation: { hours: x.reservation.seconds / 3600 } }));
  const clock = elapsedSeconds(campaign, now);
  const compute = (gpu, limit) => {
    const consumed = add(hours(gpu).map((h) => h.hours).filter(known));
    const unknown = hours(gpu).filter((h) => !known(h.hours)).length;
    const reserved = add(reservedHours(gpu).map((h) => h.reservation.hours));
    const charged = assumed('seconds', 'reservedSeconds') === 0 ? 0 : add(closed
      .filter((a) => (a.device !== 'cpu') === gpu && !known(a.seconds))
      .map((a) => (a.reservedSeconds ?? 0) / 3600));
    return { limit: limit ?? null, reserved, consumed, unknownEntries: unknown, assumed: charged,
      remaining: limit === undefined || unknown ? null : limit - consumed - reserved };
  };
  return {
    planned: campaign.plan.budget,
    experiments: { limit: limits.maxExperiments,
      consumed: experiments.filter((x) => x.attempts.length).length },
    campaignSeconds: { limit: limits.maxCampaignSeconds, consumed: clock,
      remaining: limits.maxCampaignSeconds - clock },
    computeSeconds: figure('seconds', closed, undefined),
    cost: { ...figure('cost', closed, limits.maxCost.amount), assumed: assumed('cost', 'reservedCost'),
      currency: limits.maxCost.currency },
    cpuHours: compute(false, limits.maxCpuHours),
    gpuHours: compute(true, limits.maxGpuHours),
    storageBytes: { limit: limits.storageBytes,
      reserved: add(held.map((x) => x.reservation.storageBytes ?? 0)),
      consumed: add(attempts.map((a) => a.storageBytes ?? 0)) },
  };
}

/** Limits already passed, whatever is still running. */
export function overruns(campaign, now) {
  const u = usage(campaign, now);
  const found = [];
  if (u.campaignSeconds.consumed > u.campaignSeconds.limit) found.push('campaign-duration');
  if (u.cost.consumed > u.cost.limit) found.push('cost');
  if (u.cpuHours.limit !== null && u.cpuHours.consumed > u.cpuHours.limit) found.push('cpu-hours');
  if (u.gpuHours.limit !== null && u.gpuHours.consumed > u.gpuHours.limit) found.push('gpu-hours');
  return found;
}

const estimateFor = (x) => x.estimate ?? {};

/** What must be acknowledged by name because it cannot be checked. */
export function unknowns(campaign) {
  const list = new Set(campaign.plan.approvalRequired ?? []);
  for (const x of Object.values(campaign.experiments)) {
    if (x.state === 'excluded') continue;
    const e = estimateFor(x);
    if (!known(e.cost?.upper)) list.add('unknown-cost');
    if (!known(e.seconds?.upper)) list.add('unknown-seconds');
    if (!known(e.ramBytes)) list.add('unknown-ramBytes');
  }
  return [...list].sort(compare);
}

/**
 * Finds whether one experiment fits now, against its campaign and against everything held by any
 * campaign. Returns { reservation } or { blocked }.
 */
export function reserve(state, campaign, experiment, capacity, now) {
  const limits = limitsOf(campaign);
  const e = estimateFor(experiment);
  const margin = limits.safetyMargin ?? 0.15;
  const ack = new Set(campaign.approval.acknowledges);
  const blocked = (reason) => ({ blocked: reason });
  const held = Object.values(state.campaigns).flatMap((c) => Object.values(c.experiments)
    .filter((x) => x.reservation).map((x) => ({ campaign: c.id, ...x.reservation })));
  const mine = held.filter((r) => r.campaign === campaign.id);
  if (mine.length >= limits.maxConcurrent) return blocked('concurrency');
  const u = usage(campaign, now);
  // Every reservation already has its attempt, so running experiments are counted once.
  if (!experiment.attempts.length && u.experiments.consumed >= limits.maxExperiments)
    return blocked('experiment-budget');

  const pad = (v) => (known(v) ? v * (1 + margin) : null);
  const reservation = {
    // An unknown duration reserves the whole per-experiment allowance, which is then enforced.
    seconds: Math.min(pad(e.seconds?.upper) ?? limits.maxExperimentSeconds, limits.maxExperimentSeconds),
    cost: pad(e.cost?.upper), ramBytes: pad(e.ramBytes), vramBytes: pad(e.vramBytes),
    storageBytes: pad(e.storageBytes), first: !experiment.attempts.length,
  };
  if (known(e.seconds?.upper) && e.seconds.upper > limits.maxExperimentSeconds)
    return blocked('experiment-duration');
  if (u.campaignSeconds.consumed + reservation.seconds > limits.maxCampaignSeconds)
    return blocked('campaign-duration');

  if (reservation.cost === null) {
    if (!ack.has('unknown-cost')) return blocked('unknown-cost');
    // With nothing to subtract, such experiments run one at a time.
    if (mine.length) return blocked('unknown-cost-runs-alone');
  } else if (u.cost.consumed + u.cost.assumed + u.cost.reserved + reservation.cost > u.cost.limit)
    return blocked('cost-budget');
  if (mine.some((r) => r.cost === null)) return blocked('unknown-cost-runs-alone');

  const total = (list, key) => add(list.map((r) => r[key]).filter(known));
  if (reservation.ramBytes === null) {
    if (!ack.has('unknown-ramBytes')) return blocked('unknown-memory');
    if (held.length) return blocked('unknown-memory-runs-alone');
  } else {
    if (held.some((r) => r.ramBytes === null)) return blocked('unknown-memory-runs-alone');
    if (total(mine, 'ramBytes') + reservation.ramBytes > limits.maxRamBytes) return blocked('ram-budget');
    if (known(capacity.ramBytes) && total(held, 'ramBytes') + reservation.ramBytes > capacity.ramBytes)
      return blocked('ram-unavailable');
  }
  if (!known(capacity.ramBytes)) {
    if (!ack.has('unknown-capacity')) return blocked('unknown-capacity');
    if (held.length) return blocked('unknown-capacity-runs-alone');
  }

  const allowed = campaign.manifest.hardware.devices;
  if (e.device === 'cpu' || (!e.device && allowed.includes('cpu'))) {
    reservation.device = 'cpu';
  } else {
    // One experiment per accelerator: memory of different devices is never added together.
    const free = allowed.filter((id) => id !== 'cpu').find((id) => {
      const device = (capacity.accelerators ?? []).find((a) => a.id === id);
      return device && !held.some((r) => r.device === id) && known(reservation.vramBytes) &&
        known(device.vramBytes) && reservation.vramBytes <= device.vramBytes &&
        (limits.maxVramBytes === undefined || reservation.vramBytes <= limits.maxVramBytes);
    });
    if (!free) return blocked('device-unavailable');
    reservation.device = free;
  }
  const disk = u.storageBytes.consumed + u.storageBytes.reserved + (reservation.storageBytes ?? 0);
  if (disk > limits.storageBytes || (known(capacity.storageBytes) &&
    total(held, 'storageBytes') + (reservation.storageBytes ?? 0) > capacity.storageBytes))
    return blocked('storage');
  for (const [limit, gpu] of [[limits.maxCpuHours, false], [limits.maxGpuHours, true]]) {
    const figure = gpu ? u.gpuHours : u.cpuHours;
    if (limit !== undefined && (reservation.device !== 'cpu') === gpu &&
      figure.consumed + figure.assumed + figure.reserved + reservation.seconds / 3600 > limit)
      return blocked(gpu ? 'gpu-hours' : 'cpu-hours');
  }
  return { reservation };
}

export const holds = (experiment) => ACTIVE.includes(experiment.state);
