// REAL bubblewrap sandboxes: natively on Linux, or through WSL from Windows (the supervisor then runs on
// Windows, and `/bin/sh` is the only program available inside). Skipped where bubblewrap cannot run.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSandboxManager, linuxAdapter } from '../src/execution-isolation/index.mjs';
import { fakeReservations, request, sha, workspace } from '../test-support/execution-isolation-fixtures.mjs';

const transport = process.platform === 'win32' ? 'wsl' : 'native';
const usable = () => {
  const probe = ['--unshare-all', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64',
    '/lib64', '--proc', '/proc', '/usr/bin/true'];
  try {
    execFileSync(transport === 'wsl' ? 'wsl.exe' : 'bwrap', transport === 'wsl' ? ['-e', 'bwrap', ...probe] : probe,
      { stdio: 'ignore', timeout: 60_000 });
    return false;
  } catch { return 'bubblewrap is not usable here'; }
};
const skip = usable();
const adapter = linuxAdapter({ transport });

/** One shell command per input line. */
const worker = 'while IFS= read -r line; do eval "$line"; done';

async function sandbox(t, extra = {}, program = worker, used = adapter) {
  const space = await workspace();
  const reservations = fakeReservations();
  const manager = createSandboxManager({ dataDir: space.dataDir, adapter: used, reservations, policy: {
    version: 'linux-1', engines: [{ id: 'engine', version: '1', command: ['/bin/sh', '-c', program] }],
    limits: { memoryBytes: 128 * 1024 ** 2, processes: 16, wallMs: 60_000, tempBytes: 4 * 1024 ** 2 },
    readRoots: [join(space.root, 'data')], writeRoots: [join(space.root, 'work')], ...extra } });
  t.after(() => manager.close());
  const held = reservations.add('res-a');
  const start = async (more = {}) => {
    const { id } = await manager.prepare(request('a', more));
    const lines = [];
    await manager.start(id, { token: held.token, onOutput: (l) => lines.push(l) });
    const run = async (commands) => {
      for (const command of commands) manager.send(id, command);
      manager.send(id, 'exit 0');
      const end = await manager.wait(id);
      return { end, text: manager.output(id).replaceAll('\0', '') };
    };
    return { id, run, lines };
  };
  return { ...space, manager, reservations, held, start };
}

test('qualification: each capability is shown inside a sandbox', { skip, timeout: 300_000 }, async () => {
  const found = await adapter.qualify();
  for (const name of ['process-containment', 'process-tree-kill', 'wall-time', 'env-allowlist', 'filesystem-read', 'filesystem-write',
    'network-deny', 'device-deny', 'memory-limit', 'process-count', 'cpu-time', 'temp-quota'])
    assert.equal(found[name].status, 'verified', `${name}: ${found[name].detail}`);
  assert.equal(found['cpu-rate'].status, 'unavailable');
  assert.equal(found['gpu-grant'].status, 'prepared');
});

test('the secure default policy runs: only the granted paths, no network', { skip, timeout: 200_000 }, async (t) => {
  const s = await sandbox(t);
  await writeFile(join(s.root, 'data', 'in.txt'), 'private input');
  await writeFile(join(s.root, 'data', 'other.txt'), 'SHOULD NOT APPEAR');
  await writeFile(join(s.root, 'secret.txt'), 'SHOULD NOT APPEAR');
  const { run } = await s.start({ inputs: [{ name: 'in.txt', path: join(s.root, 'data', 'in.txt'), sha256: sha('private input') }] });
  const other = adapter.view(join(s.root, 'data', 'other.txt'));
  const secret = adapter.view(join(s.root, 'secret.txt'));
  const { end, text } = await run([
    'cat "$UFD_INPUT/in.txt" > "$UFD_OUTPUT/result.txt"',
    `cat "${other}" "${secret}" 2>/dev/null; echo read-done`,
    '(echo x >"$UFD_INPUT/in.txt") 2>/dev/null && echo WROTE-INPUT; echo write-done',
    'echo "net $(tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d " ")"',
    'env | cut -d= -f1 | sort | tr "\\n" " "; echo',
  ]);
  assert.deepEqual([end.state, end.exit.evidence, end.release], ['stopped', 'pid-namespace-init-gone', 'done']);
  assert.ok(!text.includes('SHOULD NOT APPEAR') && !text.includes('WROTE-INPUT'), text);
  assert.match(text, /read-done\nwrite-done\nnet lo\nPWD UFD_INPUT UFD_MODEL UFD_OUTPUT/);
  const [file] = await s.manager.results(s.manager.list()[0].id);
  assert.equal(await readFile(file.path, 'utf8'), 'private input');
});

// Review findings 1 and 10.
test('neither the supervisor environment nor a secret value shows in the sandbox or on a command line', { skip,
  timeout: 200_000 }, async (t) => {
  process.env.UFD_CANARY = 'supervisor-secret-42';
  t.after(() => { delete process.env.UFD_CANARY; });
  const s = await sandbox(t, { envAllow: ['API_TOKEN'] });
  const { run } = await s.start({ env: { API_TOKEN: 'sekret value = 42' } });
  const { text } = await run(['echo "token is $API_TOKEN"',
    'echo "--"; tr "\\0" "\\n" </proc/1/environ; echo "--"; tr "\\0" "\\n" </proc/1/cmdline; echo "--"']);
  assert.match(text, /token is sekret value = 42/);
  const [, environ, commandLine] = text.split('--\n');
  assert.ok(!environ.includes('UFD_CANARY') && !environ.includes('sekret'), environ);
  assert.ok(!commandLine.includes('sekret'), commandLine);
});

