// A separate Node process using the shared store. It answers one JSON line per command line.
// `hold` keeps it alive, as a running task would.
import { createInterface } from 'node:readline';
import { createAllocationAuthority } from '../src/resource-allocation/index.mjs';

const { path, policy, ram } = JSON.parse(process.argv[2]);
const authority = createAllocationAuthority({ path, policy,
  inventory: async () => ({ observedAt: Date.now(), source: 'consumer', resources: { ram } }) });
const mine = new Map();
const binding = { engine: { id: 'engine', version: '1' }, architecture: { id: 'linear', revision: 'r1' } };
// A queued request has no token yet: the owner reads it once the reservation is granted.
const proof = (key) => {
  const { id, owner } = mine.get(key);
  return { id, owner, token: authority.inspectReservation(id, { owner }).token };
};
const commands = {
  async request({ owner, key, bytes, ...extra }) {
    const r = await authority.requestReservation({ owner, key, consumer: owner, task: key, workload: owner,
      ...binding, demands: { ram: { min: bytes } }, ...extra });
    mine.set(key, { id: r.id, owner });
    return { state: r.state, id: r.id, reasons: r.reasons };
  },
  async start({ key }) {
    await authority.activateReservation({ ...proof(key), binding });
    return { state: authority.confirmActivation(proof(key)).state };
  },
  release: async ({ key, stopped }) => ({ state: authority.releaseReservation({ ...proof(key), stopped }).state }),
  inspect: async ({ key }) => ({ state: authority.inspectReservation(mine.get(key).id,
    { owner: mine.get(key).owner }).state }),
  /** Many short reservations, checking after each that the total never exceeds the envelope. */
  async churn({ owner, rounds, bytes }) {
    let admitted = 0;
    let worst = 0;
    for (let i = 0; i < rounds; i++) {
      const r = await commands.request({ owner, key: `${owner}-${i}`, bytes });
      const seen = (await authority.getAvailableCapacity()).resources.ram.reserved;
      worst = Math.max(worst, seen);
      if (r.state === 'reserved') {
        admitted++;
        await commands.release({ key: `${owner}-${i}` });
      }
    }
    return { admitted, worst };
  },
};
process.stdout.write('{"ready":true}\n');
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  const { command, ...args } = JSON.parse(line);
  let answer;
  try { answer = await commands[command](args); } catch (error) { answer = { error: error.code ?? error.message }; }
  process.stdout.write(JSON.stringify(answer) + '\n');
}
authority.close();
