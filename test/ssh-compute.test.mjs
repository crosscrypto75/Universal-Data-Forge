import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';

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

test('SSH worker rejects test partitions, bad digests, excess transfer and active cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ufd-ssh-worker-'));
  const id = randomUUID();
  const spec = { classes: ['x', 'y'], counts: { train: 1, validation: 1 }, maxWallSeconds: 5, maxBytes: 16,
    config: { epochs: 1, batchSize: 1, learningRate: 0.015, seed: 1 } };
  const raw = Buffer.from('89504e470d0a1a0aaa', 'hex');
  const sample = { bytes: raw.toString('base64'), sha256: createHash('sha256').update(raw).digest('hex'),
    partition: 'train', category: 0 };
  const rpc = (op, extra) => invoke(dir, { op, id, ...extra });
  assert.equal((await rpc('create', { spec })).value.status, 'staging');
  assert.match((await rpc('put', { index: 0, sample: { ...sample, partition: 'test' } })).error, /scope/);
  assert.match((await rpc('put', { index: 0, sample: { ...sample, sha256: '0'.repeat(64) } })).error, /integrity/);
  assert.equal((await rpc('put', { index: 0, sample })).value.sha256, sample.sha256);
  assert.equal((await rpc('put', { index: 0, sample })).value.sha256, sample.sha256);
  assert.match((await rpc('put', { index: 1, sample: { ...sample, partition: 'validation' } })).error, /budget/);
  assert.deepEqual(await readdir(join(dir, id)), ['sample-0.json', 'spec.json', 'state.json']);
  assert.match((await rpc('cleanup')).error, /terminal/);
  assert.equal((await rpc('cancel')).value.status, 'cancelled');
  assert.equal((await rpc('cleanup')).value.status, 'removed');
  assert.equal((await rpc('status')).value.status, 'missing');
});

test('SSH start replay retains the original completed checkpoints', { timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ufd-ssh-once-'));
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
    maxWallSeconds: 8, maxBytes: 4096, config: { epochs: 2, batchSize: 1, learningRate: 0.02, seed: 7 } };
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
