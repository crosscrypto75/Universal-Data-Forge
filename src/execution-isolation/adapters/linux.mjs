// bubblewrap namespaces and prlimit, unprivileged. No cgroup (needs delegation) and no seccomp filter.
// `transport: 'wsl'` drives the same mechanisms from a Windows supervisor, for qualification and tests.
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runHost } from './host.mjs';
import { qualifyLinux } from './qualify-linux.mjs';

const script = fileURLToPath(new URL('./linux-bwrap-host.sh', import.meta.url));

export const wslPath = (path) => path.replace(/^([A-Za-z]):[\\/]/, (_, d) => `/mnt/${d.toLowerCase()}/`).replaceAll('\\', '/');

export function linuxAdapter({ transport = 'native', startMs } = {}) {
  const native = transport === 'native';
  const hostPath = native ? (p) => p : wslPath;
  const adapter = {
    id: `linux-bubblewrap${native ? '' : '-via-wsl'}`, version: '1', hostCpus: availableParallelism(),
    /** `binds`: [{ path, write }]; `/tmp` is always a private tmpfs. */
    async launch({ argv, env = {}, cwd, limits, receipt, nonce = 'none', binds = [], network = 'deny', onOutput }) {
      const box = ['--unshare-all', ...(network === 'allow' ? ['--share-net'] : []), '--die-with-parent', '--new-session', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin',
        '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
        ...(limits.tempBytes ? ['--size', String(limits.tempBytes)] : []), '--tmpfs', '/tmp'];
      for (const { path, write } of binds) box.push(write ? '--bind' : '--ro-bind', hostPath(path), hostPath(path));
      box.push('--remount-ro', '/', '--chdir', cwd ? hostPath(cwd) : '/');
      const rlimits = [];
      // Per process: an address space bound, not a bound on physical memory of the whole sandbox.
      if (limits.memoryBytes) rlimits.push(`--as=${limits.memoryBytes}`);
      // bubblewrap's own first process counts against the same bound.
      if (limits.processes) rlimits.push(`--nproc=${limits.processes + 1}`);
      if (limits.cpuSeconds) rlimits.push(`--cpu=${limits.cpuSeconds}`);
      const limited = rlimits.length ? ['/usr/bin/prlimit', ...rlimits, '--', ...argv] : argv;
      // Tells the host the sandbox is built; the descriptor is closed before the engine runs.
      const inner = ['/bin/sh', '-c', 'echo ready >&9; exec 9>&-; exec "$@"', 'ready', ...limited];
      const hostArgs = [hostPath(script), String(limits.wallMs), receipt ? hostPath(receipt) : '-', ...box, '--', ...inner];
      const run = runHost({
        command: native ? '/bin/sh' : 'wsl.exe', args: native ? hostArgs : ['-e', 'sh', ...hostArgs],
        env: native ? { PATH: '/usr/bin:/bin' } : process.env,
        // `wsl.exe` does not run without a console: it cannot be detached.
        // Values go through standard input, never through a command line.
        firstLine: [nonce, ...Object.entries(env).map(([name, value]) => `env ${name}=${value}`), 'go'].join('\n'), outputBytes: limits.outputBytes, startMs, onOutput, detached: native,
        // The host reads commands one at a time; a bounded total can never block it on a full pipe.
        inputBytes: 60_000,
        encode: { stop: 'stop', input: (data) => `in ${data}`, signal: native ? (child) => child.kill('SIGTERM') : undefined },
      });
      return run.started;
    },
    view: hostPath,
  };
  adapter.qualify = () => qualifyLinux(adapter);
  return adapter;
}
