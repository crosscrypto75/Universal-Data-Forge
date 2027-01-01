import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { sshCompute, UnknownRemoteState } from '../src/ssh-compute.mjs';
import { sshProtocol } from '../src/ssh-compute-agent.mjs';
import { InputError } from '../src/workspace.mjs';

const agent = fileURLToPath(new URL('../src/ssh-compute-agent.mjs', import.meta.url));

async function invoke(root, packet) {
  const child = spawn(process.execPath, [agent, 'rpc', root], { stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise((ok, no) => { child.once('close', ok); child.once('error', no); });
  child.stdin.end(JSON.stringify(packet));
  let output = '';
  for await (const chunk of child.stdout) output += chunk;
  assert.equal(await closed, 0);
  return JSON.parse(output);
}

test('SSH worker rejects test partitions, bad digests, excess transfer and active cleanup', { skip: process.platform !== 'linux' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-ssh-worker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = randomUUID();
  const spec = { classes: ['x', 'y'], counts: { train: 1, validation: 1 }, maxWallSeconds: 5, maxBytes: 16, authorizedUntil: Date.now() + 120_000,
    config: { epochs: 1, batchSize: 1, learningRate: 0.015, seed: 1 } };
  const raw = Buffer.from('89504e470d0a1a0aaa', 'hex');
  const sample = { bytes: raw.toString('base64'), sha256: createHash('sha256').update(raw).digest('hex'),
    partition: 'train', category: 0 };
  const rpc = (op, extra) => invoke(dir, { op, id, ...extra });
  const conflicting = await Promise.all([rpc('create', { spec }),
    rpc('create', { spec: { ...spec, maxWallSeconds: 7 } })]);
  assert.equal(conflicting.filter((reply) => reply.value?.status === 'staging').length, 1);
  assert.match(conflicting.find((reply) => reply.error).error, /idempotency/);
  assert.match((await rpc('put', { index: 0, sample: { ...sample, partition: 'test' } })).error, /scope/);
  assert.match((await rpc('put', { index: 0, sample: { ...sample, sha256: '0'.repeat(64) } })).error, /integrity/);
  const deposits = await Promise.all([rpc('put', { index: 0, sample }),
    rpc('put', { index: 1, sample: { ...sample, partition: 'validation' } })]);
  assert.equal(deposits.filter((reply) => reply.value?.sha256 === sample.sha256).length, 1);
  assert.match(deposits.find((reply) => reply.error).error, /budget/);
  const slot = deposits.findIndex((reply) => reply.value);
  assert.equal((await rpc('put', { index: slot, sample: { ...sample,
    partition: slot === 0 ? 'train' : 'validation' } })).value.sha256, sample.sha256);
  assert.deepEqual(await readdir(join(dir, id)), ['sample-' + slot + '.json', 'spec.json', 'state.json']);
  assert.match((await rpc('cleanup')).error, /terminal/);
  assert.equal((await rpc('cancel')).value.status, 'cancelled');
  assert.equal((await rpc('cleanup')).value.status, 'removed');
  assert.equal((await rpc('status')).value.status, 'missing');
  assert.match((await rpc('create', { spec })).error, /already removed/);
  assert.equal((await rpc('cleanup')).value.status, 'removed');
});

test('SSH start replay retains the original completed checkpoints', { timeout: 90_000, skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ufd-ssh-once-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  const rgb = Buffer.alloc(12 * 37, 90);
  for (let line = 0; line < 12; line++) rgb[line * 37] = 0;
  const header = Buffer.from('0000000c0000000c0802000000', 'hex');
  function chunk(name, bytes) {
    const data = Buffer.concat([Buffer.from(name), bytes]);
    const length = Buffer.alloc(4);
    const crc = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    crc.writeUInt32BE(crc32(data));
    return Buffer.concat([length, data, crc]);
  }
  const image = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rgb)), chunk('IEND', Buffer.alloc(0))]);
  const spec = { classes: ['class-0', 'class-1'], counts: { train: 1, validation: 1 },
    maxWallSeconds: 8, maxBytes: 4096, authorizedUntil: Date.now() + 120_000, config: { epochs: 2, batchSize: 1, learningRate: 0.02, seed: 7 } };
  const op = (name, input = {}) => invoke(root, { op: name, id, ...input });
  assert.equal((await op('create', { spec })).value.status, 'staging');
  for (const [index, partition] of ['train', 'validation'].entries())
    assert.ok((await op('put', { index, sample: { bytes: image.toString('base64'), partition,
      category: index, sha256: createHash('sha256').update(image).digest('hex') } })).value);
  const submissions = await Promise.all([op('start'), op('start')]);
  assert.ok(submissions.some((result) => result.value));
  let terminal;
  for (let i = 0; i < 50; i++) {
    terminal = (await op('status')).value;
    if (terminal.status === 'complete') break;
    assert.notEqual(terminal.status, 'failed');
    await wait(100);
  }
  assert.equal(terminal.status, 'complete');
  assert.deepEqual(terminal.checkpoints.map(({ epoch }) => epoch), [1, 2]);
  assert.deepEqual((await op('start')).value, terminal);
  assert.deepEqual((await op('start')).value, (await op('status')).value);
  const recovered = (await op('checkpoint', { epoch: 2 })).value;
  assert.equal(createHash('sha256').update(Buffer.from(recovered.bytes, 'base64')).digest('hex'), recovered.sha256);
  const path = join(root, id, 'checkpoint-2.json');
  const checkpoint = await readFile(path, 'utf8');
  await writeFile(path, checkpoint + ' ');
  assert.match((await op('checkpoint', { epoch: 2 })).error, /checksum changed/);
  assert.equal((await op('cleanup')).value.status, 'removed');
});

