// The single place where capacity is granted and given back. It records logical reservations: it cannot
// stop a process or stop one that does not ask from using the machine.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { amount, compare, digest, ensure, token } from './core.mjs';
import { capacityOf, everFits, fit } from './capacity.mjs';
import { openDatabase } from './db.mjs';
import { checkInventory, checkPolicy, checkRequest } from './schema.mjs';

/** States whose resources are still counted. Time alone only frees a reservation never activated. */
export const HELD = Object.freeze(['reserved', 'activating', 'active', 'releasing', 'unknown', 'quarantined']);
export const FINAL = Object.freeze(['released', 'rejected', 'cancelled', 'expired']);
export const TRANSITIONS = Object.freeze({
  requested: ['queued', 'reserved', 'rejected'],
  queued: ['reserved', 'rejected', 'cancelled', 'expired'],
  reserved: ['activating', 'released', 'cancelled', 'expired'],
  activating: ['active', 'releasing', 'released', 'unknown', 'quarantined'],
  active: ['releasing', 'released', 'unknown', 'quarantined'],
  releasing: ['released', 'unknown', 'quarantined'],
  unknown: ['active', 'releasing', 'released', 'quarantined'],
  quarantined: ['released'],
  // A refusal created no reservation, so the same request may be evaluated again.
  released: [], rejected: ['requested'], cancelled: ['requested'], expired: ['requested'],
});

