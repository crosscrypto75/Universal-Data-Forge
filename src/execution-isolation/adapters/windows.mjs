// Windows Job Objects: process tree, memory (committed, whole job), CPU rate, process count, environment.
// NOT filesystem, network, registry or device isolation.
import { fileURLToPath } from 'node:url';
import { availableParallelism } from 'node:os';
import { runHost } from './host.mjs';
import { qualifyWindows } from './qualify-windows.mjs';

const script = fileURLToPath(new URL('./windows-job-host.ps1', import.meta.url));
const relay = fileURLToPath(new URL('./relay.mjs', import.meta.url));

export function windowsAdapter({ powershell = 'powershell.exe', startMs } = {}) {
  // The user's own execution policy applies; an inherited process override is not passed on.
  // The host gets what Windows and PowerShell need, and none of the supervisor's own variables.
  const needed = ['SystemRoot', 'windir', 'SystemDrive', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
    'ComSpec', 'PATH', 'PATHEXT', 'ProgramData', 'ProgramFiles', 'PSModulePath', 'NUMBER_OF_PROCESSORS'];
  const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    needed.some((n) => n.toLowerCase() === name.toLowerCase())));
  const adapter = {
    id: 'windows-job-object', version: '1', hostCpus: availableParallelism(),
    async launch({ argv, env, cwd, limits, receipt, nonce, onOutput }) {
      const spec = { argv, cwd, receipt, nonce,
        // Without SystemRoot most Windows programs cannot start. It is the only variable the host adds.
        env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', ...env },
        limits: { memoryBytes: limits.memoryBytes, processes: limits.processes, cpuPercent: limits.cpuPercent,
          wallMs: limits.wallMs } };
      const run = runHost({ command: process.execPath,
        args: [relay, powershell, '-NoProfile', '-NonInteractive', '-File', script], env: hostEnv,
        firstLine: JSON.stringify(spec, (_, v) => v ?? undefined), outputBytes: limits.outputBytes, startMs, onOutput,
        encode: { stop: JSON.stringify({ op: 'stop' }), input: (data) => JSON.stringify({ op: 'in', data }) } });
      return run.started;
    },
    /** What the sandboxed program sees. Here paths are the host's own: nothing is hidden. */
    view: (path) => path,
  };
  let qualified;
  adapter.qualify = () => (qualified ??= qualifyWindows(adapter));
  return adapter;
}
