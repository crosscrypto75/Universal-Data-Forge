// Search spaces: typed parameters, conditions, forbidden combinations, and deterministic sampling.
import { createHash } from 'node:crypto';
import {
  canonical, ensure, finite, LIMITS, listOf, natural, object, oneOf, token,
} from './core.mjs';

const between = (low, high, integer = false) => (v) =>
  typeof v === 'number' && v >= low && v <= high && (!integer || Number.isInteger(v));
const among = (...values) => (v) => values.includes(v);
// Sanity bounds for well-known names. Other names are allowed and only type-checked.
const known = {
  learningRate: between(1e-10, 10), batchSize: between(1, 65_536, true), epochs: between(1, 10_000, true),
  weightDecay: between(0, 10), dropout: between(0, 0.99), imageSize: between(1, 8192, true),
  contextLength: between(1, 10_000_000, true), gradientAccumulation: between(1, 1024, true),
  loraRank: between(1, 1024, true), loraAlpha: between(1, 4096), quantizationBits: among(4, 8),
  precision: among('fp32', 'fp16', 'bf16'), method: among('full', 'head', 'lora', 'qlora'),
};

const scalar = (v, where) => {
  if (typeof v === 'boolean') return v;
  return typeof v === 'string' ? token(v, where) : finite(v, where);
};
const condition = object({ parameter: token, equals: scalar, in: listOf(scalar), above: finite, below: finite },
  ['parameter']);
const definition = object({
  type: oneOf(['int', 'float', 'bool', 'category']),
  values: listOf(scalar, LIMITS.values, 1),
  range: object({ min: finite, max: finite, scale: oneOf(['linear', 'log']), steps: natural }, ['min', 'max']),
  when: condition,
}, ['type']);

const holds = (rule, config) => {
  if (!Object.hasOwn(config, rule.parameter)) return false;
  const value = config[rule.parameter];
  return (rule.equals === undefined || value === rule.equals) &&
    (rule.in === undefined || rule.in.includes(value)) &&
    (rule.above === undefined || value > rule.above) &&
    (rule.below === undefined || value < rule.below);
};

function checkValue(name, spec, value) {
  const typed = { int: Number.isSafeInteger, float: Number.isFinite,
    bool: (v) => typeof v === 'boolean', category: (v) => typeof v === 'string' }[spec.type];
  ensure(typed(value) && (!Object.hasOwn(known, name) || known[name](value)), 'invalid-value', name);
}

// Rounding keeps generated decimals identical and readable.
const tidy = (spec, v) => (spec.type === 'int' ? Math.round(v) : Number(v.toPrecision(12)));
const at = (spec, fraction) => {
  const { min, max, scale = 'linear' } = spec.range;
  return tidy(spec, scale === 'log'
    ? Math.exp(Math.log(min) + fraction * (Math.log(max) - Math.log(min)))
    : min + fraction * (max - min));
};

