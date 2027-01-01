// Windows only. Node ties its children to itself, and PowerShell cannot be started detached: this detached
// relay is what outlives a killed supervisor. The end of its input reaches the host, which then ends the
// sandbox, observes it and writes its receipt.
import { spawn } from 'node:child_process';

const [command, ...args] = process.argv.slice(2);
const host = spawn(command, args, { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
process.stdin.pipe(host.stdin);
host.stdin.on('error', () => {});
host.on('error', (error) => {
  process.stdout.write(`${JSON.stringify({ event: 'error', message: `host: ${error.code ?? 'spawn'}` })}\n`);
  process.exitCode = 1;
  process.stdin.destroy();
});
host.on('exit', (code) => process.exit(code ?? 1));
