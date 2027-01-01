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

## COR-003 corrections (2027-01-02)

Starting commit `1e2c61758a5d9925a382d4a83c3cc73e23b2e485`. Two correction cycles, both used: `5f14bef`
(DOT-UFD-001 D-012-01 to 03, unreadable evidence, unknown machines, unwritten revocation) and `c646905`
(first review). Evidence: `ufd-worktrees/cor-003/reproducers`. Authority, benchmarks, provenance and rights
are simulated in the regression tests.

### Open, from the counter-review of `c646905`; not corrected, arbitration required

- **Medium, introduced by `c646905`:** a result with no valid `artifactSha256` (missing, or upper case) is
  now `evidence-unavailable`. It cannot be detached, so the revision never qualifies again, and an approved
  one stops resolving. UFD-008 results carry no file digest: **the host must bind them before attaching.**
- **Medium, introduced by `c646905`:** if an older `anchor.record` lands after a newer one (remote anchor or
  several instances), `health()` still says `anchored` while the anchor holds the older head.
- **Low, introduced:** a concurrent `revoke` refused by the authority can drop the pending protection of
  another which then fails to write.
- **Low, introduced:** hardware described only as `{device, provider}`, `{gpus: []}` or `{hardwareId}` no
  longer pairs; a mandatory `hardwareBound` criterion is then not measured.
- **Low (older):** a pending revocation written meanwhile by another instance stays listed until restart.
- `health()` and `anchoring()` describe what this instance last read.
- A revocation which could not be written is lost when the process ends.

### Contracts for integration

UFD-006 stays the only rights authority (model subjects and `inference` still missing: nothing qualifies on
real data). UFD-007 stays the provenance authority. UFD-008 results must be bound to the weight digest they
measured and must name the machine (`hardware.id`, `machine`, `cpu` or `gpu`). UFD-011 references do not
prove the exported model. UFD-014/015: nothing here reserves or isolates; a promotion is not a deployment.

## COR-003 third and last cycle (2027-01-02)

Starting commit `88040a52dafb8bae009d462fd9a97a8df74594f8`. Corrects the two Medium defects listed above.

- `health()` is `anchored` only when the last answer of `anchor.latest()` equals the newest head seen here and no
  write of this instance is outstanding. It remains an observation (`anchoring().observedAt`): another instance
  may write afterwards. Truncation detection still needs an anchor which never goes back (compare-and-set): that
  is the anchor's contract, under UFD-007.
- `excludeEvidence(revision, reference, { actor, reason })`: a person (permission `exclude-evidence`) sets aside a
  result which names no valid digest. Journalled, the reference stays, it never counts, and it holds only for the
  examined content. A result which cannot be fetched cannot be excluded.

### Open after the only counter-review of the third cycle; no further cycle

Reproducer: `ufd-worktrees/cor-003/cycle3/counter-review/a.mjs`.

- **Medium, new (X1, X2, X5):** a person can exclude an *unfavourable* result whose digest is missing or
  misspelled (upper case, `sha256:`), and the old approval becomes usable again without requalification. Only a
  digest of the result is journalled, not its content.
- **Medium, not fully corrected (H1):** `health()` can still say `anchored` while the anchor holds an older head,
  when the read-back after a late write is slow or hung. Candidate fix: keep `writing` raised until it returns.
- **Medium-low (H2):** another instance's unanchored write is not seen until this one reads again.
- **Low:** `health()` stays `anchored` after `corrupt-history` (H3); an older successful read clears a newer
  failure (H4); a non-object result cannot be excluded (X4); exclusion takes no reviewed digest (X6).
