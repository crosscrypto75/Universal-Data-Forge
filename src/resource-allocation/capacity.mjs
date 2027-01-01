// Pure capacity arithmetic. `holders` are the reservations that still count.
import { compare, sum } from './core.mjs';
import { logical, measured } from './schema.mjs';

/** What `name` can still give at this priority, and why if nothing can be said. */
export function capacityOf(policy, inventory, holders, name, priority = 0) {
  const envelope = policy.envelope[name];
  if (envelope === undefined) return { status: 'not-allocatable' };
  const seen = inventory?.resources[name];
  let physical = envelope;
  const margin = policy.margins[name] ?? 0;
  if (!logical(name)) {
    if (seen?.contradictory) return { status: 'contradictory' };
    if (seen?.unavailable) return { status: 'unavailable' };
    if (seen?.total === undefined) return { status: 'unknown-capacity' };
    if (measured(name) && seen.available === undefined) return { status: 'unknown-capacity' };
    physical = Math.min(envelope, Math.floor(seen.total * (1 - margin)));
  }
  const withheld = sum(policy.reserved.filter((r) => r.resource === name && priority < r.minPriority)
    .map((r) => r.amount));
  const limit = Math.max(0, physical - withheld);
  const held = holders.filter((h) => h.grants[name]);
  const reserved = sum(held.map((h) => h.grants[name]));
  let free = limit - reserved;
  let external = null;
  let shortfall = 0;
  if (measured(name) && !logical(name)) {
    // A measure of free memory already contains what active holders use. Only what they have not yet taken
    // is subtracted, and only a use reported before the measure is known to be inside it.
    const inside = (h) => (h.usage && h.usage.at <= inventory.observedAt ? h.usage.amounts[name] ?? 0 : 0);
    const pending = sum(held.map((h) => Math.max(0, h.grants[name] - inside(h))));
    const room = seen.available - Math.floor(seen.total * margin);
    free = Math.min(free, room - pending - withheld);
    // Something else took what holders have not used yet.
    shortfall = held.length ? pending - room : 0;
    external = Math.max(0, seen.total - seen.available - sum(held.map(inside)));
  }
  return { status: 'ok', limit, physical, reserved, free: Math.max(0, free), deficit: Math.max(0, reserved - physical, shortfall),
    external, total: seen?.total ?? null, available: seen?.available ?? null };
}

function take(policy, inventory, holders, name, demand, priority) {
  const c = capacityOf(policy, inventory, holders, name, priority);
  if (c.status !== 'ok') return { reason: `${name}: ${c.status}` };
  const give = Math.min(demand.desired, demand.max, c.free);
  return give >= demand.min ? { give } : { reason: `${name}: insufficient (${c.free} < ${demand.min})` };
}

/** Everything or nothing. Each device has to satisfy the request on its own: memories are never added. */
export function fit(policy, inventory, holders, request) {
  const priority = request.priority;
  const demands = structuredClone(request.demands);
  const grants = {};
  const devices = [];
  const reasons = [];
  const wanted = request.gpus;
  if (wanted) {
    if (!policy.strategies.includes(wanted.strategy))
      return { ok: false, reasons: [`strategy-not-executable: ${wanted.strategy}`] };
    let shared = 0;
    for (const id of Object.keys(inventory?.devices ?? {}).sort(compare)) {
      if (devices.length === wanted.count) break;
      const device = inventory.devices[id];
      const no = (why) => reasons.push(`${id}: ${why}`);
      if (wanted.allowed && !wanted.allowed.includes(id)) { no('not-allowed'); continue; }
      if (!device.runtimes.includes(wanted.runtime)) { no('incompatible-runtime'); continue; }
      if (!['dedicated', 'shared', 'unified'].includes(device.memoryType)) { no('unknown-memory-type'); continue; }
      const slots = policy.envelope[`gpu:${id}`] ?? 0;
      const need = wanted.sharing === 'exclusive' ? Math.max(1, slots) : 1;
      const slot = take(policy, inventory, holders, `gpu:${id}`, { min: need, desired: need, max: need }, priority);
      if (slot.reason) { no(slot.reason); continue; }
      if (device.memoryType === 'dedicated') {
        const bytes = wanted.vramBytes;
        const memory = take(policy, inventory, holders, `vram:${id}`, { min: bytes, desired: bytes, max: bytes }, priority);
        if (memory.reason) { no(memory.reason); continue; }
        grants[`vram:${id}`] = bytes;
      } else shared += wanted.vramBytes;
      grants[`gpu:${id}`] = slot.give;
      devices.push(id);
    }
    if (devices.length < wanted.count) return { ok: false, reasons: reasons.length ? reasons : ['no-device'] };
    // Graphics memory taken from the host comes on top of what is asked from RAM.
    if (shared) {
      const ram = demands.ram ?? { min: 0, desired: 0, max: 0 };
      demands.ram = { min: ram.min + shared, desired: ram.desired + shared, max: ram.max + shared };
    }
  }
  for (const name of Object.keys(demands).sort(compare)) {
    const got = take(policy, inventory, holders, name, demands[name], priority);
    if (got.reason) return { ok: false, reasons: [got.reason] };
    grants[name] = got.give;
  }
  return { ok: true, grants, devices, reasons: [] };
}

/** The same request on an empty machine: a refusal here can never be cured by waiting. */
export function everFits(policy, inventory, request) {
  const idle = inventory && { ...inventory, resources: Object.fromEntries(Object.entries(inventory.resources)
    .map(([name, r]) => [name, { ...r, available: r.available === undefined ? undefined : r.total }])) };
  return fit(policy, idle, [], request);
}
