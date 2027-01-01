// Discovery providers: { id, level, collect() -> observation }. Any of them may fail alone.
import { createHash } from 'node:crypto';
import { readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import { runCommand } from './commands.mjs';
import { mergeInventory } from './inventory.mjs';
import { ensure, validateObservation } from './validate.mjs';

const MiB = 1024 ** 2;
const hashed = (kind, value) => `${kind}:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
const clean = (value) => (typeof value === 'string'
  ? value.replace(/[^\p{L}\p{N} ._()[\]+\-,/@#:%&']/gu, ' ').trim().slice(0, 120) : undefined);
const number = (value) => (/^\d+$/.test(String(value).trim()) ? Number(value) : undefined);
const vendorOf = (name = '') => ['NVIDIA', 'AMD', 'Intel', 'Apple']
  .find((v) => new RegExp(v === 'AMD' ? 'amd|advanced micro|radeon' : v, 'i').test(name));

export function nodeProvider({ storagePath, system = os } = {}) {
  return { id: 'node-os', level: 'detected', async collect() {
    const cpus = system.cpus();
    const platform = system.platform();
    const arch = system.arch();
    const unified = platform === 'darwin' && arch === 'arm64';
    const observation = {
      host: { platform, arch },
      cpu: { model: clean(cpus[0]?.model), architecture: arch, logicalCores: cpus.length || undefined },
      memory: { totalBytes: system.totalmem(), availableBytes: system.freemem(),
        ...(unified ? { unified: true } : {}) },
      software: { node: process.versions.node },
    };
    if (storagePath) {
      const stat = await statfs(storagePath);
      observation.storage = { totalBytes: stat.blocks * stat.bsize, availableBytes: stat.bavail * stat.bsize };
    }
    return observation;
  } };
}

export function parseWindowsCim(text) {
  const data = JSON.parse(text);
  const [cpu] = [data.processors ?? []].flat();
  const processors = [data.processors ?? []].flat();
  const sum = (key) => processors.reduce((a, p) => a + (p[key] ?? 0), 0) || undefined;
  return {
    cpu: { vendor: clean(cpu?.Manufacturer), model: clean(cpu?.Name),
      physicalCores: sum('NumberOfCores'), logicalCores: sum('NumberOfLogicalProcessors') },
    memory: data.os ? { virtualTotalBytes: data.os.TotalVirtualMemorySize * 1024,
      virtualAvailableBytes: data.os.FreeVirtualMemory * 1024 } : undefined,
    accelerators: [data.video ?? []].flat().filter((v) => clean(v.Name)).map((v) => ({
      model: clean(v.Name), vendor: vendorOf(`${v.AdapterCompatibility} ${v.Name}`), kind: 'gpu',
      driver: clean(v.DriverVersion),
      // AdapterRAM is a 32-bit field which does not tell dedicated from shared memory. It is shown as
      // reported, never used as a capacity; near 4 GiB it is truncated and dropped.
      ...(v.AdapterRAM > 0 && v.AdapterRAM < 4095 * MiB ? { reportedBytes: v.AdapterRAM } : {}),
      ...(v.PNPDeviceID ? { stableId: hashed('pnp', v.PNPDeviceID) } : {}),
    })),
  };
}

export function parseNvidiaSmi(text) {
  const rows = text.trim().split(/\r?\n/).filter(Boolean);
  return { accelerators: rows.map((row) => {
    const parts = row.split(',').map((part) => part.trim());
    const [index, uuid, name, total, free, driver] = parts;
    ensure(parts.length === 6 && number(index) !== undefined && number(total) !== undefined && name,
      'unreadable-output', 'nvidia-smi');
    return { index: number(index), stableId: hashed('gpu-uuid', uuid), model: clean(name),
      vendor: 'NVIDIA', kind: 'gpu', memoryType: 'dedicated', totalBytes: number(total) * MiB,
      ...(number(free) === undefined ? {} : { availableBytes: number(free) * MiB }), driver: clean(driver) };
  }) };
}

// The two parsers below follow the documented JSON layout but were never run on such hardware.
export function parseRocmSmi(text) {
  const data = JSON.parse(text);
  const pick = (record, pattern) => Object.entries(record).find(([key]) => pattern.test(key))?.[1];
  const driver = clean(pick(data.system ?? {}, /driver version/i));
  return { accelerators: Object.entries(data).filter(([key]) => /^card\d+$/.test(key)).map(([key, card]) => {
    const total = number(pick(card, /vram total memory/i));
    const used = number(pick(card, /vram total used/i));
    const unique = pick(card, /unique id/i);
    return { index: Number(key.slice(4)), vendor: 'AMD', kind: 'gpu', driver,
      model: clean(pick(card, /card series|card model|product name/i)) ?? 'AMD GPU',
      ...(unique ? { stableId: hashed('amd', String(unique)) } : {}),
      ...(total === undefined ? {} : { totalBytes: total }),
      ...(total === undefined || used === undefined || used > total ? {} : { availableBytes: total - used }) };
  }) };
}

export function parseXpuSmi(text) {
  const list = JSON.parse(text).device_list;
  ensure(Array.isArray(list), 'unreadable-output', 'xpu-smi');
  return { accelerators: list.map((d) => ({
    index: number(d.device_id), vendor: 'Intel', kind: 'gpu',
    model: clean(d.device_name) ?? 'Intel GPU',
    ...(d.uuid ? { stableId: hashed('intel', d.uuid) } : {}),
  })) };
}

const parsers = { 'windows-cim': parseWindowsCim, 'nvidia-smi': parseNvidiaSmi,
  'rocm-smi': parseRocmSmi, 'xpu-smi': parseXpuSmi };

export function commandProvider(id, { run = runCommand, ...options } = {}) {
  ensure(Object.hasOwn(parsers, id), 'command-not-allowed', String(id));
  return { id, level: 'detected', collect: async () => parsers[id](await run(id, options)) };
}

export function parseProc(cpuinfo, meminfo) {
  const field = (name) => {
    const found = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(meminfo);
    return found ? Number(found[1]) * 1024 : undefined;
  };
  const blocks = cpuinfo.split(/\n\s*\n/).filter((b) => /^processor\s*:/m.test(b));
  const read = (block, name) => new RegExp(`^${name}\\s*:\\s*(.+)$`, 'm').exec(block)?.[1].trim();
  const cores = new Set(blocks.map((b) => read(b, 'core id') === undefined ? null
    : `${read(b, 'physical id')}/${read(b, 'core id')}`));
  const known = /^(sse4_2|avx|avx2|fma|f16c|avx512\w*|amx_\w+|asimd|sve)$/;
  return {
    cpu: { vendor: clean(read(blocks[0] ?? '', 'vendor_id')),
      physicalCores: cores.has(null) || !cores.size ? undefined : cores.size,
      features: (read(blocks[0] ?? '', '(?:flags|Features)') ?? '').split(/\s+/).filter((f) => known.test(f)) },
    memory: { totalBytes: field('MemTotal'), availableBytes: field('MemAvailable'),
      virtualTotalBytes: field('SwapTotal') === undefined ? undefined : field('MemTotal') + field('SwapTotal'),
      virtualAvailableBytes: field('SwapFree') === undefined ? undefined : field('MemAvailable') + field('SwapFree') },
  };
}

export function linuxProvider({ read = (path) => readFile(path, 'utf8') } = {}) {
  return { id: 'linux-proc', level: 'detected', collect: async () =>
    parseProc(await read('/proc/cpuinfo'), await read('/proc/meminfo')) };
}

/**
 * Reuses the existing `engineRegistry().status()`: its PyTorch probe ran a real operation on each
 * listed device, in float32. That is the only thing reported as verified.
 */
export function engineStatusProvider(status) {
  return { id: 'ufd-engine-status', level: 'verified', async collect() {
    const { engines, hardware } = await status();
    const version = (id) => engines.find((e) => e.id === id && e.installed)?.version;
    const runtime = engines.find((e) => e.needsWeights && e.runtime)?.runtime;
    return {
      // Only the devices below were exercised; the rest is merely detected.
      level: 'detected',
      software: { torch: clean(version('pytorch') ?? runtime?.torch), python: clean(runtime?.python),
        transformers: clean(version('transformers')), peft: clean(version('peft')),
        cudaRuntime: clean(runtime?.cudaRuntime) },
      accelerators: (runtime?.devices ?? []).filter((d) => d.id.startsWith('cuda:')).map((d) => ({
        level: 'verified', index: Number(d.id.slice(5)), model: clean(d.name), vendor: 'NVIDIA', kind: 'gpu',
        totalBytes: d.bytes, runtimes: ['cuda'], precisions: ['fp32'] })),
      cpu: { model: clean(hardware?.cpu) },
    };
  } };
}

/** Inventory returned by the SSH compute agent: untrusted, strictly checked, only "declared". */
export function fromRemoteInventory(raw) {
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.memory === 'object' &&
    (raw.gpu === null || Array.isArray(raw.gpu)) && (raw.gpu?.length ?? 0) <= 64, 'invalid-inventory', 'remote');
  const observation = validateObservation({
    cpu: { model: raw.cpu, logicalCores: raw.threads },
    memory: { totalBytes: raw.memory?.totalBytes, availableBytes: raw.memory?.freeBytes },
    storage: { availableBytes: raw.storage?.freeBytes },
    software: { node: raw.node },
    accelerators: (raw.gpu ?? []).map((g) => ({ index: Number(g.id), model: g.name, kind: 'gpu',
      vendor: 'NVIDIA', memoryType: 'dedicated', totalBytes: g.vramBytes, availableBytes: g.freeVramBytes })),
  });
  return mergeInventory([{ source: 'remote-compute', level: 'declared', observation }]);
}

export function defaultProviders({ storagePath, platform = process.platform, engineStatus } = {}) {
  return [
    nodeProvider({ storagePath }),
    ...(platform === 'win32' ? [commandProvider('windows-cim')] : []),
    ...(platform === 'linux' ? [linuxProvider()] : []),
    commandProvider('nvidia-smi'), commandProvider('rocm-smi'), commandProvider('xpu-smi'),
    ...(engineStatus ? [engineStatusProvider(engineStatus)] : []),
  ];
}

/** Runs every provider; one failure or timeout never loses the others. */
export async function discover(providers, { timeoutMs = 30_000 } = {}) {
  const outcomes = await Promise.all(providers.map(async ({ id, level, collect }) => {
    let timer;
    try {
      const observation = await Promise.race([
        Promise.resolve().then(collect),
        new Promise((_, reject) => { timer = setTimeout(reject, timeoutMs, { code: 'timeout' }); }),
      ]);
      // Drop undefined values, then validate each source on its own.
      const plain = JSON.parse(JSON.stringify(observation));
      validateObservation(plain);
      return { source: id, level, status: 'ok', observation: plain };
    } catch (error) {
      // Only a code is kept: error messages can contain paths or user names.
      const status = error?.code === 'tool-unavailable' ? 'unavailable'
        : error?.code === 'timeout' || error?.killed ? 'timeout' : 'failed';
      return { source: id, level, status };
    } finally {
      clearTimeout(timer);
    }
  }));
  const inventory = mergeInventory(outcomes.filter((o) => o.status === 'ok'));
  return { ...inventory, providers: outcomes.map(({ source, status }) => ({ source, status })) };
}
