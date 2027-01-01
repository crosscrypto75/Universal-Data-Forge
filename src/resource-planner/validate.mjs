// Every observation, local or remote, goes through this allow-list before it is used.
export class PlannerError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'PlannerError';
    this.code = code;
  }
}
export function ensure(condition, code, detail) {
  if (!condition) throw new PlannerError(code, detail);
}
export const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const LEVELS = Object.freeze(['declared', 'detected', 'verified']);
export const PRECISIONS = Object.freeze(['fp32', 'fp16', 'bf16', 'int8', 'int4']);
export const RUNTIMES = Object.freeze(['cpu', 'cuda', 'rocm', 'oneapi', 'metal', 'directml', 'openvino', 'xla']);
const MAX_BYTES = 2 ** 50;

const label = (v, w) => {
  // No control characters or backslashes: names are only ever displayed and compared.
  ensure(typeof v === 'string' && v.length <= 120 && /^[\p{L}\p{N} ._()[\]+\-,/@#:%&']+$/u.test(v),
    'invalid-inventory', w);
  return v.trim();
};
const integer = (max) => (v, w) => {
  ensure(Number.isSafeInteger(v) && v >= 0 && v <= max, 'invalid-inventory', w);
  return v;
};
const bytes = integer(MAX_BYTES);
const count = integer(4096);
const oneOf = (list) => (v, w) => {
  ensure(list.includes(v), 'invalid-inventory', w);
  return v;
};
const flag = oneOf([true, false]);
const listOf = (each, max = 64) => (v, w) => {
  ensure(Array.isArray(v) && v.length <= max, 'invalid-inventory', w);
  return v.map((item) => each(item, w));
};
const object = (fields, required = []) => (v, w) => {
  ensure(v && typeof v === 'object' && !Array.isArray(v), 'invalid-inventory', w);
  const result = {};
  for (const [key, item] of Object.entries(v)) {
    ensure(Object.hasOwn(fields, key), 'invalid-inventory', `${w}.${key}`);
    if (item !== undefined && item !== null && item !== '') result[key] = fields[key](item, `${w}.${key}`);
  }
  for (const key of required) ensure(key in result, 'invalid-inventory', `${w}.${key}`);
  return result;
};

const observation = object({
  level: oneOf(LEVELS),
  host: object({ platform: label, arch: label }),
  cpu: object({ vendor: label, model: label, architecture: label, physicalCores: count,
    logicalCores: count, features: listOf(label, 256) }),
  memory: object({ totalBytes: bytes, availableBytes: bytes, reservedBytes: bytes,
    virtualTotalBytes: bytes, virtualAvailableBytes: bytes, unified: flag, poolId: label }),
  accelerators: listOf(object({
    level: oneOf(LEVELS), stableId: label, index: count, kind: oneOf(['gpu', 'npu', 'tpu', 'other']),
    vendor: label, model: label, poolId: label, memoryType: oneOf(['dedicated', 'shared', 'unified']),
    totalBytes: bytes, availableBytes: bytes, reportedBytes: bytes, driver: label,
    runtimes: listOf(oneOf(RUNTIMES)), precisions: listOf(oneOf(PRECISIONS)),
  }, ['model'])),
  links: listOf(object({ from: label, to: label, type: label, bandwidthBytesPerSecond: bytes },
    ['from', 'to']), 256),
  storage: object({ totalBytes: bytes, availableBytes: bytes }),
  software: object({ node: label, python: label, torch: label, transformers: label, peft: label,
    bitsandbytes: label, cudaRuntime: label }),
});

export const validateObservation = (value) => observation(value, 'observation');