export function loadSpace(parameters, forbidden = []) {
  ensure(parameters && typeof parameters === 'object' && !Array.isArray(parameters), 'invalid-input', 'space');
  const entries = Object.entries(parameters);
  ensure(entries.length && entries.length <= LIMITS.parameters, 'too-large', 'space');
  const specs = new Map();
  for (const [name, raw] of entries) {
    ensure(/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) && !['constructor', 'prototype'].includes(name),
      'invalid-input', 'parameter name');
    const spec = definition(raw, name);
    ensure(Boolean(spec.values) !== Boolean(spec.range) || spec.type === 'bool', 'invalid-input',
      `${name}: give values or a range`);
    if (spec.type === 'bool') spec.values ??= [false, true];
    if (spec.range) {
      const { min, max, scale, steps } = spec.range;
      ensure(['int', 'float'].includes(spec.type) && min <= max && (scale !== 'log' || min > 0) &&
        (steps === undefined || (steps >= 2 && steps <= LIMITS.values)), 'invalid-input', `${name}.range`);
      checkValue(name, spec, min);
      checkValue(name, spec, max);
    } else {
      spec.values.forEach((v) => checkValue(name, spec, v));
      ensure(new Set(spec.values).size === spec.values.length, 'invalid-input', `${name}: repeated value`);
    }
    specs.set(name, spec);
  }
  // A condition may only depend on a parameter ordered before it: this also rejects cycles.
  const order = [];
  const visit = (name, seen) => {
    if (order.includes(name)) return;
    ensure(!seen.has(name), 'invalid-input', `${name}: circular condition`);
    seen.add(name);
    const parent = specs.get(name).when?.parameter;
    if (parent !== undefined) {
      ensure(specs.has(parent), 'invalid-input', `${name}: unknown condition parameter`);
      visit(parent, seen);
    }
    order.push(name);
  };
  for (const name of [...specs.keys()].sort()) visit(name, new Set());

  const rules = listOf((rule, w) => listOf(condition, 8, 1)(rule, w), LIMITS.rules)(forbidden, 'forbidden');
  for (const rule of rules.flat()) ensure(specs.has(rule.parameter), 'invalid-input', 'forbidden parameter');
  const active = (name, config) => !specs.get(name).when || holds(specs.get(name).when, config);

  function violation(config) {
    if (config.method === 'qlora' && specs.has('quantizationBits') && config.quantizationBits === undefined)
      return 'qlora-needs-quantizationBits';
    const index = rules.findIndex((rule) => rule.every((part) => holds(part, config)));
    return index < 0 ? null : `forbidden-combination-${index}`;
  }

  /** Validates a configuration from any origin, including suggestions from a model or an agent. */
  function check(config) {
    ensure(config && typeof config === 'object' && !Array.isArray(config), 'invalid-configuration');
    for (const name of Object.keys(config)) ensure(specs.has(name), 'invalid-configuration', 'unknown parameter');
    const result = {};
    for (const name of order) {
      const spec = specs.get(name);
      if (!active(name, result)) {
        ensure(config[name] === undefined, 'invalid-configuration', `${name} is inactive here`);
        continue;
      }
      ensure(config[name] !== undefined, 'invalid-configuration', `${name} is missing`);
      checkValue(name, spec, config[name]);
      ensure(spec.range ? config[name] >= spec.range.min && config[name] <= spec.range.max
        : spec.values.includes(config[name]), 'invalid-configuration', `${name} is outside the space`);
      result[name] = config[name];
    }
    const broken = violation(result);
    ensure(!broken, 'invalid-configuration', broken);
    return result;
  }

  function gridValues(name) {
    const spec = specs.get(name);
    if (spec.values) return spec.values;
    ensure(spec.range.steps, 'invalid-input', `${name}: a grid needs range.steps`);
    return [...new Set(Array.from({ length: spec.range.steps }, (_, i) => at(spec, i / (spec.range.steps - 1))))];
  }

  function grid() {
    const size = order.reduce((product, name) => product * gridValues(name).length, 1);
    ensure(size <= LIMITS.combinations, 'search-space-too-large', `${size} combinations`);
    let partial = [{}];
    for (const name of order)
      partial = partial.flatMap((config) => (active(name, config)
        ? gridValues(name).map((value) => ({ ...config, [name]: value })) : [config]));
    const seen = new Map(partial.map((c) => [canonical(c), c]));
    return [...seen.values()].filter((c) => !violation(c));
  }

  function random(count, seed) {
    let counter = 0;
    const next = () => createHash('sha256').update(`${seed}:${counter++}`).digest().readUInt32BE(0) / 2 ** 32;
    const found = new Map();
    for (let attempt = 0; found.size < count && attempt < count * 50; attempt++) {
      const config = {};
      for (const name of order) {
        const spec = specs.get(name);
        if (!active(name, config)) continue;
        const draw = next();
        if (spec.values) config[name] = spec.values[Math.floor(draw * spec.values.length)];
        else if (spec.type === 'int' && spec.range.scale !== 'log')
          config[name] = spec.range.min + Math.floor(draw * (spec.range.max - spec.range.min + 1));
        else config[name] = at(spec, draw);
      }
      if (!violation(config)) found.set(canonical(config), config);
    }
    return [...found.values()];
  }

  return { order, check, grid, random, gridValues };
}
