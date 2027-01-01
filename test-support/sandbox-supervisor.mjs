// A supervisor in its own process, to be killed: node sandbox-supervisor.mjs <dataDir>
import { createSandboxManager, windowsAdapter } from '../src/execution-isolation/index.mjs';
import { fakeReservations, request } from './execution-isolation-fixtures.mjs';
import { windowsPolicy } from './sandbox-programs.mjs';

const [dataDir, root] = process.argv.slice(2);
const reservations = fakeReservations();
const manager = createSandboxManager({ dataDir, policy: windowsPolicy(root), adapter: windowsAdapter(), reservations });
const held = reservations.add('res-a');
const { id } = await manager.prepare(request('a'));
await manager.start(id, { token: held.token, onOutput: (line) => process.stdout.write(`${line}\n`) });
setInterval(() => {}, 1000);
