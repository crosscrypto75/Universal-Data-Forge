import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, open, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { check } from './dataset-library.mjs';
import { sshLimits, sshProtocol } from './ssh-compute-agent.mjs';

export const sshProviderId = 'private-server';
export const sshResourceId = 'ssh-cpu';
export class UnknownRemoteState extends Error {}
const hash = (value) => createHash('sha256').update(value).digest('hex');
const terminal = new Set(['complete', 'cancelled', 'failed']);
const names = (path) => isAbsolute(path ?? '') && !/["\r\n%]/.test(path);

async function approvedProfile() {
  const path = process.env.UFD_SSH_PROFILE;
  check(names(path), 'No operator-approved SSH profile is configured');
  const info = await lstat(path);
  check(info.isFile() && !info.isSymbolicLink() && info.size < 8192, 'Invalid SSH profile');
  const value = JSON.parse(await readFile(path, 'utf8'));
  check(typeof value.host === 'string' && /^[a-z0-9][a-z0-9.-]{0,252}$/i.test(value.host) &&
    typeof value.user === 'string' && /^[a-z_][a-z0-9_-]{0,31}$/i.test(value.user) &&
    Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 &&
    names(value.identityFile) && names(value.knownHostsFile), 'Invalid SSH profile');
  const known = await lstat(value.knownHostsFile);
  const key = await lstat(value.identityFile);
  check(known.isFile() && !known.isSymbolicLink() && known.size > 0 && known.size <= 65536 &&
    key.isFile() && !key.isSymbolicLink(), 'Invalid SSH authentication files');
  const knownHosts = await readFile(value.knownHostsFile);
  const binding = hash(JSON.stringify([value.host, value.port, value.user, hash(knownHosts)]));
  return { ...value, binding, knownHosts };
}

async function exchange(profile, packet) {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-ssh-host-'));
  const pinned = join(dir, 'known_hosts');
  try {
    await writeFile(pinned, profile.knownHosts, { mode: 0o600, flag: 'wx' });
    return await exchangeWithPin(profile, pinned, packet);
  } finally {
    await unlink(pinned).catch(() => {});
    await rmdir(dir).catch(() => {});
  }
}

function exchangeWithPin(profile, pinned, packet) {
  const args = ['-F', 'none', '-T', '-p', String(profile.port), '-i', profile.identityFile, '-l', profile.user,
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile="' + pinned.replaceAll('\\', '/') + '"',
    '-o', 'GlobalKnownHostsFile=none', '-o', 'UpdateHostKeys=no', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none', '-o', 'PreferredAuthentications=publickey', '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1', '--', profile.host, 'ufd-compute-v1'];
  return new Promise((done, fail) => {
    const child = spawn(process.platform === 'win32' ? 'ssh.exe' : 'ssh', args,
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let size = 0;
    const chunks = [];
    const timer = setTimeout(() => child.kill(), 15_000);
    child.stdin.on('error', () => {});
    child.once('error', () => { clearTimeout(timer); fail(new UnknownRemoteState('SSH transport unavailable')); });
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > 3 * 1024 ** 2) child.kill();
      else chunks.push(chunk);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || size > 3 * 1024 ** 2)
        return fail(new UnknownRemoteState('SSH identity, authentication, network or transport unavailable'));
      try {
        const response = JSON.parse(Buffer.concat(chunks));
        if (response.error) return fail(Error('SSH agent refused ' + packet.op));
        check(response.value && typeof response.value === 'object', 'Invalid SSH agent response');
        done(response.value);
      } catch { fail(new UnknownRemoteState('Unrecognized SSH agent response')); }
    });
    child.stdin.end(JSON.stringify(packet));
  });
}

async function verifiedBytes(file) {
  const handle = await open(file.path, 'r');
  try {
    const { size } = await handle.stat();
    check(size === file.bytes && size > 0 && size <= 2 * 1024 ** 2, 'Remote file size changed');
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await handle.read(bytes, 0, size, 0);
    check(bytesRead === size && hash(bytes) === file.digest, 'Remote file fingerprint changed');
    return bytes;
  } finally { await handle.close(); }
}

function checkpointMeasures(measures, classes, count) {
  check(Number.isFinite(measures?.loss) && measures.loss >= 0 && Number.isFinite(measures.accuracy) &&
    measures.accuracy >= 0 && measures.accuracy <= 1 && measures.count === count &&
    Array.isArray(measures.byClass) && measures.byClass.length === classes.length,
  'SSH checkpoint measures are incompatible');
  const byClass = measures.byClass.map((row, index) => {
    check(row.name === 'class-' + index && Number.isInteger(row.count) && row.count >= 0 &&
      Number.isInteger(row.correct) && row.correct >= 0 && row.correct <= row.count, 'SSH class measures are incompatible');
    return { name: classes[index], count: row.count, correct: row.correct };
  });
  check(byClass.reduce((sum, row) => sum + row.count, 0) === count &&
    byClass.reduce((sum, row) => sum + row.correct, 0) / count === measures.accuracy,
  'SSH checkpoint totals are incompatible');
  return { count, loss: measures.loss, accuracy: measures.accuracy, byClass };
}

