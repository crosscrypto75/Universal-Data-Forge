// Supervises sandboxed executions. UFD-014 stays the only reservation authority: this module asks it, and gives
// capacity back only after an observed stop.
import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { uptime } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { contained, digest, ensure, fileDigest, IsolationError, within } from './core.mjs';
import { openJournal } from './journal.mjs';
import { checkPolicy, checkRequest, effective, modelReference } from './policy.mjs';

const FINAL = ['stopped', 'failed', 'cancelled'];
const MAYBE_RUNNING = ['starting', 'running', 'stopping', 'unknown'];

export function createSandboxManager({ dataDir, policy: input, adapter, reservations, isOperator = () => false,
  journal: injected }) {
  const policy = checkPolicy(input);
  ensure(typeof dataDir === 'string' && dataDir, 'invalid-input', 'dataDir');
  ensure(!policy.requireReservation || reservations, 'invalid-input', 'a reservation authority is required');
  const home = resolve(dataDir);
  const journal = injected ?? openJournal(home);
  const records = new Map(journal.load().map((r) => [r.id, r]));
  /** What only a running supervisor holds: the process handle and the owner's token (never written). */
  const live = new Map();
  /** Environment values may be secrets: kept in memory only; the journal has their names. */
  const environments = new Map();
  let qualified, closed = false;
  const capabilities = () => (qualified ??= adapter.qualify());

  const save = (record) => {
    try { journal.write(record); record.unsaved = undefined; return true; } catch { record.unsaved = true; return false; }
  };
  const event = (record, type, data = {}) => {
    record.events.push({ seq: ++record.seq, at: Date.now(), type, data });
  };
  const view = (r) => structuredClone({ id: r.id, owner: r.owner, key: r.key, state: r.state, release: r.release,
    engine: r.request.engine, model: r.request.model ? modelReference(r.request.model) : null,
    reservation: r.request.reservation ?? null, restrictions: r.restrictions ?? null, exit: r.exit ?? null,
    violations: r.violations, confirmed: FINAL.includes(r.state), persisted: !r.unsaved });
  const find = (id) => {
    const record = records.get(id);
    ensure(record, 'unknown-execution');
    return record;
  };

  function room() {
    if (records.size < policy.maxRecords) return;
    // Only finished executions whose obligatory events were all published may leave.
    for (const r of [...records.values()]) {
      if (!FINAL.includes(r.state) || r.release === 'pending' || r.published < r.seq) continue;
      journal.remove(r);
      records.delete(r.id);
      if (records.size < policy.maxRecords) return;
    }
    ensure(false, 'store-full', 'publish the events of finished executions first');
  }

  async function prepare(requested) {
    ensure(!closed, 'closed');
    const request = checkRequest(requested);
    const id = `exe-${digest([request.owner, request.key]).slice(0, 32)}`;
    // The same work under the same key, whichever reservation carries it.
    const content = digest({ ...request, reservation: undefined, env: Object.keys(request.env).sort() });
    const known = () => {
      const existing = records.get(id);
      ensure(existing.content === content, 'idempotency-conflict', 'this key was used for another request');
      const values = environments.get(id);
      ensure(!values || digest(values) === digest(request.env), 'idempotency-conflict', 'other environment values');
      environments.set(id, request.env);
      // Nothing was launched yet: a new reservation may replace the old one.
      if (existing.state === 'prepared' && request.reservation) existing.request.reservation = request.reservation;
      return view(existing);
    };
    if (records.has(id)) return known();
    ensure(!policy.requireReservation || request.reservation, 'reservation-required');
    // Refuse now what could never start. The grant is applied at start.
    const found = await capabilities();
    const plan = effective(policy, request, found,
      { hostCpus: adapter.hostCpus, later: request.reservation ? ['memoryBytes', 'tempBytes', 'cpuPercent'] : [] });
    if (records.has(id)) return known();
    room();
    const record = { id, owner: request.owner, key: request.key, content,
      request: { ...request, env: Object.keys(request.env).sort() },
      state: 'prepared', release: 'none', violations: [], events: [], seq: 0, published: 0 };
    event(record, 'prepared', { policy: { version: policy.version, digest: digest(policy) }, adapter: `${adapter.id}@${adapter.version}`,
      engine: request.engine, architecture: request.architecture,
      model: request.model ? modelReference(request.model) : null, required: plan.required });
    journal.write(record);
    records.set(id, record);
    environments.set(id, request.env);
    return view(record);
  }

  /** No sandbox may see or change what the supervisor keeps. */
  const apart = (path) => ensure(!within(home, path) && !within(path, home), 'path-not-allowed',
    'the supervisor directory is never exposed');

  /** Private copies, verified after copying: what runs is what was checked. */
  async function stage(record) {
    const root = journal.stageDir(record.id);
    await rm(root, { recursive: true, force: true });
    const dirs = { in: join(root, 'in'), model: join(root, 'model'), out: join(root, 'out') };
    for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
    let total = 0;
    const place = async (file, dir) => {
      const from = await contained(file.path, policy.readRoots, file.name);
      apart(from);
      const info = await stat(from);
      total += info.size;
      ensure(info.isFile() && total <= policy.maxModelBytes, 'input-too-large', file.name);
      const to = join(dir, file.name);
      await copyFile(from, to);
      if (file.sha256) ensure(await fileDigest(to) === file.sha256, 'digest-mismatch', file.name);
    };
    for (const file of record.request.model?.files ?? []) await place(file, dirs.model);
    for (const file of record.request.inputs) await place(file, dirs.in);
    return dirs;
  }

  async function admitted(record, token) {
    const { reservation, engine, architecture, model } = record.request;
    const held = await reservations.inspectReservation(reservation.id, { owner: reservation.owner });
    ensure(held.fence === reservation.fence, 'stale-reservation', 'the reservation has another generation');
    ensure(held.state === 'reserved', 'reservation-not-ready', held.state);
    ensure(digest([held.binding.engine, held.binding.architecture]) === digest([engine, architecture]),
      'reservation-mismatch', 'engine or architecture differ from what was reserved');
    if (model && policy.models.requireBinding)
      ensure(held.binding.reference === modelReference(model), 'reservation-mismatch', 'the model differs from what was reserved');
    ensure(typeof token === 'string' && token.length > 0, 'reservation-mismatch', 'no token');
    return held;
  }

  /** Concurrent callers of the same step on one execution share it, and all see its outcome. */
  const once = (map, key, run) => {
    if (!map.has(key)) map.set(key, run().finally(() => map.delete(key)));
    return map.get(key);
  };
  const releasing = new Map(), ending = new Map();
  const release = (record) => once(releasing, record.id, () => releaseOnce(record));
  const ended = (record, exit, evidence) => once(ending, record.id, () => endOnce(record, exit, evidence));

  /** Gives the capacity back, after an observed stop only. Failing keeps it pending, never lost. */
  async function releaseOnce(record) {
    const { reservation } = record.request;
    if (!record.activated || !reservation || record.release === 'done' || record.release === 'superseded') return;
    if (!['stopped', 'failed'].includes(record.state)) return;
    const before = record.release;
    try {
      const held = await reservations.inspectReservation(reservation.id, { owner: reservation.owner });
      if (held.fence !== reservation.fence) record.release = 'superseded';
      else if (held.state === 'released') record.release = 'done';
      else {
        const after = await reservations.releaseReservation({ id: held.id, owner: reservation.owner,
          token: held.token, stopped: true });
        record.release = after.state === 'released' ? 'done' : 'pending';
      }
    } catch (error) {
      // Another owner now holds it: this execution has nothing left to give back.
      record.release = error.code === 'not-owner' ? 'superseded' : 'pending';
    }
    if (record.release !== before) event(record, 'release', { decision: record.release, reservation: reservation.id });
    save(record);
  }

  async function endOnce(record, exit, evidence = exit.evidence) {
    if (FINAL.includes(record.state)) return;
    const running = live.get(record.id);
    clearInterval(running?.renewal);
    if (running?.handle?.violation) violation(record, running.handle.violation);
    if (exit.reason === 'wall-time') violation(record, 'wall-time');
    const measured = Object.fromEntries(['cpuMs', 'peakMemoryBytes', 'wallMs', 'totalProcesses', 'leftoverProcesses']
      .filter((k) => exit[k] !== undefined).map((k) => [k, exit[k]]));
    record.exit = { reason: exit.reason, code: exit.code ?? null, evidence: evidence ?? null, measured };
    if (exit.stopped) {
      record.state = 'stopped';
      event(record, 'stop-confirmed', { reason: exit.reason, evidence, measured });
    } else if (record.state !== 'unknown') {
      record.state = 'unknown';
      event(record, 'stop-unconfirmed', { reason: exit.reason });
    }
    save(record);
    if (record.state === 'stopped') {
      await release(record);
      // Copies of the model and inputs are ours to discard once nothing runs; results stay.
      await rm(join(journal.stageDir(record.id), 'model'), { recursive: true, force: true }).catch(() => {});
      await rm(join(journal.stageDir(record.id), 'in'), { recursive: true, force: true }).catch(() => {});
    }
  }

  function violation(record, kind) {
    if (record.violations.includes(kind)) return;
    record.violations.push(kind);
    event(record, 'violation', { kind });
  }

  async function start(id, { token, onOutput } = {}) {
    ensure(!closed, 'closed');
    const record = find(id);
    if (record.state === 'running') return view(record);
    ensure(record.state === 'prepared', 'invalid-transition', `${record.state} -> starting`);
    // Taken before the first await: a second call cannot pass.
    record.state = 'starting';
    let settle;
    const running = { launched: new Promise((res) => { settle = res; }) };
    live.set(id, running);
    const { request } = record;
    const env = request.env.length ? environments.get(id) : {};
    const claim = request.reservation ? `${request.reservation.id}-${request.reservation.fence}` : undefined;
    let claimed = false, plan, spec;
    const abandon = (error) => {
      if (claimed) journal.unclaim(claim);
      record.claim = undefined;
      record.state = running.stopRequested ? 'cancelled' : 'prepared';
      event(record, 'refused', { code: error.code ?? 'error' });
      save(record);
      live.delete(id);
      settle();
      throw error;
    };
    try {
      const found = await capabilities();
      const held = request.reservation ? await admitted(record, token) : undefined;
      ensure(env && request.env.every((name) => name in env), 'env-unavailable', 'prepare the request again');
      plan = effective(policy, { ...request, env }, found,
        { hostCpus: adapter.hostCpus, grant: held?.grants, devices: held?.devices });
      const engineRoots = [];
      for (const root of plan.engine.readRoots) engineRoots.push(await realpath(root));
      const binds = engineRoots.map((path) => ({ path, write: false }));
      for (const path of request.read) binds.push({ path: await contained(path, policy.readRoots, 'read'), write: false });
      for (const path of request.write) binds.push({ path: await contained(path, policy.writeRoots, 'write'), write: true });
      for (const { path } of binds) apart(path);
      const dirs = await stage(record);
      binds.push({ path: dirs.in, write: false }, { path: dirs.model, write: false }, { path: dirs.out, write: true });
      const nonce = randomBytes(16).toString('hex');
      spec = { binds, cwd: dirs.out, limits: plan.limits, network: plan.network, nonce, receipt: journal.receiptPath(id),
        argv: plan.engine.command,
        env: { ...plan.env, UFD_INPUT: adapter.view(dirs.in), UFD_MODEL: adapter.view(dirs.model),
          UFD_OUTPUT: adapter.view(dirs.out) } };
      ensure(!running.stopRequested, 'cancelled');
      if (claim) { journal.claim(claim, id); claimed = true; record.claim = claim; }
      record.nonceHash = digest(nonce);
      record.startedUptime = uptime();
      record.restrictions = { adapter: `${adapter.id}@${adapter.version}`, required: plan.required, limits: plan.limits,
        network: plan.network === 'deny' ? 'denied' : 'not-restricted',
        containment: plan.required.includes('process-containment') ? 'contained' : 'boundary-only',
        env: Object.keys(spec.env).sort(), devices: held?.devices ?? [],
        capabilities: Object.fromEntries(plan.required.map((name) => [name, found[name]])) };
      event(record, 'starting', { restrictions: record.restrictions, reservation: request.reservation ?? null });
      // Nothing is launched that could not be found again after a restart.
      ensure(save(record), 'persistence-unavailable');
      if (held) {
        // The intent is on disk before the authority is told: a crash in between cannot orphan the capacity.
        record.activated = true;
        ensure(save(record), 'persistence-unavailable');
        await reservations.activateReservation({ id: held.id, owner: request.reservation.owner, token,
          binding: { engine: request.engine, architecture: request.architecture, devices: held.devices } })
          .catch((error) => {
            // Only an answer from the authority shows that nothing was activated.
            if (error.code) record.activated = false;
            throw error;
          });
        running.token = token;
      }
      // Checked last: nothing starts once the supervisor is closing or a stop was asked.
      ensure(!closed && !running.stopRequested, 'cancelled');
      // Without this mark on disk, nothing was ever launched; that is what a restart relies on.
      record.launching = true;
      ensure(save(record), 'persistence-unavailable');
    } catch (error) {
      record.launching = undefined;
      // Activated but never launched: the capacity can be given back, and this execution is over.
      if (record.activated) {
        live.delete(id);
        settle();
        record.state = 'failed';
        record.exit = { reason: 'not-started', code: null, evidence: 'never-launched', measured: {} };
        event(record, 'launch-failed', { code: error.code ?? 'error' });
        save(record);
        await release(record);
        throw error;
      }
      abandon(error);
    }

    let handle;
    try {
      handle = await adapter.launch({ ...spec, onOutput });
    } catch (error) {
      live.delete(id);
      settle();
      if (error.launched === false) {
        record.state = 'failed';
        record.exit = { reason: 'not-started', code: null, evidence: 'never-launched', measured: {} };
        event(record, 'launch-failed', { code: error.code });
        save(record);
        await release(record);
      } else {
        record.state = 'unknown';
        event(record, 'launch-uncertain', { code: error.code ?? 'error' });
        save(record);
      }
      throw error;
    }
    running.handle = handle;
    record.state = 'running';
    // `done` also covers a late answer, long after a caller gave up.
    handle.done.then((exit) => ended(record, exit)).catch(() => {});
    settle();
    if (request.reservation) {
      try {
        const held = await reservations.confirmActivation({ id: request.reservation.id,
          owner: request.reservation.owner, token });
        const period = Math.max(50, Math.floor((held.leaseUntil - Date.now()) / 3));
        running.renewal = setInterval(() => {
          Promise.resolve().then(() => reservations.renewReservation({ id: request.reservation.id,
            owner: request.reservation.owner, token })).catch((error) => {
            // Reported, not killed: an interruption is never destructive on its own.
            violation(record, `reservation-lost:${error.code ?? 'error'}`);
            save(record);
          });
        }, Math.min(period, 2_000_000_000));
        running.renewal.unref?.();
        if (FINAL.includes(record.state)) clearInterval(running.renewal);
      } catch (error) {
        event(record, 'activation-unconfirmed', { code: error.code ?? 'error' });
        await requestStop(id);
        throw error;
      }
    }
    event(record, 'running', { pid: handle.pid });
    save(record);
    if (running.stopRequested) await requestStop(id);
    return view(record);
  }

  const within_ = (promise, ms) => new Promise((res) => {
    const timer = setTimeout(() => res(false), ms);
    promise.then(() => { clearTimeout(timer); res(true); });
  });

  /** Bounded for the caller. Without an observed stop the answer is `unknown` and nothing is released. */
  async function requestStop(id, { timeoutMs = 10_000 } = {}) {
    const record = find(id);
    if (FINAL.includes(record.state)) { await release(record); return view(record); }
    if (record.state === 'prepared') {
      record.state = 'cancelled';
      event(record, 'cancelled', {});
      save(record);
      return view(record);
    }
    const running = live.get(id);
    if (running && !running.handle) {
      running.stopRequested = true;
      // `start` stops the process as soon as it exists.
      if (!await within_(running.launched, timeoutMs)) return view(record);
      if (FINAL.includes(record.state)) return view(record);
    }
    const handle = live.get(id)?.handle;
    if (!handle) { await reconcileOne(record); return view(record); }
    // The stop goes first: a full or broken store never delays it.
    handle.stop();
    if (record.state === 'running') {
      record.state = 'stopping';
      event(record, 'stop-requested', {});
      save(record);
    }
    if (await within_(handle.done, timeoutMs)) await ended(record, handle.result);
    else if (!FINAL.includes(record.state)) {
      record.state = 'unknown';
      event(record, 'stop-unconfirmed', { reason: 'timeout' });
      save(record);
    }
    return view(record);
  }

  async function wait(id, { timeoutMs = 60_000 } = {}) {
    const record = find(id);
    const handle = live.get(id)?.handle;
    if (handle && await within_(handle.done, timeoutMs)) await ended(record, handle.result);
    return view(record);
  }

  /** Looks for evidence that an execution this supervisor no longer holds has ended. */
  async function reconcileOne(record) {
    const handle = live.get(record.id)?.handle;
    if (handle?.result) await ended(record, handle.result);
    if (!MAYBE_RUNNING.includes(record.state) || live.get(record.id) && !handle?.result) return;
    // The supervisor stopped before it asked for any process.
    if (!record.launching) {
      record.state = 'failed';
      record.exit = { reason: 'not-started', code: null, evidence: 'never-launched', measured: {} };
      event(record, 'stop-confirmed', { reason: 'not-started', evidence: 'never-launched' });
      save(record);
      await release(record);
      return;
    }
    const receipt = journal.receipt(record.id);
    if (receipt && digest(receipt.nonce) === record.nonceHash)
      await ended(record, { reason: receipt.reason, stopped: true }, 'host-receipt');
    // The monotonic uptime is smaller than at launch: the machine restarted since.
    else if (record.startedUptime !== undefined && uptime() + 5 < record.startedUptime)
      await ended(record, { reason: 'host-restart', stopped: true }, 'host-restart');
    else if (record.state !== 'unknown') {
      record.state = 'unknown';
      event(record, 'orphaned', {});
      save(record);
    }
  }

  async function reconcile() {
    for (const record of records.values()) {
      if (MAYBE_RUNNING.includes(record.state)) await reconcileOne(record);
      await release(record);
      if (record.unsaved) save(record);
    }
    const all = [...records.values()];
    return { unknown: all.filter((r) => r.state === 'unknown').map((r) => r.id),
      releasePending: all.filter((r) => r.release === 'pending').map((r) => r.id),
      unsaved: all.filter((r) => r.unsaved).map((r) => r.id) };
  }

  /** For `authority.reconcile({ probe })` of UFD-014: `stopped` only with recorded evidence. */
  function probe({ id, fence }) {
    const mine = [...records.values()].filter((r) => r.request.reservation?.id === id &&
      r.request.reservation.fence === fence && r.activated);
    if (!mine.length) return 'unknown';
    if (mine.some((r) => live.get(r.id)?.handle && !FINAL.includes(r.state) && r.state !== 'unknown')) return 'running';
    return mine.every((r) => ['stopped', 'failed'].includes(r.state)) ? 'stopped' : 'unknown';
  }

  /** An operator states, with a reason, that an unknown execution no longer runs. */
  async function resolveUnknown(id, { operator, evidence }) {
    const record = find(id);
    ensure(isOperator(operator), 'not-authorised', 'operator');
    ensure(typeof evidence === 'string' && evidence.trim().length >= 8 && evidence.length <= 500, 'invalid-input', 'evidence');
    ensure(record.state === 'unknown', 'invalid-transition', record.state);
    event(record, 'resolved-by-operator', { operator, evidence });
    await ended(record, { reason: 'operator', stopped: true }, 'operator-statement');
    return view(record);
  }

  /** Regular files the execution left in its output directory, once it is over. */
  async function results(id) {
    const record = find(id);
    ensure(record.state === 'stopped', 'not-finished', record.state);
    const dir = join(journal.stageDir(id), 'out');
    const out = [];
    let total = 0;
    for (const name of (await readdir(dir).catch(() => [])).sort()) {
      const path = join(dir, basename(name));
      const info = await lstat(path);
      // A link made by the sandboxed program is never followed.
      if (!info.isFile() || info.nlink > 1) continue;
      total += info.size;
      ensure(out.length < 256 && total <= policy.maxModelBytes, 'output-too-large');
      out.push({ name, path, bytes: info.size, sha256: await fileDigest(path) });
    }
    return out;
  }

  /** At least once: `sink` deduplicates on `eventId`. */
  async function publishEvents(sink) {
    let published = 0;
    for (const record of records.values()) {
      for (const item of record.events) {
        if (item.seq <= record.published) continue;
        await sink({ eventId: `${record.id}:${item.seq}`, executionId: record.id, at: item.at, type: item.type,
          data: structuredClone(item.data) });
        record.published = item.seq;
        published += 1;
      }
      save(record);
    }
    return published;
  }

  async function close({ timeoutMs = 10_000 } = {}) {
    if (closed) return;
    closed = true;
    await Promise.all([...live.keys()].map(async (id) => {
      // A launch in progress is awaited (the host bounds it), so nothing starts after the lock is given up.
      const running = live.get(id);
      // Bounded: past it, `start` finds the supervisor closed and launches nothing.
      if (!running.handle) { running.stopRequested = true; await within_(running.launched, timeoutMs); }
      await requestStop(id, { timeoutMs }).catch(() => {});
    }));
    for (const running of live.values()) { clearInterval(running.renewal); running.handle?.abandon(); }
    journal.close();
  }

  return {
    capabilities, prepare, start, wait, requestStop, reconcile, probe, resolveUnknown, results, publishEvents, close,
    send(id, line) {
      const handle = live.get(id)?.handle;
      ensure(handle && find(id).state === 'running', 'not-running');
      handle.send(line);
    },
    output: (id) => live.get(id)?.handle?.output ?? '',
    status: (id) => view(find(id)),
    history: (id) => structuredClone(find(id).events),
    list: () => [...records.values()].map(view),
    policy,
  };
}

export { IsolationError };
