// Speaks the protocol of the native host scripts. The handle never claims a stop it was not told about.
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { IsolationError } from '../core.mjs';

export function runHost({ command, args, env, firstLine, encode, outputBytes = 1_048_576, startMs = 90_000,
  inputBytes = Infinity, onOutput, detached = true }) {
  let exitEvent, buffer = '', received = 0, sent = 0, started = false, result, resolveStarted, rejectStarted, resolveDone;
  const startedPromise = new Promise((res, rej) => { resolveStarted = res; rejectStarted = rej; });
  const done = new Promise((res) => { resolveDone = res; });
  const output = [];
  const decoder = new StringDecoder('utf8');
  let events = '';
  // Detached: the host must outlive a killed supervisor, to end the sandbox, observe it and leave a receipt.
  // (Otherwise Node's own job object takes it down first, and nobody has seen the end.)
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached });
  const write = (line) => { if (child.stdin.writable) child.stdin.write(`${line}\n`); };
  const finish = (value) => {
    if (result) return;
    result = value;
    clearTimeout(timer);
    resolveDone(value);
    child.stdin.end();
  };
  const handle = {
    done,
    get result() { return result; },
    get output() { return Buffer.concat(output).toString('utf8'); },
    send(data) {
      if (result || /[\r\n]/.test(data)) throw new IsolationError('invalid-input', 'one line, while running');
      sent += Buffer.byteLength(data) + 1;
      if (sent > inputBytes) throw new IsolationError('input-too-large');
      write(encode.input(data));
    },
    stop() {
      write(encode.stop);
      encode.signal?.(child);
    },
    /** Kills the host itself. The operating system then ends the sandbox, but nobody observes it. */
    abandon() { child.kill('SIGKILL'); },
  };
  const protocolLine = (line) => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.event === 'started') { started = true; handle.pid = event.pid; resolveStarted(handle); }
    else if (event.event === 'error' && !started) {
      // The host says nothing was launched.
      rejectStarted(Object.assign(new IsolationError('not-started', String(event.message)), { launched: false }));
      finish({ reason: 'not-started', stopped: true, evidence: 'never-launched' });
    } else if (event.event === 'exit') {
      // The program's last output may still be in the other pipe: resolve once both are drained.
      exitEvent = event;
      child.stdin.end();
      setTimeout(() => finish(event), 5000).unref();
    }
  };
  child.stdout.on('data', (data) => {
    events += data;
    let at;
    while ((at = events.indexOf('\n')) >= 0) { protocolLine(events.slice(0, at).trim()); events = events.slice(at + 1); }
    if (events.length > 65_536) events = '';
  });
  child.stderr.on('data', (data) => {
    received += data.length;
    if (received > outputBytes) {
      if (!handle.violation) { handle.violation = 'output-limit'; handle.stop(); }
      return;
    }
    output.push(data);
    if (!onOutput) return;
    buffer += decoder.write(data);
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).replace(/\r$/, '');
      buffer = buffer.slice(at + 1);
      try { onOutput(line); } catch { /* the listener's problem */ }
    }
  });
  child.stdin.on('error', () => {});
  const lost = (message) => {
    if (exitEvent) { finish(exitEvent); return; }
    if (!started) rejectStarted(Object.assign(new IsolationError('launch-uncertain', message), { launched: 'unknown' }));
    finish({ reason: 'host-lost', stopped: false, evidence: null });
  };
  child.on('error', (error) => {
    if (child.pid === undefined) {
      rejectStarted(Object.assign(new IsolationError('not-started', error.code ?? 'spawn'), { launched: false }));
      finish({ reason: 'not-started', stopped: true, evidence: 'never-launched' });
    } else lost(error.code ?? 'error');
  });
  child.on('close', () => lost('the host ended without reporting'));
  const timer = setTimeout(() => {
    if (!started) { handle.abandon(); lost('the host did not report a start in time'); }
  }, startMs);
  timer.unref?.();
  write(firstLine);
  return { handle, started: startedPromise };
}
