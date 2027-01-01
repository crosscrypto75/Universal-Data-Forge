# Model provenance: integration contract

Module: `src/provenance/` (entry point `index.mjs`). Node built-ins only, no dependency on other UFD
modules, no network, no writes. Nothing in the application calls it yet.

## API

| Function | Input | Result |
| --- | --- | --- |
| `loadProvenance(input)` | object, JSON string or Buffer | frozen graph with `nodes`, `digest`; throws `ProvenanceError` |
| `verifyArtifacts(graph, { roots, signal, onChunk })` | `roots`: name to directory, chosen by the host | per-artifact `intact`, `altered`, `missing`, `refused` or `unverifiable` |
| `lineageIssues(graph)` | graph | sorted `{ code, nodeId, ref? }` |
| `datasetImpact(graph, datasetIds)` | dataset node ids | affected models and evaluations, `cannotRuleOut`, `completeness` |
| `provenanceReport(graph, { verification, attestations })` | | deterministic report with `reportId` |
| `manifestFromUfd({ runs, evaluations })` | `training.list()` and `evaluation.list()` records | manifest object |

Error codes: `invalid-manifest`, `unknown-field`, `unsafe-path`, `invalid-digest`,
`secret-in-metadata`, `duplicate-id`, `cycle`, `graph-too-large`, `manifest-too-large`,
`untrusted-verification`.

## Manifest

`{ "schemaVersion": 1, "nodes": [...] }`. Every node has `id` and `type`, and may have `name`,
`version`, `parents`, `artifacts: [{ root, path, sha256, size, role }]`.

| `type` | Other fields |
| --- | --- |
| `pretrained`, `model`, `adapter`, `quantized`, `checkpoint`, `export` | `architecture`, `license`, `origin`, `producedBy`, `authorizationRefs` |
| `dataset` | `manifestSha256`, `splits: [{ id, sha256 }]`, `transformations`, `authorizationRefs` |
| `run` | `framework`, `hyperparameters`, `seeds`, `environment`, `hardware`, `code: { commit, dirty }`, `startedAt`, `finishedAt`, `status`, `executor`, `datasets: [{ id, splitId, partition }]` |
| `evaluation` | `model`, `modelSha256`, `dataset`, `splitId`, `partition`, `protocol: { id, version }`, `metrics`, `conditions`, `limitations` |

`parents` of a run are its input models. An absent or `null` field means unknown. Use role
`weights` for weight files (needed to compare reproductions) and `manifest` for a dataset manifest
file.

## Reading a report

- `facts[].status` is `verified` only for file bytes checked in this report (artifacts and a
  matching dataset manifest). Every other present value is `declared`; absent ones are `unknown`.
- Per model: `integrity.artifacts`, `integrity.dependencies`, `documentation` (with the missing
  fields), `lineage`, `environment`, `evaluation`, `reproducibility`.
- `reproducibility.status`: `not-assessable`, `documented-not-reproduced`,
  `reproduction-confirmed`, `reproduction-failed`.

## Obligations of the host

- Choose `roots` itself. Never take them from a manifest or a request.
- Supply `attestations` (`{ original, reproduction, attestedBy, tolerance? }`) only from a trusted
  source. The module checks consistency, not that the executions were really independent.
- Treat `authorizationRefs` as opaque references. They are not checked here.
- Apply access control: a report lists names, paths relative to roots and training settings.

## UFD wiring (not done, needs changes to existing files)

Roots: `training` = `<dataDir>/.ufd-training`, `weights` = `<dataDir>/.ufd-vision-weights`,
`bases` = `<dataDir>/.ufd-language-bases` or `UFD_LANGUAGE_MODELS_DIR`. A read-only route could call
`manifestFromUfd`, `verifyArtifacts` and `provenanceReport`. Note that `training.list()` rewrites
runs that were interrupted; call it from the server's own service instance.

To reach `documented` for UFD runs, training would have to record: code commit and dirty state,
dataset manifest SHA-256, framework version, executor identity; evaluation would have to record a
protocol version, limitations and a results file.
