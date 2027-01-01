# Model comparison: integration contract

Module `src/model-comparison/`, entry point `index.mjs`. Node built-ins only; it imports no other UFD
module, runs no model, reads no file and uses no network. The Benchmark Engine supplies the application-facing inputs.

## Call

`compareModels({ protocol, results, selection?, lockedEvaluationSets?, thresholds?, metricExtensions? })`
returns a deterministic report with `reportId`. `protocol` and `results` may be objects or JSON text.
Failures throw `ComparisonError` with `code`: `invalid-input`, `unknown-field`, `invalid-number`,
`invalid-metric`, `invalid-criterion`, `incompatible-unit`, `protected-content`, `protected-evaluation`,
`incompatible-classes`, `incompatible-sample-count`, `incomparable-hardware`, `invalid-selection`,
`duplicate-id`, `input-too-large`, `report-too-large`.

## Protocol

`schemaVersion: 1`, `id`, `version`, `taskType`, `stage` (`development`, `validation`,
`final-test`), `dataset {id, version}`, `evaluationSha256`, `metrics [{id, unit, required?}]`, and
optionally `conditions`, `hardware {maxRamBytes, maxVramBytes, maxModelBytes}`,
`reproducibility {minSeeds, parameters}`, `acceptance [{metric, min?, max?}]`. Every criterion needs `min` or `max`, inside the metric's limits,
with `min <= max`; otherwise `invalid-criterion` (`invalid-selection` for a selection threshold),
whether or not a selection is requested. A negative hardware ceiling is `invalid-criterion`; a ceiling
on a metric the protocol does not collect is `undetermined` in `hardwareCompatibility`, and a selection
refuses it (`invalid-selection`).

## Result (one run)

`id`, `model {id, version, architecture?, framework?, quantization?, fineTuning?, baseSha256?, baseRevision?}`, `stage`,
`protocol {id, version, sha256?}`, `dataset`, `metrics {name: {value, unit, source?}}`, and
optionally `artifactSha256`, `config`, `seed`, `evaluationSha256`, `conditions`, `hardware`, `sampleCount`,
`confusionMatrix {classes, cells, abstained?}` (rows are true classes) or
`classes [{name, support, correct}]`, `history [{epoch, training, validation}]`.

`config`, `conditions` and `hardware` are flat. Hardware is identified only if it has `machine`,
`cpu` or `gpu`.

## Rules

- A run with another stage, protocol, dataset, evaluation set or protocol condition is
  `incompatible`: listed with reasons, no values. Missing evaluation digest or condition makes it
  `qualified`; selection ignores qualified candidates unless `allowQualified`.
- Runs sharing model, configuration, hardware and conditions form a candidate; seeds are its repetitions. `baseSha256` (starting
  weights) is part of the identity; `artifactSha256` differs by seed, so it is only traced in
  `candidates[].artifacts`. A result with `fineTuning` but no `baseSha256` is `qualified`
  (`unknown-base-model`) and never pooled with another.
- Every seed weighs the same: repeats of a seed are averaged first, and `statistics` (ranking,
  Pareto, interval, instability) is computed over seeds. `runStatistics` covers every run, and limits
  (acceptance, thresholds, ceilings) still judge the worst run. A run without a seed adds no observation
  beside seeded runs, and unseeded runs alone count as one. A candidate that mixes both, or whose
  unseeded runs disagree, is not ranked (`undocumentedSeeds`). Means are compared at 12 significant
  digits.
- `final-test`: descriptive statistics, protocol acceptance and hardware compatibility only. No pairwise test, ranking,
  Pareto front or selection.
- `selection`: `{ criteria: [{metric, weight}], thresholds?, allowQualified?,
  allowIncomplete?, allowDifferentHardware? }`. A candidate lacking a criterion in any run is excluded,
  not scored. So is one lacking a `required` metric, unless `allowIncomplete`; that ranking is then
  `exploratory: true` and cannot support a promotion.
  `decision` is always `requires-human-choice`.

## Acceptance, hardware compatibility, promotion

Three separate report fields, all independent of `selection`:

- `acceptance` (scientific quality, from `protocol.acceptance`): `met`, `not-met`, `undetermined`.
  A missing required metric makes it `undetermined`, never `met`.
- `hardwareCompatibility` (from `protocol.hardware`): `compatible`, `incompatible`, `undetermined`.
  `null` when the protocol sets no ceiling.
- `promotion`: `[{id, blocked, blockers}]`. Blockers: `no-acceptance-criteria`, `acceptance-*`,
  `hardware-*`, `required-metric-missing`, `qualified-results`, `undocumented-seed`, `too-few-seeds`.
  A consumer must not promote a blocked candidate. Not blocked is not a promotion decision.
  `null` at `final-test`: sealed values never decide a promotion.

## Metrics

Built in: see `metrics.mjs` (classification, regression, timing, resources, size, cost, text,
vision, audio error rates). Units are never converted. `cost` takes its currency from the protocol.
Extend with `metricExtensions: { 'name': { unit, better, min?, max? } }`; `min` defaults to 0, use
`null` for signed metrics. Multimodal or task-specific scores use this extension.

Regression values and technical measurements are taken as supplied. Classification scores are
derived from class evidence when present, and a contradicting supplied value is dropped.

## Statistics

Mean, median, sample standard deviation, linear-interpolation p5 and p95; Student 95% interval of the
mean over seeds; Wilson 95% interval for one run's accuracy; Welch 95% interval between two
candidates on per-seed means, needing `max(2, minSeeds)` seeds each (default 3). Verdicts:
`difference-supported`, `not-established`, `no-observed-variance`, `insufficient-data`,
`incomparable-hardware`.

## UFD adapters

- `fromUfdTrainingRuns(training.list())` gives `{ protocol, results }` at validation stage. It carries
  `run.base.sha256` (or `run.pretrained.sha256`) as `baseSha256` and `run.artifact.sha256` as
  `artifactSha256`. `targetModules` is read as a set (sorted, without repeats; a digest when too long), and its
  value in `config` is a JSON array text such as `["c_attn"]`. Both recipe configurations and protocol reproducibility parameters use `ufd-recipe-parameters/v1`. A legacy plain module identifier such as `c_attn` matches the explicit singleton. Raw comma-delimited strings and expressions are refused as ambiguous. An explicit array may contain a module name with a comma. Immutable original run data remains unchanged.
- `fromUfdBlindComparison(await benchmarks.compare(ids))` gives a descriptive final-test input.

## Obligations of the host

- Supply `lockedEvaluationSets` with the digests of all sealed test sets.
- Declare `stage` truthfully; the module cannot inspect the data behind a result.
- Do not feed final-test reports back into training configuration.

## Benchmark Engine wiring

The Comparison view loads completed signed training runs and creates exploratory comparisons on their matching validation partition. The application checks training receipts, artifact bytes and the current locked validation binding. The request selects existing run IDs, scientific criteria and optional hardware ceilings. Saved reports are signed and can be reopened after restart. Legacy benchmark results retain their existing JSON/CSV and comparison routes. Older training runs without authenticated receipts are not eligible for a new signed recipe report.

A separate descriptive action reads aggregates from completed Blind Evaluation records. It confirms the locked split, version and reference fingerprint from the server-side vault. It rejects selection criteria supplied for final-test results. Neither action can start training, change recipes or promote models. Existing UFD-006 checks still govern execution and blind evaluation.
