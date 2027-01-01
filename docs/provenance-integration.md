# Model provenance: integration contract

Module: `src/provenance/` (entry point `index.mjs`). Node built-ins only, no dependency on other UFD
modules for graph and report computation. The host integration also provides a separate signing ledger and Training export.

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

## Authenticated Training export

Open a completed, cancelled, failed or interrupted run in Training and select **Signed provenance manifest**. The same export is available from `GET /api/training/runs/<id>/provenance`.
The envelope signs the report and graph, the recorded run receipt, the input binding, the reported code states and the current locked-manifest check. File verification rereads the published checkpoints and model artifacts. The locked-manifest check compares metadata commitments. Training itself verifies input bytes at use.

Training records the coordinator Git commit and dirty state when Git metadata is available. It always fingerprints the runtime source files (normalizing CRLF to LF). SSH jobs also record the worker-reported source fingerprint and any observed worker Git state. The worker refuses to start if its source fingerprint differs from the probed fingerprint. A retained remote attempt must match the previously observed fingerprint when reattached. The coordinating installation signs the receipt. The SSH operator remains in the trust boundary and can misreport the execution.

The export carries only train and validation commitments, aggregate rights references and locally observed artifact hashes. It does not read the answer key or export final-test filenames, input hashes or labels. The existing locked split identifier is opaque. The export carries no private key, credentials, external paths or full Git diffs.

## Ledger and trust storage

UFD signs canonical UTF-8 JSON with Ed25519. Object keys are ordered by UTF-16 code units, array order is preserved, and JSON strings and numbers use Node JSON serialization. The signature covers the format, pinned key identifier and complete body. A ledger event includes an installation identifier, sequence and previous envelope digest. The separately stored head pins the expected final sequence and envelope digest. A portable recipient must pin the public key through a trusted channel. A public key embedded in an export can help exchange it but is not an independent trust anchor.

The ledger lives under `<dataDir>/.ufd-provenance`. UFD creates a path-scoped private `.ufd-trust-*` directory next to the data root by default. To keep the trusted state on separate storage, configure the existing operator-controlled parent with `UFD_PROVENANCE_TRUST_DIR`. Unix key storage requires operator ownership and private permissions. Windows initialization restricts the new trust directory to the current operator's ACL, inherited by the local vault file. Ledger handles in the application process share one writer and one ACL initialization per vault. The first vault file is installed without replacement. Keep one application process per data directory. The local vault contains the private key and trusted head. Back it up separately with restricted access. Restoring the ledger and trusted state together from an old backup cannot reveal the rollback without a separately retained newer head. A compromised signing account can issue new signatures.

Writes use staged files and an atomic trusted-head update. After an interrupted write UFD completes a pending publication only when the bytes match the head already recorded in the protected vault. A missing or different committed entry fails verification. Critical signing operations reread every committed entry and match its current authenticated digest before issuing an attestation or authorizing dispatch. Intermediate progress can use the authenticated in-process cache and is fully checked before use as a receipt. Existing training runs without receipts keep their original records and appear with a null receipt in the export. A first use pins existing 006 rights as a historical baseline after checking the legacy hash chain. Subsequent rights statements and decision entries are authoritative in the signed ledger. This baseline cannot authenticate changes that predate its first pin.

## Interface reserved for UH-UFD-004

The training input binding is versioned independently of the ledger. In V1 it records `kind: locked-split`, the opaque split identifier and dataset version, and ordered commitments for train and validation. Each commitment covers stable item identities, content fingerprints, type, format, byte count and reviewed annotation snapshot. The top-level binding fingerprint commits to these selectors and counts. UFD compares it before resume and reports changes when exporting a past run.

An immutable Dataset Engine version can later provide the stable version ID, manifest fingerprint and equivalent ordered partition commitments through the same binding boundary. A new binding kind or schema version is required when identity or canonical fields change. Existing receipts remain tied to their original binding. Test membership and references stay under Blind Evaluation. This interface does not implement version creation, migration or snapshot management.
