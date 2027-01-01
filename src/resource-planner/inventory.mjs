// Merges observations of one host. Disagreements are kept visible and resolved conservatively.
import { compare, ensure, LEVELS, validateObservation } from './validate.mjs';

const rank = (level) => LEVELS.indexOf(level);
const smaller = new Set(['totalBytes', 'availableBytes', 'virtualTotalBytes', 'virtualAvailableBytes',
  'physicalCores', 'logicalCores']);

// Returns the fact to keep; records a conflict when sources really disagree.
// `shared` and `unified` are two names for the host's memory.
const sameMemory = (key, a, b) => key === 'memoryType' && [a, b].every((v) => v === 'shared' || v === 'unified');

function settle(current, value, level, source, key, path, conflicts) {
  const fact = { value, level, source };
  if (!current) return fact;
  const differs = typeof value === 'number'
    // Free memory moves between two probes; only large gaps are contradictions.
    ? Math.abs(value - current.value) > (key.startsWith('available') ? 0.25 : 0.05) * Math.max(value, current.value)
    : normalize(value) !== normalize(current.value);
  // Tools name devices and drivers in different notations: that is not a contradiction.
  if (differs && !['stableId', 'driver'].includes(key) && !sameMemory(key, value, current.value)) conflicts.push({ field: path,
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

const capacities = [['totalBytes', 'availableBytes'], ['virtualTotalBytes', 'virtualAvailableBytes']];
const impossible = (field, total, available) => ({ field, reason: 'available-exceeds-total',
  values: [total, available] });

// Free space above the total is impossible: the free figure becomes unknown and the fact stays visible.
function withoutImpossible(values, path, source, conflicts) {
  const kept = { ...values };
  for (const [total, free] of capacities)
    if (kept[total] !== undefined && kept[free] !== undefined && kept[free] > kept[total]) {
      conflicts.push(impossible(`${path}.${free}`, { value: kept[total], source }, { value: kept[free], source }));
      delete kept[free];
    }
  return kept;
}

// The same check across sources, once their facts are merged.
function dropImpossible(facts, path, conflicts) {
  for (const [total, free] of capacities)
    if (facts[total] && facts[free] && facts[free].value > facts[total].value) {
      const pick = ({ value, source }) => ({ value, source });
      conflicts.push(impossible(`${path}.${free}`, pick(facts[total]), pick(facts[free])));
      delete facts[free];
    }
}

/** `sources`: [{ source, level, observation }] of the same host. */
export function mergeInventory(sources) {
  const inventory = { schemaVersion: 1, host: {}, cpu: {}, memory: {}, accelerators: [], links: [],
    storage: {}, software: {}, conflicts: [] };
  const { conflicts, accelerators } = inventory;
  // Strongest and most identifying sources first, so that devices are matched against them.
  const ordered = [...sources].sort((a, b) => rank(b.level) - rank(a.level) || compare(a.source, b.source));
  const raised = new Map();
  for (const { source, level, observation } of ordered) {
    ensure(LEVELS.includes(level), 'invalid-inventory', 'level');
    const valid = validateObservation(observation);
    const own = valid.level ?? level;
    // A source can never claim more than the host grants it.
    const cap = (claimed) => (claimed && rank(claimed) < rank(level) ? claimed : level);
    for (const group of ['host', 'cpu', 'memory', 'storage', 'software'])
      mergeInto(inventory[group], valid[group] && withoutImpossible(valid[group], group, source, conflicts),
        cap(own), source, group, conflicts);
    const taken = new Set();
    for (const device of valid.accelerators ?? []) {
      const { level: claimed, index, ...fields } = device;
      let target = match(accelerators, device, taken);
      if (!target) {
        target = {};
        accelerators.push(target);
      }
      taken.add(target);
      const path = `accelerator:${target.model?.value ?? device.model}`;
      const before = conflicts.length;
      mergeInto(target, withoutImpossible(fields, path, source, conflicts), cap(claimed ?? own), source,
        path, conflicts);
      raised.set(target, [...(raised.get(target) ?? []), ...conflicts.slice(before)]);
    }
    for (const link of valid.links ?? []) inventory.links.push({ ...link, level: cap(own), source });
  }
  for (const [device, found] of raised)
    for (const conflict of found)
      conflict.field = `accelerator:${device.model.value}.${conflict.field.slice(conflict.field.lastIndexOf('.') + 1)}`;
  for (const group of ['memory', 'storage']) dropImpossible(inventory[group], group, conflicts);
  for (const device of accelerators) dropImpossible(device, `accelerator:${device.model.value}`, conflicts);
  accelerators.sort((a, b) => compare(a.model.value, b.model.value) ||
    compare(a.stableId?.value ?? '', b.stableId?.value ?? ''));
  accelerators.forEach((device, i) => { device.id = `accelerator-${i}`; });
  return inventory;
}
