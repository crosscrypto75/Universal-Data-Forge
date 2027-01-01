# Handoff UH-UFD-010: training experiment planner

Branch `mission/uh-ufd-010-experiment-planner`, from `bcfb7b7`. New files only. Not pushed, merged or
rebased. Contract: [experiment-planner-integration.md](experiment-planner-integration.md).

## Audit of `bcfb7b7`

Existing: one training run at a time with bounded settings, checkpoints, resume, local and SSH
compute with a wall-clock budget, dataset rights and quality checks, blind evaluation and benchmark.
No campaign, search space, hyperparameter search or stopping rule. No shared component had to change.

## Codex's branch

At the start, `mission/uh-ufd-003-web-ui` was at `645d653` (UFD-007 lineage integrated) with
uncommitted work on provenance, SSH and the training service. No campaign or search feature was found
there, and no file added here overlaps.

Codex then committed `04db967` (training provenance and rights history) during this mission. It
changes no experiment or campaign file, and its provenance loader accepted a `toProvenanceRun` node
(one-off check). The rest of the planner was not run against that commit.

## Decisions

- Pure library above the Training Manager; it returns request bodies and never calls it.
- Split roles and digests come from a mandatory host authority.
- Fingerprints cover architecture, settings, dataset versions, split digests and protocol version,
  plus the seed for an experiment. Code commit and runtime are not part of them.
- Unknown estimates are never zero: they are listed and must be approved by name.
- Every configuration receives its first seed before any receives a second.
- A deferred experiment needs a new plan.

## Operational and deferred

Operational: manifest validation, grid, seeded random, predefined and one-at-a-time search, conditions
and forbidden combinations, budgets, stopping advice, state machine, resume plan, candidate freeze.
Deferred: all adaptive algorithms, execution, persistence, UI, effective connection to any service,
application of `acceptance` criteria (stored for the comparison stage).

## Results

Windows 10, Node 24.14.0. Baseline before any change: 143 tests, 140 passed, 3 skipped (existing SSH
agent tests). Final: 159 tests, 156 passed, 3 skipped (the same), 16 of them new. `node demo/experiment-campaign.mjs` ran. Linux and macOS were not
tested.

Module tests use mocks and synthetic data. One test checks generated settings with the existing
language engine's pure validation. A one-off check, not part of the suite, ran the outputs against
the real UFD-007, 008 and 009 modules in their worktrees: accepted. The CPU and vision request
bodies were not validated by the Training Manager.

## Known limits

- The planner cannot verify the split authority, the results, the actor or the artifact flag it is given.
- A split relabelled by a wrong authority under another digest is not detected.
- Duration and cost need a source that UFD does not have yet; until then every campaign needs approval.
- Concurrent memory is bounded by multiplying one experiment by `maxConcurrent`.
- Campaign duration is an upper bound from the estimates, not a schedule.
- Random search may return fewer samples than requested when the space is small or constrained.
- Fingerprints do not detect different settings that behave identically.
- Records are plain objects: a caller can edit them.
- Limits: 500 experiments per plan budget, 10,000 generated combinations, 32 parameters, 32 seeds.

## Corrections (CLAUDE-UFD-COR-002)

Commits `a87f982`, `166167c`. Dot findings C010-01, 02, 03 corrected. B009-X1 and X2 are closed on
this side: `estimateFromResourcePlan` takes UFD-009's `deviceEstimate` (signature change; one existing
test call was adapted, its assertions unchanged). Contract changes are in
`experiment-planner-integration.md`. Tests with `UFD_SIBLINGS`: 161 passed, 0 failed, 3 skipped.

Third cycle (authorised exceptionally): commit `23c5028`. A planner transition no longer erases a
provider observation; `resumePlan` adds `declared`, `observed`, `reconciliation`, `mayLaunch`. One
assertion added in the second cycle, which expected the erasure, was replaced. Tests after it: 162
passed, 0 failed, 3 skipped.

Open, found by the third cycle's counter-review; no fourth cycle:

- **Low-medium, introduced by `23c5028`:** a confirmation stored before it has no `attempt`, reads as
  attempt 0 and no longer counts (`unconfirmed`, freeze refused). Calling `confirm` again repairs it.
- **Low, introduced:** declared `cancelled` with observed `running` says `reconciliation: not-required`
  (`mayLaunch` stays false).
- **Low:** `action` can still read `pending` or `restart-candidate` for an attempt that ran and was never
  seen to end. **A host must obey `mayLaunch`, not `action`.**
- Not run: a late report without `attempt` is assigned to the latest attempt and could make
  `mayLaunch` true; another provider can overwrite a `running` observation.
- `evaluateStopping` accepts results of any validation split (older; effect not run).
- UFD-011 accepts only one validation split; this planner still builds plans with several.
- Both safety margins compound on RAM and VRAM.
