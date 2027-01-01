// Each capability is shown by a small real run. The probes are light and bounded.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MiB = 1024 ** 2;

export async function qualifyWindows(adapter) {
  const found = {};
  const no = (status, detail) => ({ status, mechanism: null, detail });
  const yes = (mechanism, detail) => ({ status: 'verified', mechanism, detail });
  for (const name of ['filesystem-read', 'filesystem-write', 'network-deny', 'device-deny'])
    found[name] = no('unavailable', 'a Job Object does not restrict files, network or devices');
  // Confirmed by review: a program can ask WMI to start a process, which is then outside the job.
  found['process-containment'] = no('unavailable', 'services such as WMI start processes outside the job');
  found['temp-quota'] = no('unavailable', 'no per-process disk quota');
  found['output-file-quota'] = no('unavailable', 'no per-process disk quota');
  found['cpu-time'] = no('prepared', 'job time limit not wired');
  found['gpu-grant'] = no('prepared', 'no GPU isolation');
  const tested = ['process-tree-kill', 'wall-time', 'env-allowlist', 'process-count', 'memory-limit', 'cpu-rate'];
  if (process.platform !== 'win32') {
    for (const name of tested) found[name] = no('unavailable', 'not Windows');
    return found;
  }
  const cwd = await mkdtemp(join(tmpdir(), 'ufd-qualify-'));
  const probe = async (code, limits = {}, env = {}) => {
    const handle = await adapter.launch({ argv: [process.execPath, '-e', code], cwd, env,
      limits: { wallMs: 20_000, processes: 8, memoryBytes: 512 * MiB, ...limits }, onOutput: () => {} });
    const exit = await handle.done;
    return { exit, output: handle.output };
  };
  const check = async (name, run) => {
    try { found[name] = await run(); } catch (error) { found[name] = no('unavailable', `probe failed: ${error.code ?? error.message}`); }
  };
  const spawnChild = "const {spawnSync,spawn}=require('node:child_process');";
  try {
    await check('env-allowlist', async () => {
      const { output } = await probe("process.stdout.write(Object.keys(process.env).sort().join())", {}, { UFD_PROBE: '1' });
      const names = output.split(',').filter((n) => n.toLowerCase() !== 'systemroot');
      return names.join() === 'UFD_PROBE' ? yes('CreateProcess environment block', 'plus SystemRoot')
        : no('unavailable', 'unexpected variables');
    });
    await check('process-tree-kill', async () => {
      const { exit } = await probe(`${spawnChild}spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});` +
        'setInterval(()=>{},1000)', { wallMs: 1500 });
      return exit.stopped && exit.totalProcesses >= 2 ? yes('TerminateJobObject + active process count', 'a descendant was ended')
        : no('unavailable', 'the job was not observed empty');
    });
    await check('wall-time', async () => {
      const { exit } = await probe('setInterval(()=>{},1000)', { wallMs: 500 });
      return exit.reason === 'wall-time' && exit.stopped ? yes('host timer + TerminateJobObject') : no('unavailable');
    });
    await check('process-count', async () => {
      const { output } = await probe(`${spawnChild}const r=spawnSync(process.execPath,['-e','0']);` +
        "process.stdout.write(r.status===0?'spawned':'refused')", { processes: 1 });
      return output === 'refused' ? yes('job ActiveProcessLimit') : no('unavailable', 'a second process started');
    });
    await check('memory-limit', async () => {
      const grow = "const a=[];try{for(let i=0;i<24;i++)a.push(Buffer.alloc(16*1048576,1));process.stdout.write('all')}" +
        "catch{process.stdout.write('refused')}";
      // The same program, under the bound and under a wider one: only the bound may explain the refusal.
      // (The reported peak can include the refused request, so it is not used as proof.)
      const bounded = await probe(grow, { memoryBytes: 200 * MiB });
      const control = await probe(grow, { memoryBytes: 1024 * MiB });
      return bounded.output === 'refused' && control.output === 'all'
        ? yes('job JobMemoryLimit', 'committed memory of the whole job, not resident memory')
        : no('unavailable', `bounded: ${bounded.output}, control: ${control.output}`);
    });
    await check('cpu-rate', async () => {
      // One busy thread would take 1/n of the machine; the cap is set to a fifth of that.
      const percent = Math.max(1, Math.floor(20 / adapter.hostCpus));
      const { output } = await probe('const t=Date.now(),c=process.cpuUsage();while(Date.now()-t<2000);' +
        'const u=process.cpuUsage(c);process.stdout.write(String((u.user+u.system)/1000/(Date.now()-t)))', { cpuPercent: percent });
      const share = Number(output);
      return share > 0 && share < 0.6 ? yes('job CPU rate hard cap', `one busy thread got ${share.toFixed(2)} of a core`)
        : no('unavailable', `measured ${output}`);
    });
  } finally { await rm(cwd, { recursive: true, force: true }).catch(() => {}); }
  return found;
}
