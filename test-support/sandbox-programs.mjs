// Programs run inside real sandboxes. They are light and bounded.
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';

/** Reads one JSON command per line and does what it says. */
export const windowsWorker = `
const fs = require('node:fs'), { spawn, spawnSync } = require('node:child_process');
console.log('pid ' + process.pid);
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const c = JSON.parse(line);
  if (c.op === 'spawn') console.log('child ' + spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' }).pid);
  if (c.op === 'echo') { fs.writeFileSync(process.env.UFD_OUTPUT + '/result.txt', fs.readFileSync(process.env.UFD_IN ?? process.env.UFD_INPUT + '/in.txt', 'utf8').toUpperCase()); console.log('done'); }
  if (c.op === 'grow') { const a = []; try { for (let i = 0; i < 64; i++) a.push(Buffer.alloc(16 * 1048576, 1)); console.log('grew'); } catch { console.log('refused'); } }
  if (c.op === 'flood') { const block = 'x'.repeat(65536) + '\\n'; const more = () => { process.stdout.write(block); setImmediate(more); }; more(); }
  if (c.op === 'busy') for (;;);
  if (c.op === 'exit') process.exit(c.code ?? 0);
});`;

export function windowsPolicy(root, extra = {}) {
  const program = join(root, 'worker.cjs');
  writeFileSync(program, windowsWorker);
  return {
    version: 'windows-1',
    // What a Job Object can do. Files, network and containment are NOT provided: only trusted code may run under this policy.
    require: ['process-tree-kill', 'wall-time', 'env-allowlist', 'process-count', 'memory-limit'],
    network: 'allow',
    limits: { memoryBytes: 256 * 1024 ** 2, processes: 4, wallMs: 60_000, outputBytes: 262_144 },
    engines: [{ id: 'engine', version: '1', command: [process.execPath, program] }],
    readRoots: [join(root, 'data')], writeRoots: [join(root, 'work')], ...extra,
  };
}
