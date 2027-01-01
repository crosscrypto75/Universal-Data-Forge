# Handoff UH-UFD-008: model benchmark and comparison

Branch `mission/uh-ufd-008-model-benchmark`, from `44040cf`. New files only. Not pushed, merged or
rebased. Contract: [model-comparison-integration.md](model-comparison-integration.md).

## Audit of `44040cf`

The existing Benchmark Engine compares 2 to 8 completed blind evaluations of one protocol and locked
split (classification and text exact match), with per-class metrics, Wilson interval, timing
comparability and CSV/JSON export. It is not duplicated: its report is an input of this module.
Not covered before: external results, regression, validation-stage comparison, seed variability,
multi-criteria selection, Pareto front, overfitting indicators. No shared component had to change.

## Decisions

- Pure library: JSON in, JSON out. Existing UFD code is not imported by the module.
- Allow-list schema with flat settings, so per-example data has no field to travel in.
- Final test is descriptive; stage mislabelling of a known sealed digest is refused.
- No winner is emitted. Missing data excludes from ranking and is never imputed.
- Resource trade-offs across different or unknown hardware need an explicit flag.
- Nothing is persisted.

## Results

Windows 10, Node 24.14.0. Baseline before any change: 106 tests, 106 passed, 0 skipped.
Final: 125 tests, 125 passed, 0 skipped (106 existing + 19 new). The example `node demo/model-comparison-example.mjs` ran. Linux was not run;
the module uses no paths or processes.

The training adapter was tested on synthetic records shaped like UFD's, not on a live training run.
The blind adapter was tested on a report produced by the existing `comparisonReport` from synthetic
evaluations.

## Known limits

- Supplied values, stages, digests and hardware descriptions are trusted declarations.
- A sealed set relabelled under a different or omitted digest is not detected. Short free-text
  settings could still carry sensitive content.
- A human can still choose a model from a descriptive final-test report.
- No multiple-comparison correction, no paired test, no per-example test, no bootstrap. Seeds are
  assumed independent; few seeds give weak intervals.
- Min-max scores are relative to the compared set. The Pareto front ignores uncertainty.
- Indicator thresholds are arbitrary defaults.
- UFD does not record the processor, memory or energy of trainings: these stay unknown, and UFD
  training timings cannot be compared without the explicit hardware flag.
- Limits: 500 runs, 100 candidates, 5,000 pairwise comparisons, 5 MiB of JSON text. Object input
  skips the text size limit.

## For review

- Independent of UFD-005, 006 and 007. UFD-007 evaluation nodes could later feed this module.
- Check the adapter's validation-set digest (split, dataset version, classes) against the intended
  meaning of "same evaluation set".

## Corrections (CLAUDE-UFD-COR-001)

Commits `b3ba1db`, `c7291b3`. Dot findings B008-01, 02, 03 corrected; B008-04 and 05 arbitrations
applied. Contract changes are in `model-comparison-integration.md`; the sections above predate them.
Tests: `node --test` 134 passed, 0 failed. Regressions: `test/model-comparison-corrections.test.mjs`.

Third cycle (authorised exceptionally): commit `2759eeb`, `targetModules` read as a set.
Tests after it: 135 passed, 0 failed.

Residual limits:

- Open, introduced by the third cycle, found by its counter-review: a protocol that pins
  `targetModules` in `reproducibility.parameters` in the former form (`c_attn`, or names in another
  order) no longer matches; the candidate becomes `qualified` and is not ranked without
  `allowQualified`. The value to write is the sorted JSON array text. The UFD adapter itself sets no
  such parameter.
- Unseeded runs that differ on any protocol metric, including a timing, are not ranked.
- The final-test adapter has no base fingerprint, so it does not aggregate seeds.
- A selection refuses a hardware ceiling on a metric the protocol does not collect, while the
  descriptive report says `undetermined`.