export function sshCompute({ exchangePacket = exchange, profileForHost } = {}) {
  let observed;
  async function find() {
    if (profileForHost) return profileForHost();
    if (!process.env.UFD_SSH_PROFILE) return null;
    return approvedProfile();
  }

  async function rpc(profile, op, data = {}, attempts = 3, beforeAttempt) {
    for (let index = 0; ; index++) {
      await beforeAttempt?.();
      try { return await exchangePacket(profile, { op, ...data }); }
      catch (error) {
        if (!(error instanceof UnknownRemoteState) || index + 1 >= attempts) throw error;
        await pause(400 * (index + 1));
      }
    }
  }

  async function provider(refresh = false) {
    if (!observed || refresh || Date.now() - observed.at > 30_000) {
      const now = Date.now();
      observed = { at: now, result: (async () => {
        try {
          const profile = await find();
          if (!profile) return { status: 'unconfigured' };
          const host = await rpc(profile, 'probe', {}, 1);
          check(host.protocol === sshProtocol && host.topology === 'single-host' &&
            /^[a-f0-9]{64}$/.test(host.code?.sourceSha256), 'Unsupported remote protocol or missing source fingerprint');
          return { status: 'reachable', host, binding: profile.binding };
        } catch { return { status: 'unavailable' }; }
      })() };
    }
    const result = await observed.result;
    const host = result.host;
    const available = host?.engines?.includes('ufd-cpu-png') === true;
    return {
      id: sshProviderId, category: 'private-server', version: '2', available, status: result.status,
      binding: available ? result.binding : null,
      capabilities: { execution: sshProtocol, partitions: ['train', 'validation'], remoteTransfer: true },
      limits: sshLimits, topology: 'single-host', quote: null, observedGpu: host?.gpu ?? null,
      resources: available ? [{ id: sshResourceId, device: 'cpu', kind: 'cpu', name: host.cpu,
        availableThreads: host.threads, memory: host.memory, storage: host.storage,
        engines: [{ id: 'ufd-cpu-png', version: '1', task: 'image-classification', resume: true }],
      }] : [],
    };
  }

  async function select(request, device, stored) {
    check(request?.providerId === sshProviderId && request.resourceId === sshResourceId && device === 'cpu',
      'Choose the compatible SSH CPU resource');
    check(Number.isInteger(request.maxWallSeconds) && request.maxWallSeconds >= 1 &&
      request.maxWallSeconds <= sshLimits.maxWallSeconds, 'Invalid SSH time budget');
    const profile = await find().catch(() => null);
    check(profile && (!stored || stored.providerVersion === '2' && stored.binding === profile.binding),
      'The recorded SSH provider identity is unavailable');
    if (!stored) check((await provider()).available, 'The SSH CPU provider is unavailable');
    return { providerId: sshProviderId, providerVersion: '2', binding: profile.binding,
      resourceId: sshResourceId, maxWallSeconds: request.maxWallSeconds };
  }

  async function bound(allocation) {
    const profile = await find().catch(() => null);
    if (!profile || profile.binding !== allocation.binding) throw new UnknownRemoteState('The recorded SSH profile changed');
    return profile;
  }

  async function cleanup(run) {
    const profile = await bound(run.compute);
    for (const id of run.remote.attempts) {
      const current = await rpc(profile, 'status', { id });
      if (current.status === 'staging') await rpc(profile, 'cancel', { id });
      const state = await rpc(profile, 'cleanup', { id });
      check(['removed', 'missing'].includes(state.status), 'Remote cleanup has not been confirmed');
    }
  }

  return {
    provider, select,
    async inventory() {
      await provider();
      return (await observed?.result)?.host ?? null;
    },
    async requestCancel(run) {
      const profile = await bound(run.compute);
      return rpc(profile, 'cancel', { id: run.remote.attempts.at(-1) }, 1);
    },
    async run({ run, samples, checkpoint, onCheckpoint, onProgress, signal, shuttingDown, beforeLaunch, verifyTransfer, observeRemoteCode }) {
      const profile = await bound(run.compute);
      const id = run.remote.attempts.at(-1);
      const call = (op, data, beforeAttempt) => rpc(profile, op, { id, ...data }, 3, beforeAttempt);
      const authorize = (item) => async () => {
        signal.throwIfAborted();
        await bound(run.compute);
        await verifyTransfer(item);
        signal.throwIfAborted();
      };
      const host = await rpc(profile, 'probe');
      check(host.protocol === sshProtocol, 'Update the remote UFD agent before using this SSH provider');
      const remoteCode = host.code;
      if (observeRemoteCode) {
        check(remoteCode && /^[a-f0-9]{64}$/.test(remoteCode.sourceSha256), 'The SSH worker code fingerprint is unavailable');
        await observeRemoteCode({ sourceSha256: remoteCode.sourceSha256,
          ...(/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(remoteCode.commit) ? { commit: remoteCode.commit } : {}),
          ...(typeof remoteCode.dirty === 'boolean' ? { dirty: remoteCode.dirty } : {}) });
      }
      let status = await call('status');
      const interrupt = async () => {
        if (shuttingDown()) throw new UnknownRemoteState('SSH job retained for reconnection after shutdown');
        return call('cancel');
      };
      if (status.status === 'missing') {
        if (run.remote.dispatched) throw new UnknownRemoteState('Previously submitted SSH job is missing');
        if (signal.aborted || run.remote.cancelPending) return { cancelled: true };
        status = await call('create', { spec: {
          classes: run.classes.map((_, i) => 'class-' + i), counts: run.counts,
          config: run.config, checkpoint: checkpoint ? { epoch: checkpoint.epoch, weights: checkpoint.weights } : null,
          maxBytes: run.remote.authorization.maxBytes, maxWallSeconds: run.compute.maxWallSeconds,
          authorizedUntil: run.remote.authorization.expiresAt,
          ...(remoteCode?.sourceSha256 ? { codeSha256: remoteCode.sourceSha256 } : {}),
        } }, authorize());
      }
      if (status.status === 'staging' && !signal.aborted && !run.remote.cancelPending) {
        try {
          await authorize()();
          let transferred = 0;
          let index = 0;
          for await (const { file, id: item, category, partition } of samples) {
            if (signal.aborted) break;
            check(['train', 'validation'].includes(partition), 'SSH transfer excludes final test data');
            const bytes = await verifiedBytes(file);
            transferred += bytes.length;
            check(transferred <= run.remote.authorization.maxBytes, 'SSH transfer exceeds authorized bytes');
            const result = await call('put', { index, sample: {
              partition, category: run.classes.indexOf(category), sha256: file.digest, bytes: bytes.toString('base64'),
            } }, authorize(item));
            check(result.sha256 === file.digest, 'SSH receipt fingerprint changed');
            onProgress({ phase: 'loading', completed: ++index, total: run.counts.train + run.counts.validation });
          }
          if (!signal.aborted) {
            await authorize()();
            await beforeLaunch();
            if (!signal.aborted) status = await call('start', {}, authorize());
          }
        } catch (error) {
          if (error instanceof UnknownRemoteState) throw error;
          if (signal.aborted) status = await interrupt();
          else {
            status = await call('cancel');
            if (terminal.has(status.status)) await call('cleanup');
            else throw new UnknownRemoteState('Remote cancellation must be confirmed before cleanup');
            throw error;
          }
        }
      }
      let cancelled = false;
      let retentionEnded = false;
      let nextRightsCheck = 0;
      const deadline = Date.now() + (run.compute.maxWallSeconds + 120) * 1000;
      for (;;) {
        if (!retentionEnded && !cancelled && Date.now() >= nextRightsCheck) {
          nextRightsCheck = Date.now() + 2500;
          try { await verifyTransfer(); }
          catch { retentionEnded = true; }
        }
        if ((signal.aborted || retentionEnded || run.remote.cancelPending) && !cancelled && !terminal.has(status.status)) {
          status = await interrupt();
          cancelled = true;
        }
        try {
          for (const pointer of status.checkpoints ?? []) {
            if (pointer.epoch <= run.completedEpoch) continue;
            check(pointer.epoch === run.completedEpoch + 1 && pointer.epoch <= run.config.epochs,
              'SSH checkpoint epoch is incompatible');
            const packet = await call('checkpoint', { epoch: pointer.epoch });
            const bytes = Buffer.from(packet.bytes, 'base64');
            check(bytes.length <= 1024 ** 2 && hash(bytes) === packet.sha256 && packet.sha256 === pointer.sha256,
              'SSH checkpoint fingerprint changed');
            const entry = JSON.parse(bytes);
            check(entry.epoch === pointer.epoch && Array.isArray(entry.weights) &&
              entry.weights.length === run.classes.length * 433 &&
              entry.weights.every((value) => Number.isFinite(value) && Math.abs(value) <= 1e6),
            'SSH checkpoint contents are incompatible');
            await onCheckpoint({ epoch: entry.epoch, weights: entry.weights, metrics: {
              epoch: entry.epoch,
              training: checkpointMeasures(entry.metrics?.training, run.classes, run.counts.train),
              validation: checkpointMeasures(entry.metrics?.validation, run.classes, run.counts.validation),
            } });
          }
        } catch (error) {
          if (retentionEnded && terminal.has(status.status)) await cleanup(run);
          throw error;
        }
        if (status.progress) onProgress(status.progress);
        if (retentionEnded && terminal.has(status.status)) {
          await cleanup(run);
          return { cancelled: true, stopReason: 'remote-authorization-ended', cleanedAt: new Date().toISOString() };
        }
        if (status.status === 'complete') return { cancelled: false };
        if (status.status === 'cancelled') return { cancelled: true, stopReason: status.stopReason ?? null };
        if (status.status === 'failed') throw Error('SSH CPU worker failed');
        if (!['staging', 'queued', 'running'].includes(status.status) || Date.now() > deadline)
          throw new UnknownRemoteState('SSH job status is unknown');
        await pause(750);
        status = await call('status');
      }
    },
    cleanup,
  };
}
