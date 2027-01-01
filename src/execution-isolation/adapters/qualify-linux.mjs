// Each capability is shown by a small real run inside the sandbox. A probe counts only if it printed its
// start mark, and restrictions are compared with a control run without them.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MiB = 1024 ** 2;

export async function qualifyLinux(adapter) {
  const found = {};
  const no = (status, detail) => ({ status, mechanism: null, detail });
  const yes = (mechanism, detail) => ({ status: 'verified', mechanism, detail });
  found['cpu-rate'] = no('unavailable', 'needs a delegated cgroup');
  found['gpu-grant'] = no('prepared', 'no device is ever bound');
  found['output-file-quota'] = no('unavailable', 'writable binds have no quota');
  const probe = async (code, limits = {}, more = {}) => {
    const handle = await adapter.launch({ argv: ['/bin/sh', '-c', `echo START; ${code}`], limits: { wallMs: 10_000, ...limits },
      ...more });
    const exit = await handle.done;
    const output = handle.output.replaceAll('\0', '');
    if (!output.startsWith('START\n')) throw Object.assign(Error('the probe did not run'), { code: 'probe-not-run' });
    return { exit, output: output.slice(6).trim() };
  };
  const check = async (name, run) => {
    try { found[name] = await run(); } catch (error) { found[name] = no('unavailable', `probe failed: ${error.code ?? error.message}`); }
  };
  const verdict = (ok, mechanism, detail, seen) => (ok ? yes(mechanism, detail) : no('unavailable', `probe answered ${seen}`.slice(0, 160)));

  const dir = await mkdtemp(join(tmpdir(), 'ufd-qualify-'));
  await writeFile(join(dir, 'canary'), 'canary');
  const inside = adapter.view(dir);
  try {
    // One descendant outlives the shell: the namespace must take it down.
    await check('process-tree-kill', async () => {
      const { exit } = await probe('(sleep 30 &); sleep 30', { wallMs: 500 });
      return verdict(exit.stopped && exit.reason === 'wall-time', 'PID namespace', 'the namespace ends with its first process', exit.reason);
    });
    await check('process-containment', async () => {
      const { output } = await probe('echo "$$ $(ls /proc | grep -c "^[0-9]")"');
      const [own, visible] = output.split(' ').map(Number);
      return verdict(own < 10 && visible < 10, 'PID namespace', 'nothing outside the namespace is reachable to start processes', output);
    });
    await check('wall-time', async () => {
      const { exit } = await probe('sleep 30', { wallMs: 400 });
      return verdict(exit.reason === 'wall-time' && exit.stopped, 'host timer', undefined, exit.reason);
    });
    await check('env-allowlist', async () => {
      // The sandbox's own environment, and that of its first process, which the engine can read.
      const { output } = await probe('env | grep -v "^PWD=" | sort; echo "--"; tr "\\0" "\\n" </proc/1/environ | grep -v "^PATH=" | grep -v "^PWD="; echo "--"',
        {}, { env: { UFD_PROBE: '1' } });
      return verdict(output === 'UFD_PROBE=1\n--\n--', '--clearenv and env -i', undefined, output);
    });
    await check('filesystem-read', async () => {
      const code = `cat "${inside}/canary" 2>/dev/null; echo; [ -e /etc/passwd ] && echo visible; echo end`;
      const closed = await probe(code), control = await probe(code, {}, { binds: [{ path: dir }] });
      return verdict(closed.output === 'end' && control.output.startsWith('canary'), 'mount namespace',
        'only the bound paths exist (plus /usr, /proc, /dev, /tmp)', closed.output);
    });
    await check('filesystem-write', async () => {
      // A directory the user may write: only the read-only mount can explain a refusal.
      const code = `(echo x >"${inside}/new") 2>/dev/null && echo wrote; (echo x >/ufd) 2>/dev/null && echo root; echo end`;
      const closed = await probe(code, {}, { binds: [{ path: dir }] });
      const control = await probe(code, {}, { binds: [{ path: dir, write: true }] });
      return verdict(closed.output === 'end' && control.output === 'wrote\nend', 'read-only binds and root', undefined, closed.output);
    });
    await check('network-deny', async () => {
      const { output } = await probe('tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d " "');
      return verdict(output === 'lo', 'network namespace', 'only a loopback device, no route out', output);
    });
    await check('device-deny', async () => {
      const { output } = await probe('for p in /dev/dri /dev/dxg /dev/nvidia0 /dev/sda /dev/mem; do [ -e $p ] && echo $p; done; echo end');
      return verdict(output === 'end', 'minimal /dev', undefined, output);
    });
    const compare = (name, code, limits, mechanism, detail) => check(name, async () => {
      const bounded = await probe(code, limits), control = await probe(code);
      return verdict(bounded.output === 'refused' && control.output === 'all', mechanism, detail,
        `${bounded.output} / control ${control.output}`);
    });
    await compare('memory-limit', 'dd if=/dev/zero of=/dev/null bs=128M count=1 2>/dev/null && echo all || echo refused',
      { memoryBytes: 64 * MiB }, 'prlimit RLIMIT_AS', 'address space of each process, not physical memory of the tree');
    await compare('temp-quota', 'dd if=/dev/zero of=/tmp/f bs=1M count=8 2>/dev/null && echo all || echo refused',
      { tempBytes: 2 * MiB }, 'size-bounded tmpfs on /tmp');
    await check('process-count', async () => {
      const code = 'i=0; while [ $i -lt 12 ]; do sleep 1 & i=$((i+1)); done; echo all';
      const bounded = await probe(code, { processes: 4 }), control = await probe(code);
      return verdict(/fork/i.test(bounded.output) && control.output === 'all', 'prlimit RLIMIT_NPROC in a user namespace',
        undefined, bounded.output);
    });
    await check('cpu-time', async () => {
      const { exit } = await probe('while :; do :; done', { cpuSeconds: 1, wallMs: 8000 });
      return verdict(exit.reason === 'exited' && [137, 152].includes(exit.code), 'prlimit RLIMIT_CPU', 'seconds of each process',
        `${exit.reason} ${exit.code}`);
    });
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
  return found;
}
