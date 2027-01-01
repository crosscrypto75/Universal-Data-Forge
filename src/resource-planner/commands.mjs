// The only programs this module can start. Paths and arguments are constants: callers choose an
// identifier, never a command line. No shell, no search in PATH or in the working directory.
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { ensure } from './validate.mjs';

const cim = [
  '$ErrorActionPreference="Stop"',
  '$p=@(Get-CimInstance Win32_Processor|Select-Object Name,Manufacturer,NumberOfCores,NumberOfLogicalProcessors)',
  '$o=Get-CimInstance Win32_OperatingSystem|Select-Object TotalVirtualMemorySize,FreeVirtualMemory',
  '$v=@(Get-CimInstance Win32_VideoController|Select-Object Name,AdapterCompatibility,DriverVersion,AdapterRAM,PNPDeviceID)',
  'ConvertTo-Json -Compress -Depth 3 @{processors=$p;os=$o;video=$v}',
].join(';');

function locations(id, platform, env) {
  const root = env.SystemRoot;
  const windows = platform === 'win32';
  if (id === 'windows-cim')
    return windows && root ? [join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')] : [];
  if (id === 'nvidia-smi')
    return windows ? [root && join(root, 'System32', 'nvidia-smi.exe'),
      env.ProgramFiles && join(env.ProgramFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe')]
      .filter(Boolean) : ['/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi'];
  if (id === 'rocm-smi') return windows ? [] : ['/usr/bin/rocm-smi', '/opt/rocm/bin/rocm-smi'];
  if (id === 'xpu-smi') return windows ? [] : ['/usr/bin/xpu-smi', '/usr/local/bin/xpu-smi'];
  return [];
}

export const COMMANDS = Object.freeze({
  'windows-cim': Object.freeze(['-NoProfile', '-NonInteractive', '-Command', cim]),
  'nvidia-smi': Object.freeze(['--query-gpu=index,uuid,name,memory.total,memory.free,driver_version',
    '--format=csv,noheader,nounits']),
  'rocm-smi': Object.freeze(['--showproductname', '--showmeminfo', 'vram', '--showuniqueid',
    '--showdriverversion', '--json']),
  'xpu-smi': Object.freeze(['discovery', '-j']),
});

export async function runCommand(id, { platform = process.platform, env = process.env,
  timeoutMs = 20_000, signal } = {}) {
  ensure(Object.hasOwn(COMMANDS, id), 'command-not-allowed', String(id));
  let executable;
  for (const path of locations(id, platform, env))
    try { await access(path); executable = path; break; } catch { /* not installed here */ }
  ensure(executable, 'tool-unavailable', id);
  return new Promise((resolve, reject) => {
    execFile(executable, COMMANDS[id], {
      windowsHide: true, timeout: timeoutMs, maxBuffer: 256 * 1024, signal,
      cwd: platform === 'win32' ? env.SystemRoot : '/',
    }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}
