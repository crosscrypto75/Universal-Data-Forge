// Runs an inference engine inside the sandbox: loading, deserialisation, prediction and any child it starts.
// argv: <engine module URL> <factory name>. Lines in: {"seq","prepared"}. Lines out: `@ufd {json}`.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const say = (message) => process.stdout.write(`@ufd ${JSON.stringify(message)}\n`);
const [moduleUrl, factory] = process.argv.slice(2);
try {
  const engine = (await import(moduleUrl))[factory]();
  const dir = process.env.UFD_MODEL;
  const files = await Promise.all((await readdir(dir)).sort().map(async (name) =>
    ({ role: name.split('.')[0], bytes: await readFile(join(dir, name)) })));
  await engine.load('instance', files);
  say({ ready: true });
  for await (const line of createInterface({ input: process.stdin })) {
    const { seq, prepared } = JSON.parse(line);
    try {
      say({ seq, output: await engine.infer('instance', prepared, { signal: new AbortController().signal }) });
    } catch (error) { say({ seq, error: error.code ?? 'inference-failed' }); }
  }
} catch (error) {
  say({ ready: false, error: error.code ?? 'load-failed' });
  process.exitCode = 1;
}
