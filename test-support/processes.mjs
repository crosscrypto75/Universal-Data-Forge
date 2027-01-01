import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./resource-consumer.mjs', import.meta.url));

const running = new Set();
/** Ends whatever a failed test left behind. */
export const killAll = () => running.forEach((child) => child.kill('SIGKILL'));

export async function consumer(config) {
  const child = spawn(process.execPath, ['--no-warnings', script, JSON.stringify(config)],
    { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  running.add(child);
  child.once('close', () => running.delete(child));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = new Promise((ok) => child.once('close', ok));
  const next = async () => {
    let timer;
    const line = await Promise.race([lines.next(), new Promise((_, no) => {
      timer = setTimeout(no, 60_000, Error('consumer did not answer'));
    })]).finally(() => clearTimeout(timer));
    if (line.done) throw Error('consumer ended');
    return JSON.parse(line.value);
  };
  await next();
  return {
    pid: child.pid,
    send(command, args = {}) {
      child.stdin.write(JSON.stringify({ command, ...args }) + '\n');
      return next();
    },
    async end() { child.stdin.end(); await closed; },
    /** Gone without releasing anything. */
    async kill() { child.kill('SIGKILL'); await closed; },
  };
}
