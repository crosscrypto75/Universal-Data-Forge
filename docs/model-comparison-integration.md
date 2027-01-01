# Model comparison: integration contract

Module `src/model-comparison/`, entry point `index.mjs`. Node built-ins only; it imports no other UFD
module, runs no model, reads no file and uses no network. Nothing in the application calls it.

## Call

`compareModels({ protocol, results, selection?, lockedEvaluationSets?, thresholds?, metricExtensions? })`
returns a deterministic report with `reportId`. `protocol` and `results` may be objects or JSON text.
Failures throw `ComparisonError` with `code`: `invalid-input`, `unknown-field`, `invalid-number`,
`invalid-metric`, `incompatible-unit`, `protected-content`, `protected-evaluation`,
`incompatible-classes`, `incompatible-sample-count`, `incomparable-hardware`, `invalid-selection`,
`duplicate-id`, `input-too-large`, `report-too-large`.

## Protocol

`schemaVersion: 1`, `id`, `version`, `taskType`, `stage` (`development`, `validation`,
`final-test`), `dataset {id, version}`, `evaluationSha256`, `metrics [{id, unit, required?}]`, and
optionally `conditions`, `hardware {maxRamBytes, maxVramBytes, maxModelBytes}`,
`reproducibility {minSeeds, parameters}`, `acceptance [{metric, min?, max?}]`.

## Result (one run)

`id`, `model {id, version, architecture?, framework?, quantization?, fineTuning?}`, `stage`,
`protocol {id, version, sha256?}`, `dataset`, `metrics {name: {value, unit, source?}}`, and
optionally `config`, `seed`, `evaluationSha256`, `conditions`, `hardware`, `sampleCount`,
`confusionMatrix {classes, cells, abstained?}` (rows are true classes) or
`classes [{name, support, correct}]`, `history [{epoch, training, validation}]`.

`config`, `conditions` and `hardware` are flat. Hardware is identified only if it has `machine`,
`cpu` or `gpu`.

## Rules

- A run with another stage, protocol, dataset, evaluation set or protocol condition is
  `incompatible`: listed with reasons, no values. Missing evaluation digest or condition makes it
  `qualified`; selection ignores qualified candidates unless `allowQualified`.
- Runs sharing model, configuration and hardware form a candidate; seeds are its repetitions.
- `final-test`: descriptive statistics and protocol acceptance only. No pairwise test, ranking,
  Pareto front or selection.
- `selection`: `{ criteria: [{metric, weight}], thresholds?, allowQualified?,
  allowDifferentHardware? }`. A candidate lacking a criterion in any run is excluded, not scored.
  `decision` is always `requires-human-choice`.

## Metrics

Built in: see `metrics.mjs` (classification, regression, timing, resources, size, cost, text,
vision, audio error rates). Units are never converted. `cost` takes its currency from the protocol.
Extend with `metricExtensions: { 'name': { unit, better, min?, max? } }`; `min` defaults to 0, use
`null` for signed metrics. Multimodal or task-specific scores use this extension.

Regression values and technical measurements are taken as supplied. Classification scores are
derived from class evidence when present, and a contradicting supplied value is dropped.

## Statistics

Mean, median, sample standard deviation, linear-interpolation p5 and p95; Student 95% interval of the
mean over runs; Wilson 95% interval for one run's accuracy; Welch 95% interval between two
candidates on per-seed means, needing `max(2, minSeeds)` seeds each (default 3). Verdicts:
`difference-supported`, `not-established`, `no-observed-variance`, `insufficient-data`,
`incomparable-hardware`.

## UFD adapters

- `fromUfdTrainingRuns(training.list())` gives `{ protocol, results }` at validation stage.
- `fromUfdBlindComparison(await benchmarks.compare(ids))` gives a descriptive final-test input.

## Obligations of the host

- Supply `lockedEvaluationSets` with the digests of all sealed test sets.
- Declare `stage` truthfully; the module cannot inspect the data behind a result.
- Do not feed final-test reports back into training configuration.
