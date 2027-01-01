# Handoff UH-UFD-011

Branch `mission/uh-ufd-011-experiment-orchestrator`, worktree `ufd-worktrees/ufd-011`, based on `04db967`
(the last Codex commit observed; the mission named no base). Not pushed, merged or rebased.

Read [experiment-orchestrator-integration.md](experiment-orchestrator-integration.md) first.

## Verified

Windows 10, Node 24.14.0. Linux was **not** tested (WSL Ubuntu is present without Node).

| Kind | File | What it shows |
| --- | --- | --- |
| Unit and failure, simulated engine | `test/experiment-orchestrator.test.mjs` | States, scheduling, reservations, budgets, recovery, protection |
| Real integration | `test/experiment-orchestrator-ufd.test.mjs` | Existing Training Manager on synthetic images: train, suspend, resume, refusal, lost answer |
| Contracts, opt-in | `test/experiment-orchestrator-contracts.test.mjs` | Real UFD-008, 009, 010 modules from their worktrees |

Baseline at `04db967`: 159 tests, 156 pass, 3 skipped (SSH agent). After: 208 tests, 202 pass, 6 skipped
(the same 3 and the 3 opt-in contracts). The contracts pass when run with:

```
UFD_SIBLINGS=<directory holding ufd-008, ufd-009, ufd-010> node --test test/experiment-orchestrator-contracts.test.mjs
```

Demonstration, simulated engine: `node demo/experiment-orchestration.mjs`.

## Changes Codex would make in existing components

1. Host wiring in `web-app.mjs`: one orchestrator with `fileStore`, `recover()` at start, a `tick()` loop,
   routes for the operations, and UI. `authorize` must rest on real authentication; UFD has one local
   user today.
2. Split authority built on the server's own `splits` service; a `finalTest` authority on the blind
   evaluation if final grants are wanted, and consumption of the grant there.
3. Training Manager: accept and store an idempotency key on `POST api/training/runs`, then declare
   `idempotency` in the adapter. This removes the ambiguous-submission case.
4. Training Manager: report attempt duration, cost when there is one, and a structured refusal code
   (busy, rights, memory) instead of message text.
5. Append `provenance()` nodes to the UFD-007 registry.
6. Integrate UFD-008, 009 and 010, then pass them as `ports` and `capacity`.

## Review suggestions

- `reserve` and `launchOne`: atomicity and the order "commit intent, then submit".
- `recover`, `resolveUnknown`: any path that could launch twice. `recover` assumes one machine.
- `amend`, `replacePlan`, `rerun`: any path around a budget refusal.
- The `retryable` detection in `loopbackClient` depends on the Training Manager's error messages.
- Two hosts sharing a store over a network share are unsupported.

## Residual risks

Enforcement only at ticks; no strict cost cap; lock and `recover` rely on process ids (a reused id
fails closed); the store is not authenticated; real integration covers one engine on CPU only; no load or
long-duration test was made.

## Corrections (CLAUDE-UFD-COR-002)

Commits `f13efa2`, `92bdb15`. Dot findings C011-01, 02, 03 and T011-04 corrected. Contract changes are
in `experiment-orchestrator-integration.md`: exactly one validation split; engine binding in the
approval; `store-full` and `store-nearly-full`. One existing test setup now declares the served
architecture, its assertions unchanged. Tests with `UFD_SIBLINGS`: 217 passed, 0 failed, 3 skipped.

Third cycle (authorised exceptionally): commit `7442a06`. Another engine is not asked about a run
after `recover()`, a full store also stops `unknown` runs, and the receipt carries the architecture
version. Tests after it: 220 passed, 0 failed, 3 skipped.

## Final targeted correction; COR-002 closed

Authorised for the one High defect, start `0b0c1b5`, fix `0a12443`: a checkpoint resume under another
engine is now refused before an attempt is recorded, a resume records `resumesAttempt`, and a run is
recognised as this engine's only if every attempt of its resume chain is. Evidence:
`ufd-worktrees/cor-002-final`. Tests: 221 passed, 0 failed, 3 skipped. No further cycle.

### Open reservations

From the final counter-review:

- **Medium to high (older):** under the same engine, if a resume answer is lost and the request takes
  effect later, the next poll reads the old `cancelled` status, marks the attempt `interrupted` and
  releases its reservation. The run then executes unsupervised and another launch is permitted. Shown
  on a simulated engine with a delayed request.
- **Low, introduced by `0a12443`:** the refusal of a foreign resume writes no event; only `blocks` and
  `waiting` show it.
- **Low (older):** assessment, freeze and final-evaluation authorisation call `verifyArtifact` with the
  run identifier on whatever engine is current (read only).
- **Limitation:** a record already damaged by the fixed defect stays `unknown` / `engine-mismatch` even
  with the original engine back. By reading, the only exit is `resolveUnknown notSubmitted`, with the
  effect described below; check by hand on both engines first.

Carried from the third cycle, deliberately not corrected:

- **Medium:** `cancelExperiment` under another engine returns normally and keeps no cancel request.
- **Medium (older):** `resolveUnknown(..., {notSubmitted: true})` on a run with an identifier releases
  its reservation, drops it from provenance and allows a new launch while it may still run.
- **Medium:** safe stop requests are sequential; one that never answers blocks the others (the loopback
  client bounds each at 60 s).
- **Low to medium (older):** a lost stop request followed by an engine round trip is not sent again.
- Not run: attempts without a stored context are treated as belonging to any engine; `ENOSPC` is not
  `store-full` and triggers no safe stop; `recover()` stops at the first `store-full`.
- The binding covers neither the target's folder, split, classes, device nor `parameterNames`.

UFD-010's own reservations are in its handoff.
