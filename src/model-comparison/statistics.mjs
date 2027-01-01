// Descriptive statistics and deliberately cautious interval estimates.
import { compare } from './errors.mjs';

// Two-sided 95% Student t quantiles. Between entries the smaller df is used (wider interval).
const table = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179,
  2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056,
  2.052, 2.048, 2.045, 2.042];
export function tQuantile(df) {
  if (df < 1) return null;
  if (df < 31) return table[Math.floor(df) - 1];
  return df < 40 ? 2.042 : df < 60 ? 2.021 : df < 120 ? 2.0 : 1.98;
}

const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
function variance(values) {
  const m = mean(values);
  return values.reduce((a, b) => a + (b - m) ** 2, 0) / (values.length - 1);
}
function percentile(sorted, p) {
  const h = (sorted.length - 1) * p;
  const low = Math.floor(h);
  return sorted[low] + (h - low) * ((sorted[low + 1] ?? sorted[low]) - sorted[low]);
}

export function describe(values) {
  if (!values.length) return null;
  const sorted = [...values].sort(compare);
  const n = sorted.length;
  const m = mean(sorted);
  const sd = n > 1 ? Math.sqrt(variance(sorted)) : null;
  const half = n > 1 ? tQuantile(n - 1) * sd / Math.sqrt(n) : null;
  return {
    n, mean: m, median: percentile(sorted, 0.5), sd, min: sorted[0], max: sorted[n - 1],
    p5: percentile(sorted, 0.05), p95: percentile(sorted, 0.95),
    meanInterval95: sd === null ? null : { method: 'student-t', lower: m - half, upper: m + half },
  };
}

export function wilson(proportion, n) {
  const z = 1.959963984540054;
  const z2 = z * z;
  const center = (proportion + z2 / (2 * n)) / (1 + z2 / n);
  const half = z * Math.sqrt(proportion * (1 - proportion) / n + z2 / (4 * n * n)) / (1 + z2 / n);
  return { method: 'wilson', samples: n, lower: Math.max(0, center - half),
    upper: Math.min(1, center + half) };
}

/** Welch interval for mean(a) - mean(b). Inputs are one value per independent seed. */
export function welch(a, b, minSeeds) {
  const difference = a.length && b.length ? mean(a) - mean(b) : null;
  const base = { difference, seeds: [a.length, b.length] };
  if (a.length < minSeeds || b.length < minSeeds)
    return { ...base, verdict: 'insufficient-data' };
  const va = variance(a) / a.length;
  const vb = variance(b) / b.length;
  // Identical values across seeds often mean the seed had no effect: nothing can be inferred.
  if (va + vb <= 1e-24) return { ...base, verdict: 'no-observed-variance' };
  const df = (va + vb) ** 2 / (va ** 2 / (a.length - 1) + vb ** 2 / (b.length - 1));
  const half = tQuantile(df) * Math.sqrt(va + vb);
  const interval = { method: 'welch-t', degreesOfFreedom: df,
    lower: difference - half, upper: difference + half };
  return { ...base, interval,
    verdict: interval.lower > 0 || interval.upper < 0 ? 'difference-supported' : 'not-established' };
}