export function createAllocationAuthority({ path, policy: input, inventory: provider, clock = Date.now,
  isOperator = () => false, maxRequestBytes = 8192, storage, adoptPolicy } = {}) {
  ensure(typeof path === 'string' && path, 'invalid-input', 'path');
  const policy = checkPolicy(input);
  const policyDigest = digest(policy);
  const db = openDatabase(path, storage);
  try {
    // Two processes must not decide with different envelopes.
    db.transaction(() => {
      const known = db.meta('policy');
      if (!known) db.setMeta('policy', policyDigest);
      else if (known !== policyDigest) {
        // Changing the envelope is an operator's act, and stays in the history. Other processes must reopen.
        ensure(adoptPolicy && isOperator(adoptPolicy.operator), 'policy-mismatch',
          'this store was opened with another policy');
        db.setMeta('policy', policyDigest);
        db.append(null, { at: clock(), type: 'policy-adopted', operator: adoptPolicy.operator, from: known,
          to: policyDigest, version: policy.version });
      }
    });
  } catch (error) { db.close(); throw error; }

  const secret = db.transaction(() => db.meta('secret'), { safety: true });
  const tokenFor = (r) => createHmac('sha256', secret).update(`${r.id}:${r.fence}`).digest('hex');
  const inventoryNow = () => {
    const stored = db.meta('inventory');
    return stored ? JSON.parse(stored) : null;
  };
  const fresh = (inventory, now) => inventory !== null && inventory.observedAt <= now + 5000 &&
    now - inventory.observedAt <= policy.maxInventoryAgeMs;

  function record(inventory) {
    const next = checkInventory(inventory);
    db.transaction(() => {
      const known = inventoryNow();
      // A record from the future (the clock went back) does not shut out the measures that follow.
      if (!known || next.observedAt >= known.observedAt || known.observedAt > clock() + 5000) db.setMeta('inventory', JSON.stringify(next));
    }, { safety: true });
  }
  /** A stale inventory is measured again; if that fails, nothing is admitted on it. */
  async function refresh(force = false) {
    if (!provider || !force && fresh(db.transaction(inventoryNow, { safety: true }), clock())) return;
    let observed;
    try { observed = await provider(); } catch { return; }
    record(observed);
  }

  const holders = () => db.rows(`WHERE state IN (${HELD.map(() => '?').join(',')})`, ...HELD);
  const event = (r, type, now, detail = {}) => db.append(r.id, { at: now, type, reservation: r.id, owner: r.owner,
    state: r.state, fence: r.fence, policy: policy.version, policyDigest, ...detail });
  function move(r, to, now, detail) {
    ensure(TRANSITIONS[r.state]?.includes(to), 'invalid-transition', `${r.state} -> ${to}`);
    const from = r.state;
    r.state = to;
    r.updatedAt = now;
    event(r, 'transition', now, { from, ...detail });
    db.save(r);
  }
  const used = (inventory, names) => inventory && { observedAt: inventory.observedAt, source: inventory.source,
    digest: digest(inventory), resources: Object.fromEntries(names.filter((n) => inventory.resources[n])
      .map((n) => [n, inventory.resources[n]])) };

  function grant(r, plan, inventory, now) {
    r.grants = plan.grants;
    r.devices = plan.devices;
    r.reasons = [];
    r.fence = Number(db.meta('fence') ?? 0) + 1;
    db.setMeta('fence', r.fence);
    r.leaseUntil = now + r.leaseMs;
    move(r, 'reserved', now, { grants: r.grants, devices: r.devices,
      inventory: used(inventory, Object.keys(r.grants)) });
  }

  /** Deadlines, then the queue. Runs inside every transaction that may change what is free. */
  function settle(now) {
    for (const r of db.rows("WHERE state IN ('queued','reserved','activating','active','releasing')")) {
      if (r.state === 'queued') {
        if (now >= r.queueUntil) move(r, 'expired', now, { reasons: ['queue-timeout'] });
      } else if (now >= r.leaseUntil) {
        // A reservation never activated has, by contract, no process. Any other may still be running.
        if (r.state === 'reserved') move(r, 'expired', now, { reasons: ['lease-expired-before-activation'] });
        else move(r, 'unknown', now, { reasons: ['lease-expired'] });
      }
    }
    const inventory = inventoryNow();
    if (!fresh(inventory, now)) return;
    const age = (r) => now - r.queuedAt;
    const rank = (r) => r.request.priority + Math.floor(age(r) / policy.queue.agingMs);
    const waiting = db.rows("WHERE state = 'queued'").sort((a, b) => rank(b) - rank(a) || a.order - b.order);
    const claimed = new Set();
    for (const r of waiting) {
      const plan = fit(policy, inventory, holders(), r.request);
      const names = plan.ok ? Object.keys(plan.grants) : Object.keys(r.request.demands);
      if (plan.ok && !names.some((n) => claimed.has(n))) grant(r, plan, inventory, now);
      else {
        r.reasons = plan.ok ? ['behind-an-older-request'] : plan.reasons;
        db.save(r);
        // Once it has waited too long, nothing behind it may take what it is waiting for.
        if (age(r) >= policy.queue.starveMs) names.forEach((n) => claimed.add(n));
      }
    }
  }

  function transaction(work, options = { safety: true }) {
    return db.transaction(() => {
      const now = clock();
      ensure(db.meta('policy') === policyDigest, 'policy-mismatch', 'the policy was changed: reopen');
      db.compact(policy.retention, FINAL);
      settle(now);
      return work(now);
    }, options);
  }

  const view = (r, withToken = false) => ({ id: r.id, owner: r.owner, consumer: r.request.consumer, state: r.state,
    fence: r.fence, grants: r.grants, devices: r.devices, reasons: r.reasons, leaseUntil: r.leaseUntil,
    actionRequired: r.actionRequired ?? null,
    binding: { engine: r.request.engine, architecture: r.request.architecture, reference: r.request.reference ?? null },
    ...(withToken && HELD.includes(r.state) ? { token: tokenFor(r) } : {}) });
  const find = (id) => {
    const [r] = db.rows('WHERE id = ?', String(id));
    ensure(r, 'unknown-reservation');
    return r;
  };
  /** The owner, holding the token of the current generation. */
  function owned({ id, owner, token: presented }) {
    const r = find(id);
    const expected = Buffer.from(tokenFor(r));
    const given = Buffer.from(String(presented));
    ensure(r.owner === owner && given.length === expected.length && timingSafeEqual(given, expected),
      'not-owner', 'wrong owner or stale token');
    return r;
  }

  async function requestReservation(input) {
    const request = checkRequest(input, maxRequestBytes);
    ensure(request.priority <= (policy.priority.perOwner[request.owner] ?? policy.priority.max), 'not-authorised',
      'priority');
    ensure((request.leaseMs ?? policy.leaseMs) <= policy.maxLeaseMs, 'invalid-input', 'leaseMs');
    await refresh();
    const content = digest({ ...request, ifUnavailable: undefined, queueTimeoutMs: undefined });
    const id = `res-${digest([request.owner, request.key]).slice(0, 32)}`;
    // Admissions stop before the store is full; what remains is for releasing.
    return transaction((now) => {
      const [existing] = db.rows('WHERE owner = ? AND idem = ?', request.owner, request.key);
      if (existing) {
        ensure(existing.content === content, 'idempotency-conflict', 'this key was used for another request');
        if (!['rejected', 'cancelled', 'expired'].includes(existing.state))
          return view(existing, existing.owner === request.owner);
      }
      ensure(db.used() < Math.floor(db.maxPages * 0.75), 'store-full', 'no new admission');
      const inventory = inventoryNow();
      const r = existing ?? { id, owner: request.owner, requester: request.owner, key: request.key, content, state: 'requested', fence: 0 };
      Object.assign(r, { owner: request.owner, request, grants: {}, devices: [], reasons: [], leaseMs: request.leaseMs ?? policy.leaseMs,
        queuedAt: now, queueUntil: now + (request.queueTimeoutMs ?? policy.queue.timeoutMs), actionRequired: null,
        usage: null, order: Number(db.meta('order') ?? 0) + 1 });
      db.setMeta('order', r.order);
      if (existing) move(r, 'requested', now);
      event(r, 'requested', now, { request });
      const reject = (reasons) => {
        r.reasons = reasons;
        move(r, 'rejected', now, { reasons, inventory: used(inventory, Object.keys(request.demands)) });
        return view(r);
      };
      if (!fresh(inventory, now)) return reject(['stale-inventory']);
      const possible = everFits(policy, inventory, request);
      if (!possible.ok) return reject(['exceeds-capacity', ...possible.reasons]);
      const queued = db.rows("WHERE state = 'queued'");
      move(r, 'queued', now);
      settle(now);
      const after = find(r.id);
      if (after.state !== 'queued') return view(after, true);
      const full = queued.length >= policy.queue.max ||
        queued.filter((q) => q.owner === r.owner).length >= policy.queue.perOwner;
      if (request.ifUnavailable === 'reject' || full) {
        move(after, 'rejected', now, { reasons: full ? ['queue-full'] : after.reasons });
        after.reasons = full ? ['queue-full'] : after.reasons;
        db.save(after);
      }
      return view(after);
    }, { safety: false });
  }

  function current(id, { owner }) {
    return transaction((now) => {
      const r = find(id);
      ensure(r.owner === owner || isOperator(owner), 'not-owner');
      return view(r, r.owner === owner);
    });
  }

  /** Before anything is launched. The consumer states what it is about to run; it must be what was admitted. */
  async function activateReservation({ binding, ...proof }) {
    await refresh();
    return transaction((now) => {
      const r = owned(proof);
      if (r.state === 'activating') return view(r);
      ensure(r.state === 'reserved', 'invalid-transition', `${r.state} -> activating`);
      const { engine, architecture } = r.request;
      const devices = r.devices;
      ensure(binding && digest([binding.engine, binding.architecture, binding.devices ?? []]) ===
        digest([engine, architecture, devices]), 'binding-mismatch',
        'engine, architecture or devices differ from what was admitted');
      const inventory = inventoryNow();
      ensure(fresh(inventory, now), 'stale-inventory');
      const short = Object.keys(r.grants).filter((name) => {
        const c = capacityOf(policy, inventory, holders(), name, policy.priority.max);
        return c.status !== 'ok' || c.deficit > 0;
      });
      ensure(!short.length, 'capacity-changed', short.join(', '));
      r.leaseUntil = now + r.leaseMs;
      move(r, 'activating', now, { binding });
      return view(r);
    });
  }

  const confirmActivation = (proof) => transaction((now) => {
    const r = owned(proof);
    if (r.state === 'active') return view(r);
    r.leaseUntil = now + r.leaseMs;
    move(r, 'active', now);
    return view(r);
  });

  const renewReservation = ({ leaseMs, ...proof }) => transaction((now) => {
    const r = owned(proof);
    ensure(['reserved', 'activating', 'active', 'unknown'].includes(r.state), 'invalid-transition', r.state);
    ensure(leaseMs === undefined || amount(leaseMs) && leaseMs > 0 && leaseMs <= policy.maxLeaseMs,
      'invalid-input', 'leaseMs');
    r.leaseUntil = now + (leaseMs ?? r.leaseMs);
    // The current owner shows up again: it is running after all.
    if (r.state === 'unknown') move(r, 'active', now, { reasons: ['owner-returned'] });
    db.save(r);
    return view(r);
  });

  /** `usage`: what the task really takes now. It is recorded, not enforced. */
  const reportUsage = ({ usage, ...proof }) => transaction((now) => {
    const r = owned(proof);
    ensure(['activating', 'active', 'unknown', 'releasing'].includes(r.state), 'invalid-transition', r.state);
    const over = [];
    for (const [name, value] of Object.entries(usage ?? {})) {
      ensure(Object.hasOwn(r.grants, name) && amount(value), 'invalid-input', `usage.${name}`);
      if (value > r.grants[name]) over.push(name);
    }
    r.usage = { at: now, amounts: usage };
    if (over.length) {
      r.actionRequired = 'over-reservation';
      event(r, 'over-use', now, { usage });
    }
    db.save(r);
    return view(r);
  });

  /** Capacity returns only with `stopped: true`; without it the release is recorded as asked, not done. */
  const releaseReservation = ({ stopped, ...proof }) => transaction((now) => {
    const r = owned(proof);
    if (r.state === 'released') return view(r);
    ensure(HELD.includes(r.state) && r.state !== 'quarantined', 'invalid-transition', r.state);
    if (r.state === 'reserved' || stopped === true)
      move(r, 'released', now, { evidence: r.state === 'reserved' ? 'never-activated' : 'owner-confirmed-stop' });
    else if (r.state !== 'releasing') move(r, 'releasing', now);
    settle(now);
    return view(find(r.id));
  });

  const cancelRequest = ({ id, owner }) => transaction((now) => {
    const r = find(id);
    ensure(r.owner === owner, 'not-owner');
    if (r.state === 'cancelled') return view(r);
    ensure(['queued', 'reserved'].includes(r.state), 'invalid-transition', r.state);
    move(r, 'cancelled', now);
    settle(now);
    return view(r);
  });

  const operator = (name, id, reason) => {
    ensure(isOperator(name), 'not-authorised', 'operator');
    ensure(typeof reason === 'string' && reason.trim().length >= 8 && reason.length <= 500, 'invalid-input',
      'a reason is required');
    return find(id);
  };
  /** An operator states that the task no longer runs. */
  const resolveReservation = ({ id, operator: name, evidence }) => transaction((now) => {
    const r = operator(name, id, evidence);
    ensure(['unknown', 'quarantined', 'releasing'].includes(r.state), 'invalid-transition', r.state);
    move(r, 'released', now, { operator: name, evidence });
    settle(now);
    return view(r);
  });
  const quarantine = ({ id, operator: name, reason }) => transaction((now) => {
    const r = operator(name, id, reason);
    move(r, 'quarantined', now, { operator: name, reason });
    return view(r);
  });
  /** A new generation: the previous token is refused from now on. It does not stop the previous process. */
  const reassign = ({ id, operator: name, owner, reason }) => transaction((now) => {
    const r = operator(name, id, reason);
    ensure(HELD.includes(r.state) && r.state !== 'quarantined', 'invalid-transition', r.state);
    r.fence = Number(db.meta('fence') ?? 0) + 1;
    db.setMeta('fence', r.fence);
    const from = r.owner;
    r.owner = token(owner, 'owner');
    r.request.owner = r.owner;
    event(r, 'reassigned', now, { from, operator: name, reason });
    db.save(r);
    return view(r, true);
  });
  /** Asks a holder to give way. Nothing is freed until it confirms that it stopped. */
  const requestPreemption = ({ id, operator: name, reason }) => transaction((now) => {
    const r = operator(name, id, reason);
    ensure(HELD.includes(r.state), 'invalid-transition', r.state);
    r.actionRequired = 'yield';
    event(r, 'preemption-requested', now, { operator: name, reason });
    db.save(r);
    return view(r);
  });

  /**
   * Compares records with reality. `probe(view)` answers `stopped`, `running` or `unknown` and must only say
   * `stopped` with evidence. Without it, nothing held is given back.
   */
  async function reconcile({ probe } = {}) {
    await refresh(true);
    const candidates = transaction(() => holders().filter((r) => r.state !== 'reserved').map((r) => view(r)));
    const answers = new Map();
    for (const c of candidates) {
      if (!probe || c.state === 'quarantined') continue;
      try { answers.set(c.id, { fence: c.fence, says: await probe(c) }); } catch { /* stays as it is */ }
    }
    return transaction((now) => {
      const released = [];
      for (const [id, { fence, says }] of answers) {
        const r = find(id);
        // The answer is about the generation that was asked about.
        if (says === 'stopped' && r.fence === fence && HELD.includes(r.state) && r.state !== 'quarantined') {
          move(r, 'released', now, { evidence: 'probe' });
          released.push(id);
        }
      }
      settle(now);
      const inventory = inventoryNow();
      const deficits = [];
      for (const name of Object.keys(policy.envelope).sort(compare)) {
        const held = holders().filter((r) => r.grants[name]);
        if (!held.length) continue;
        const c = capacityOf(policy, inventory, held, name, policy.priority.max);
        if (c.status === 'ok' && c.deficit === 0) continue;
        deficits.push({ resource: name, status: c.status, deficit: c.deficit ?? null, affected: held.map((r) => r.id) });
        for (const r of held) {
          if (r.actionRequired !== 'capacity-lost') event(r, 'capacity-lost', now, { resource: name, status: c.status });
          r.actionRequired = 'capacity-lost';
          db.save(r);
        }
      }
      return { released, deficits, stale: !fresh(inventory, now),
        unresolved: holders().filter((r) => ['unknown', 'quarantined'].includes(r.state)).map((r) => r.id) };
    });
  }

  const listReservations = ({ owner, state } = {}) => transaction(() => db.rows().filter((r) =>
    (!owner || r.owner === owner) && (!state || r.state === state)).sort((a, b) => a.order - b.order)
    .map((r) => view(r)));

  async function getAvailableCapacity({ priority = 0 } = {}) {
    await refresh();
    return transaction((now) => {
      const inventory = inventoryNow();
      const stale = !fresh(inventory, now);
      return { stale, observedAt: inventory?.observedAt ?? null, resources: Object.fromEntries(
        Object.keys(policy.envelope).sort(compare).map((name) =>
          [name, capacityOf(policy, inventory, holders(), name, priority)])) };
    });
  }

  function getAllocationHistory({ id, after = 0, limit = 200 } = {}) {
    return transaction(() => {
      const rows = db.q(`SELECT doc, hash, anchors.reference AS reference FROM events
        LEFT JOIN anchors USING(seq) WHERE seq > ? ${id ? 'AND rid = ?' : ''} ORDER BY seq LIMIT ?`)
        .all(...[after, ...(id ? [id] : []), Math.min(limit, 1000)]);
      // `anchor` is null for an event known only locally.
      return rows.map((r) => ({ ...JSON.parse(r.doc), hash: r.hash, anchor: r.reference ?? null }));
    });
  }

  /** Hands events to a provenance sink. A failure leaves decisions as they are and is retried later. */
  async function publishEvents(sink, { limit = 100 } = {}) {
    const pending = db.transaction(() => db.q(`SELECT seq, doc, hash FROM events
      WHERE seq NOT IN (SELECT seq FROM anchors) ORDER BY seq LIMIT ?`).all(limit), { safety: true });
    let published = 0;
    for (const row of pending) {
      let reference;
      try { reference = await sink({ ...JSON.parse(row.doc), hash: row.hash }); } catch { break; }
      ensure(typeof reference === 'string' && reference, 'provenance-error', 'no reference');
      db.transaction(() => db.q('INSERT OR IGNORE INTO anchors(seq, reference) VALUES(?, ?)')
        .run(row.seq, reference), { safety: true });
      published++;
    }
    return { published, pending: pending.length - published };
  }

  return { requestReservation, inspectReservation: current, activateReservation, confirmActivation,
    renewReservation, reportUsage, releaseReservation, cancelRequest, resolveReservation, quarantine, reassign,
    requestPreemption, reconcile, listReservations, getAvailableCapacity, getAllocationHistory, publishEvents,
    observeInventory: record, verifyHistory: () => db.verifyHistory(), close: db.close };
}
