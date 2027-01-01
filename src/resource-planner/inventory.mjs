// Merges observations of one host. Disagreements are kept visible and resolved conservatively.
import { compare, ensure, LEVELS, validateObservation } from './validate.mjs';

const rank = (level) => LEVELS.indexOf(level);
const smaller = new Set(['totalBytes', 'availableBytes', 'virtualTotalBytes', 'virtualAvailableBytes',
  'physicalCores', 'logicalCores']);

// Returns the fact to keep; records a conflict when sources really disagree.
function settle(current, value, level, source, key, path, conflicts) {
  const fact = { value, level, source };
  if (!current) return fact;
  const differs = typeof value === 'number'
    // Free memory moves between two probes; only large gaps are contradictions.
    ? Math.abs(value - current.value) > (key.startsWith('available') ? 0.25 : 0.05) * Math.max(value, current.value)
    : normalize(value) !== normalize(current.value);
  // Tools name devices and drivers in different notations: that is not a contradiction.
  if (differs && !['stableId', 'driver'].includes(key)) conflicts.push({ field: path,
    values: [{ value: current.value, source: current.source }, { value, source }] });
  if (rank(level) !== rank(current.level)) return rank(level) > rank(current.level) ? fact : current;
  return smaller.has(key) && value < current.value ? fact : current;
}

const normalize = (value) => String(value).toLowerCase()
  .replace(/\((r|tm)\)|\b(nvidia|amd|intel|graphics|corporation)\b/g, '').replace(/[^a-z0-9]/g, '');

function mergeInto(target, values, level, source, path, conflicts) {
  for (const [key, value] of Object.entries(values ?? {})) {
    if (Array.isArray(value)) {
      target[key] ??= {};
      for (const item of value)
        if (!target[key][item] || rank(level) > rank(target[key][item])) target[key][item] = level;
    } else target[key] = settle(target[key], value, level, source, key, `${path}.${key}`, conflicts);
  }
}

function match(devices, incoming, taken) {
  const free = devices.filter((d) => !taken.has(d));
  if (incoming.stableId) {
    const same = free.find((d) => d.stableId?.value === incoming.stableId);
    if (same) return same;
  }
  // Without a shared identifier, same model in order of appearance.
  return free.find((d) => normalize(d.model.value) === normalize(incoming.model) &&
    !(incoming.stableId && d.stableId && d.stableId.value.split(':')[0] === incoming.stableId.split(':')[0]));
}

/** `sources`: [{ source, level, observation }] of the same host. */
export function mergeInventory(sources) {
  const inventory = { schemaVersion: 1, host: {}, cpu: {}, memory: {}, accelerators: [], links: [],
    storage: {}, software: {}, conflicts: [] };
  const { conflicts, accelerators } = inventory;
  // Strongest and most identifying sources first, so that devices are matched against them.
  const ordered = [...sources].sort((a, b) => rank(b.level) - rank(a.level) || compare(a.source, b.source));
  for (const { source, level, observation } of ordered) {
    ensure(LEVELS.includes(level), 'invalid-inventory', 'level');
    const valid = validateObservation(observation);
    const own = valid.level ?? level;
    // A source can never claim more than the host grants it.
    const cap = (claimed) => (claimed && rank(claimed) < rank(level) ? claimed : level);
    for (const group of ['host', 'cpu', 'memory', 'storage', 'software'])
      mergeInto(inventory[group], valid[group], cap(own), source, group, conflicts);
    const taken = new Set();
    for (const device of valid.accelerators ?? []) {
      const { level: claimed, index, ...fields } = device;
      let target = match(accelerators, device, taken);
      if (!target) {
        target = {};
        accelerators.push(target);
      }
      taken.add(target);
      mergeInto(target, fields, cap(claimed ?? own), source,
        `accelerator:${target.model?.value ?? device.model}`, conflicts);
    }
    for (const link of valid.links ?? []) inventory.links.push({ ...link, level: cap(own), source });
  }
  accelerators.sort((a, b) => compare(a.model.value, b.model.value) ||
    compare(a.stableId?.value ?? '', b.stableId?.value ?? ''));
  accelerators.forEach((device, i) => { device.id = `accelerator-${i}`; });
  return inventory;
}
