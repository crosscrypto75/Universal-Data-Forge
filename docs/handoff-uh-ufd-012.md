# Handoff UH-UFD-012

Branch `mission/uh-ufd-012-model-registry-lifecycle`, worktree `ufd-worktrees/ufd-012`, based on
`04db967`: the last Codex commit, clean, and independent of the unintegrated missions 008 to 011. Not
pushed, merged or rebased. Read [model-registry-integration.md](model-registry-integration.md) first.

## Verified

Windows 10, Node 24.14.0. Linux **not** tested (WSL Ubuntu has no Node).

| Kind | File |
| --- | --- |
| Unit and failure: real files, simulated authority, provenance, rights, results | `test/model-registry.test.mjs` (31) |
| Real: Training Manager model, signed export, ledger, publication check, UFD-006 | `test/model-registry-ufd.test.mjs` (3) |
| Contracts with UFD-008 to 011, opt-in | `test/model-registry-contracts.test.mjs` (3) |

In the real test the model-level rights answer, the benchmark result and the approver are simulated.
No other real local model was used: none was designated for this mission.

Baseline: 159 tests, 156 pass, 3 skipped. After: 196 tests, 190 pass, 6 skipped (the 3 SSH tests and
the 3 contracts, which pass with `UFD_SIBLINGS=<worktrees> node --test test/model-registry-contracts.test.mjs`).

Demonstration: `node demo/model-registry-lifecycle.mjs`.

## Reserved for Codex

1. Settle the two arbitrations of the integration document.
2. Build the host: `authority` with real identities, `isPerson` included; `fileStore`; the server's own
   ledger instance for `ledgerAnchor`; routes and UI.
3. A provenance `fetch` that stores or regenerates signed exports for `provenanceRef`.
4. A `benchmarks` port over stored UFD-008 results, binding each to the weight digest it measured.
5. A data-rights source over `datasetRights` for `train`, `redistribute` and `commercial`.
6. Register finished runs with `fromTrainingRun` (and `fromCampaign` once UFD-011 is in).
7. One lock and atomic-write helper shared with UFD-011: `store.mjs` repeats its logic.

## Found in UFD-011 while doing this work

`src/experiment-orchestrator/store.mjs` (branch of UH-UFD-011) refuses to read a file over 64 MiB but
does not refuse to write one, so a very large store would become unreadable. Not fixed: that branch is
delivered and outside this mission. The fix is the size check before writing done in this module's store.

## Review suggestions

- `gate`, `repoint`, `unchanged`: any way to promote without all checks.
- `standing` and `move`: any approval that revives or transfers.
- `consistent`: tampering that still loads.
- `ufdProvenance.check`: what `verified` leaves out (report anomalies, `currentDataset`).
- `ledgerAnchor`: growth of the ledger and cost of full verification.