// Counter-review N5.
test('an input that ends before go launches nothing', { skip, timeout: 100_000 }, async () => {
  const script = adapter.view(fileURLToPath(new URL('../src/execution-isolation/adapters/linux-bwrap-host.sh', import.meta.url)));
  const args = [script, '5000', '-', '--ro-bind', '/usr', '/usr', '--', '/usr/bin/echo', 'ENGINE-RAN'];
  const run = spawnSync(transport === 'wsl' ? 'wsl.exe' : 'sh', transport === 'wsl' ? ['-e', 'sh', ...args] : args,
    { input: 'nonce\nenv A=1\n', encoding: 'utf8', timeout: 60_000 });
  assert.match(run.stdout, /ended before go/);
  assert.ok(!run.stderr.includes('ENGINE-RAN'), run.stderr);
});

test('a read directory is readable, not writable; a write directory is writable', { skip, timeout: 200_000 }, async (t) => {
  const s = await sandbox(t);
  await writeFile(join(s.root, 'data', 'shared.txt'), 'granted');
  const { run } = await s.start({ read: [join(s.root, 'data')], write: [join(s.root, 'work')] });
  const data = adapter.view(join(s.root, 'data')), work = adapter.view(join(s.root, 'work'));
  const { text } = await run([`cat "${data}/shared.txt"; echo`,
    `(echo x >"${data}/shared.txt") 2>/dev/null && echo WROTE-READONLY; echo next`, `echo made >"${work}/made.txt"`]);
  assert.match(text, /granted\nnext/);
  assert.equal(await readFile(join(s.root, 'work', 'made.txt'), 'utf8'), 'made\n');
  assert.equal(await readFile(join(s.root, 'data', 'shared.txt'), 'utf8'), 'granted');
});

test('memory and temporary space are bounded', { skip, timeout: 200_000 }, async (t) => {
  const s = await sandbox(t);
  const { run } = await s.start();
  const { text } = await run(['dd if=/dev/zero of=/dev/null bs=256M count=1 2>/dev/null && echo ALL-MEMORY || echo memory-refused',
    'dd if=/dev/zero of=/tmp/f bs=1M count=16 2>/dev/null && echo ALL-TEMP || echo temp-refused']);
  assert.match(text, /memory-refused\ntemp-refused/);
});

test('a process that ignores signals is ended with its descendants', { skip, timeout: 200_000 }, async (t) => {
  const s = await sandbox(t, {}, 'trap "" TERM INT HUP; (trap "" TERM HUP; sleep 300 &); echo ready; while :; do sleep 1; done');
  const { id, lines } = await s.start();
  for (let i = 0; i < 300 && !lines.includes('ready'); i += 1) await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(lines, ['ready']);
  const end = await s.manager.requestStop(id, { timeoutMs: 30_000 });
  assert.deepEqual([end.state, end.exit.reason, end.exit.evidence], ['stopped', 'requested', 'pid-namespace-init-gone']);
  const left = execFileSync(transport === 'wsl' ? 'wsl.exe' : 'sh',
    [...(transport === 'wsl' ? ['-e', 'sh'] : []), '-c', 'pgrep -fx "sleep 300" || true'], { timeout: 60_000 });
  assert.equal(String(left).replaceAll('\0', '').trim(), '');
});

test('wall time ends the sandbox', { skip, timeout: 200_000 }, async (t) => {
  const s = await sandbox(t, {}, 'sleep 300');
  const { id } = await s.start({ limits: { wallMs: 800 } });
  const end = await s.manager.wait(id);
  assert.deepEqual([end.state, end.exit.reason, end.violations], ['stopped', 'wall-time', ['wall-time']]);
});

test('a sandbox that cannot be built starts nothing', { skip, timeout: 200_000 }, async (t) => {
  // One bind whose source does not exist: bubblewrap itself fails while building the sandbox.
  const broken = { ...adapter, launch: (spec) => adapter.launch({ ...spec, binds: [{ path: join(tmpdir(), 'ufd-absent') }] }) };
  const s = await sandbox(t, {}, worker, broken);
  const { id } = await s.manager.prepare(request('a'));
  await assert.rejects(s.manager.start(id, { token: s.held.token }), (e) => e.code === 'not-started');
  assert.deepEqual([s.manager.status(id).state, s.manager.status(id).release], ['failed', 'done']);
});

// Defect D1: a very short run must not leave the host's own messages in the program's output.
test('the output of short runs is the program output only', { skip, timeout: 200_000 }, async () => {
  const noisy = [];
  for (let round = 0; round < 8; round += 1) {
    await Promise.all(Array.from({ length: 4 }, async () => {
      const handle = await adapter.launch({ argv: ['/bin/sh', '-c', 'echo only-this'], limits: { wallMs: 20_000 } });
      await handle.done;
      if (handle.output !== 'only-this\n') noisy.push(handle.output);
    }));
  }
  assert.deepEqual(noisy, []);
});