test('a lost transfer acknowledgement never retries after the scoped grant changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ufd-ssh-rights-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = join(root, 'input.png');
  const bytes = Buffer.from('89504e470d0a1a0aaa', 'hex');
  const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(filename, bytes);
  let grant = true;
  const sent = [];
  const allocation = { binding: 'fixture-pinned-provider', maxWallSeconds: 5 };
  const ssh = sshCompute({ profileForHost: async () => ({ binding: allocation.binding }),
    exchangePacket: async (_, packet) => {
      sent.push(packet.op);
      if (packet.op === 'probe') return { protocol: sshProtocol };
      if (packet.op === 'status' || packet.op === 'create') return { status: 'staging' };
      if (packet.op === 'cancel') return { status: 'cancelled' };
      if (packet.op === 'cleanup') return { status: 'removed' };
      assert.equal(packet.op, 'put');
      grant = false;
      throw new UnknownRemoteState('Lost acknowledgement');
    } });
  const run = { remote: { attempts: [randomUUID()], authorization: { maxBytes: 1024 } },
    compute: allocation, classes: ['a', 'b'], counts: { train: 1, validation: 0 } };
  const row = { id: 'train-item', file: { path: filename, digest, bytes: bytes.length },
    category: 'a', partition: 'train' };
  await assert.rejects(ssh.run({ run, samples: [row], signal: new AbortController().signal,
    shuttingDown: () => false, onProgress: () => {}, beforeLaunch: () => assert.fail('Unexpected dispatch'),
    verifyTransfer: async () => { if (!grant) throw new InputError('Transfer grant revoked'); },
  }), /grant revoked/);
  assert.deepEqual(sent, ['probe', 'status', 'put', 'cancel', 'cleanup']);
});

test('a dead queued worker is reconciled without being launched twice', { skip: process.platform !== 'linux' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ufd-ssh-orphan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  const op = (name, extra) => invoke(root, { op: name, id, ...extra });
  const spec = { classes: ['a', 'b'], counts: { train: 1, validation: 1 }, maxWallSeconds: 5, maxBytes: 1024, authorizedUntil: Date.now() + 120_000,
    config: { epochs: 1, batchSize: 1, learningRate: 0.01, seed: 1 } };
  assert.equal((await op('create', { spec })).value.status, 'staging');
  await writeFile(join(root, id, 'state.json'), JSON.stringify({ status: 'queued',
    queuedAt: Date.now() - 6000, checkpoints: [] }));
  const reconciled = await Promise.all([op('start'), op('cancel'), op('status')]);
  assert.ok(reconciled.every((response) => response.value?.status === 'failed'));
  assert.equal((await op('cleanup')).value.status, 'removed');
  assert.match((await op('start')).error, /already removed/);
});

test('launch rechecks authorization after persisting dispatch intent', async () => {
  const sent = [];
  let projectStillAuthorized = true;
  const compute = { binding: 'test-provider', maxWallSeconds: 2 };
  const ssh = sshCompute({ profileForHost: async () => ({ binding: compute.binding }),
    exchangePacket: async (_, { op }) => {
      sent.push(op);
      if (op === 'probe') return { protocol: sshProtocol };
      if (op === 'status') return { status: 'staging' };
      if (op === 'cancel') return { status: 'cancelled' };
      if (op === 'cleanup') return { status: 'removed' };
      assert.fail('The agent must not receive ' + op);
    } });
  const run = { compute, remote: { attempts: [randomUUID()] } };
  await assert.rejects(ssh.run({ run, samples: [], signal: new AbortController().signal,
    shuttingDown: () => false, beforeLaunch: () => { projectStillAuthorized = false; },
    verifyTransfer: async () => {
      if (!projectStillAuthorized) throw new InputError('Project scope changed');
    },
  }), /scope changed/);
  assert.deepEqual(sent, ['probe', 'status', 'cancel', 'cleanup']);
});
