# Handoff UH-UFD-007: model and artifact provenance

Branch `mission/uh-ufd-007-model-provenance`, from `5fea75f`. New files only. Not pushed, merged or
rebased. Contract: [provenance-integration.md](provenance-integration.md).

## Audit of `5fea75f`

Already present and reused, not rebuilt:

- training run records (configuration, seed, runtime, device, split, dataset version, status);
- SHA-256 and size of checkpoints and artifacts, checked on resume and before evaluation;
- pinned and verified vision weights; fingerprinted language bases;
- blind evaluation bound to the artifact digest, benchmark protocols with their own digests.

Missing: one lineage across these records, re-verification of a whole set of artifacts without
loading them, dataset impact, and a report separating declared, verified and unknown. No shared
component had to change.

## Decisions

- Separate library, JSON in and out; UFD records are translated by one adapter.
- One node list with typed references, so cycles and unknown parents are checked uniformly.
- Files are only hashed in 1 MiB chunks. No format is parsed, so nothing is deserialized.
- `verified` can only come from `verifyArtifacts` on the same graph.
- Reproducibility never follows from completeness. It needs an attestation, a different executor,
  the same experiment, distinct weight files, then identical digests or declared metrics within the
  stated tolerance. A failure is not overridden by a later success.
- Nothing is persisted: no registry was added.

## Results

Windows 10, Node 24.14.0. Baseline before any change: 104 tests, 104 passed, 0 skipped.
Final: 118 tests, 118 passed, 0 skipped (104 existing + 14 new). `node demo/provenance-example.mjs` ran. Linux and macOS were not tested, so
symlink handling was only exercised with a Windows junction.

The adapter was tested with a real CPU training run and blind evaluation. Its LoRA and vision
branches were tested with synthetic records only.

## Known limits

- Declared values (including metrics, licenses, commits) are not checked against reality. A results
  file is hashed, never read.
- Digests detect change relative to the manifest. The manifest is not signed: someone who can edit
  both files and manifest is not detected.
- Impact follows recorded relations only. `no-gap-detected` does not mean complete. Data omitted
  from a run or a dataset's parents cannot be found.
- A test or validation dataset used only by an evaluation lists that evaluation, not the model.
- File checks are not atomic against a concurrent writer; changes seen during hashing are reported.
- Secret detection is pattern based and can miss or over-reject.
- Limits: 5 MiB JSON text, 10,000 nodes, 50,000 references, 10,000 artifacts. Object input skips the
  text size limit.
- `executor` and dataset manifest digests are not recorded by UFD today, so UFD runs are
  `not-assessable`.

## For review

- `5fea75f` is behind `44040cf` (SSH training) on `mission/uh-ufd-003-web-ui`. The adapter reads
  `compute.providerId` and ignores `run.remote`; it was not run against that commit.
- UH-UFD-006 also lists models potentially affected by a deletion. Neither depends on the other;
  they should be reconciled at integration.
