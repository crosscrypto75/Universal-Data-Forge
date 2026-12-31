import { mkdir, readFile, writeFile, rename, unlink, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export class InputError extends Error {}
function check(ok, message) {
  if (!ok) throw new InputError(message);
}
export function validFolder(folder) {
  return (
    typeof folder === 'string' &&
    /^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,63}$/u.test(folder) &&
    folder.trim() === folder &&
    !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(folder)
  );
}
async function optional(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
export async function datasetRoot(dir, folder) {
  check(folder === '' || validFolder(folder), 'invalidFolder');
  const root = join(dir, folder);
  for (const path of [root, join(root, 'downloads'), join(root, 'manifest.json')]) {
    const stat = await optional(() => lstat(path));
    check(!stat?.isSymbolicLink(), 'Linked paths are not supported');
  }
  return root;
}
export async function manifest(dir, folder) {
  const root = await datasetRoot(dir, folder);
  const raw = await optional(() => readFile(join(root, 'manifest.json'), 'utf8'));
  if (raw === undefined) return null;
  const data = JSON.parse(raw);
  check(Array.isArray(data.records), 'Invalid manifest');
  return data;
}
export function workspace(dir, registry, persist = true) {
  const file = join(dir, 'ufd-workspace.json');
  let state,
    queue = Promise.resolve();
  async function load() {
    if (!state) {
      const raw = persist && (await optional(() => readFile(file, 'utf8')));
      state = raw
        ? JSON.parse(raw)
        : {
            settings: {
              theme: 'dark',
              language: 'fr',
              folder: 'UFD',
              limit: 12,
              license: 'eligible',
            },
            disabled: [],
            projects: [],
            datasets: [],
            history: [],
          };
    }
    return state;
  }
  function change(fn) {
    const task = queue.then(async () => {
      const next = structuredClone(await load());
      fn(next);
      if (persist) {
        await mkdir(dir, { recursive: true });
        const tmp = file + '.' + randomUUID() + '.tmp';
        try {
          await writeFile(tmp, JSON.stringify(next, null, 2), { flag: 'wx' });
          await rename(tmp, file);
        } finally {
          await unlink(tmp).catch(() => {});
        }
      }
      state = next;
    });
    queue = task.catch(() => {});
    return task;
  }
  async function snapshot() {
    await queue;
    const current = await load();
    const datasets = structuredClone(current.datasets);
    const modelFiles = [];
    const entries = (await optional(() => readdir(dir, { withFileTypes: true }))) ?? [];
    const folders = [
      '',
      ...entries.filter((e) => e.isDirectory() && validFolder(e.name)).map((e) => e.name),
    ];
    for (const folder of folders) {
      let data;
      try {
        data = await manifest(dir, folder);
      } catch {
        continue;
      }
      if (!data) continue;
      let item = datasets.find((d) => d.folder.toLowerCase() === folder.toLowerCase());
      if (!item) {
        item = { folder, name: folder || './data', project: '' };
        datasets.push(item);
      }
      item.localTypes = [
        ...new Set(data.records.filter((r) => r.source === 'Local').map((r) => r.type)),
      ];
      for (const record of data.records) {
        if (record.type === 'model' && record.download?.sha256)
          modelFiles.push({ ...record, folder });
      }
      item.count = data.records.length;
      item.downloaded = data.records.filter((r) => r.download?.sha256).length;
    }
    return {
      ...current,
      datasets,
      models: [...(current.modelReferences ?? []), ...modelFiles],
      sources: [...registry].map(([name, adapter]) => ({
        name,
        available: !!adapter,
        types: adapter?.types ?? [],
        operations: adapter?.operations ?? [],
        enabled: !!adapter && !current.disabled.includes(name),
      })),
    };
  }
  async function referenceModel(record) {
    const { repository, revision, sourceUrl, creator, license, task, architectures, private: restricted } = record;
    const reference = { repository, revision, sourceUrl, creator, license, task, architectures,
      private: restricted, source: 'Hugging Face', compatibility: 'unknown', reference: true };
    await change((state) => {
      state.modelReferences ??= [];
      if (!state.modelReferences.some((item) => item.repository === repository && item.revision === revision))
        state.modelReferences.push(reference);
    });
    return reference;
  }
  async function command(input) {
    const { action, folder, project = '', name, id } = input;
    if (action === 'dataset' || action === 'settings') await datasetRoot(dir, folder);
    return change((s) => {
      if (action === 'appearance') {
        const { theme, language } = input;
        check(
          ['dark', 'light'].includes(theme) && ['fr', 'en'].includes(language),
          'Invalid appearance',
        );
        Object.assign(s.settings, { theme, language });
      } else if (action === 'settings') {
        const { theme, language, limit, license } = input;
        check(
          ['dark', 'light'].includes(theme) &&
            ['fr', 'en'].includes(language) &&
            Number.isInteger(limit) &&
            limit > 0 &&
            limit <= 50 &&
            validFolder(folder) &&
            ['eligible', 'cc0', 'by', 'by-sa', 'all'].includes(license),
          'Invalid settings',
        );
        const historyEnabled = input.historyEnabled ?? s.settings.historyEnabled ?? true;
        check(typeof historyEnabled === 'boolean', 'Invalid history preference');
        s.settings = { theme, language, limit, license, folder, historyEnabled };
      } else if (action === 'source') {
        check(registry.get(name) && typeof input.enabled === 'boolean', 'Unavailable source');
        s.disabled = s.disabled.filter((n) => n !== name);
        if (!input.enabled) s.disabled.push(name);
      } else if (action === 'forget') {
        s.history = s.history.filter((h) => h.id !== id);
      } else {
        check(typeof name === 'string' && name.trim() && name.length <= 80, 'Invalid name');
        if (action === 'project') {
          const item = id ? s.projects.find((p) => p.id === id) : { id: randomUUID() };
          check(item, 'Unknown project');
          item.name = name.trim();
          if (!id) s.projects.push(item);
        } else if (action === 'dataset') {
          check(!project || s.projects.some((p) => p.id === project), 'Unknown project');
          const item = s.datasets.find((d) => d.folder.toLowerCase() === folder.toLowerCase());
          if (item) Object.assign(item, { name: name.trim(), project });
          else s.datasets.push({ folder, name: name.trim(), project });
        } else throw new InputError('Unknown command');
      }
    });
  }
  return {
    command,
    snapshot,
    referenceModel,
    enabled: async (name) => !!registry.get(name) && !(await load()).disabled.includes(name),
    remember: (entry) =>
      change((s) => {
        if (s.settings.historyEnabled === false) return;
        s.history.unshift({ ...entry, id: randomUUID(), date: new Date().toISOString() });
        s.history.length = Math.min(100, s.history.length);
      }),
  };
}
