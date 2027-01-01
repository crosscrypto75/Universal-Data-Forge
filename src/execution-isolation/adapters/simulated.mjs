// SIMULATED: no process is started and nothing is restricted. For tests of the supervision logic only.
import { CAPABILITIES } from '../policy.mjs';

export function simulatedAdapter({ capabilities = CAPABILITIES, behaviour = {} } = {}) {
  const launched = [];
  return {
    id: 'simulated', version: '1', hostCpus: 4, launched,
    view: (path) => path,
    qualify: async () => Object.fromEntries(CAPABILITIES.map((name) =>
      [name, { status: capabilities.includes(name) ? 'simulated' : 'unavailable', mechanism: null }])),
    async launch(spec) {
      await behaviour.launch?.(spec);
      let resolve, result;
      const done = new Promise((res) => { resolve = res; });
      const handle = {
        spec, done, pid: launched.length + 1, output: '', inputs: [],
        get result() { return result; },
        /** The test decides when, and whether, a stop is observed. */
        exit(event = { reason: 'exited', code: 0, stopped: true, evidence: 'simulated' }) {
          if (result) return;
          result = event;
          resolve(event);
        },
        send(data) { handle.inputs.push(data); },
        stop() { if (behaviour.ignoreStop !== true) handle.exit({ reason: 'requested', code: null, stopped: true, evidence: 'simulated' }); },
        abandon() {},
      };
      launched.push(handle);
      return handle;
    },
  };
}
