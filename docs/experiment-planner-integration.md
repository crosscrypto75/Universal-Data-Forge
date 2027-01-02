# Experiment planner: integration contract

Module `src/experiment-planner/`, entry point `index.mjs`. Node built-ins only and no import of other
UFD modules. It plans and advises. It does not execute, stop, persist, spend or reserve anything.

## API

| Function | Result |
| --- | --- |
| `planCampaign({ manifest, splitAuthority, ports?, suggestions?, previous?, sealed? })` | experiments with `planned`, `deferred` or `rejected`, budget summary, `approvalRequired` |
| `createCampaign(plan)`, `transition`, `transitionExperiment`, `confirm` | new campaign records |
| `attemptsOf(record, id)` | number of starts of an experiment |
| `campaignOutcome(record)` | counts and `not-completed`, `nothing-run`, `no-success`, `unconfirmed`, `partial`, `confirmed-with-unverified-reuse`, `all-confirmed` |
| `evaluateStopping({ manifest, plan, results, sealed? })` | `continue`, `stop` or `human-review`, always `applied: false` |
| `resumePlan({ record, plan, results?, maxAttempts?, sealed? })` | one action per experiment, `autoStart: false` |
| `freezeCandidates(record, configFingerprints, event)` | candidates fixed before final evaluation |
| `loadSpace(parameters, forbidden)` | `check`, `grid`, `random` |

Errors are `ExperimentError` with a `code`.

## Manifest

Required: `schemaVersion: 1`, `id`, `objective`, `protocolVersion`, `taskType`, `architectures`,
`datasets`, `splits` (`train` and `validation` only), `space`, `strategy`, `seeds`, `metrics`
(`stage`: `development` or `validation`), `hardware` (`devices`, `maxRamBytes`, `storageBytes`,
optional `maxVramBytes`), `budgets` (`maxExperiments`, `maxExperimentSeconds`,
`maxCampaignSeconds`, `maxConcurrent`, `maxCost {amount, currency}`, optional `safetyMargin`).
Optional: `referenceModels`, `forbidden`, `acceptance`, `stopping`, `decisions`.

A space may not declare two names of one setting (`accumulation` and `gradientAccumulation`, `context`
and `contextLength`, `rank`/`loraRank`, `alpha`/`loraAlpha`, `inputSize`/`imageSize`):
`ambiguous-parameter`.

A parameter is `{ type: int|float|bool|category, values | range {min, max, scale, steps}, when? }`.

## Ports (host-provided, read-only)

| Port | Input | Output | Source at integration |
| --- | --- | --- | --- |
| `splitAuthority(id, role)` | split | `{ role, digest, datasetVersion }` | dataset splits and blind vault |
| `rights({id, version}, 'training')` | dataset | `{ decision: allowed\|denied\|unknown }` | UFD-006 |
| `quality({id, version})` | dataset | `{ status: passed\|failed\|unknown }` | UFD-005 |
| `estimate({architecture, config})` | experiment | `{ verdict, device, ramBytes, vramBytes, storageBytes, seconds {lower,upper}, cost {lower,upper,currency} }` | `estimateFromResourcePlan(plan, {device, deviceEstimate})` with UFD-009's `deviceEstimate`; duration and cost from elsewhere |

`splitAuthority` is mandatory. A missing or unreadable answer from the other ports is "unknown".

Outputs toward other modules: `toUfdTrainingRequest` (Training Manager body),
`toComparisonProtocol(manifest, plan, {validationSplitId?})` (UFD-008; the id is required with several
validation splits: `ambiguous-validation`), `toProvenanceRun` (UFD-007).

## Estimates from UFD-009

The planner imports nothing: the host passes `deviceEstimate`. The device id is UFD-009's (`cpu`,
`accelerator-0`, ...) and must be listed in `hardware.devices`. An unknown id gives `unknown` with
null figures, which require approval. The RAM and VRAM figures already carry UFD-009's margin, and
`budgets.safetyMargin` is applied again on top: the two compound, on the cautious side. Storage
carries the planner's margin only.

`completed` means that nothing is open, not that anything ran: read `campaignOutcome`.

## Results given back

`{ experimentId, stage, evaluationSha256, status, epochs: [{epoch, metrics}], elapsedSeconds?,
cost?, failure? }` for stopping; `{ experimentId, fingerprint, stage, evaluationSha256,
artifactSha256, artifactVerified, checkpointSha256? }` for resumption.

## Declared, observed, reconciliation, launch

- `state` is what the planner declares. `confirm` records what a provider observed, with the attempt it
  is about (`report.attempt`, by default the latest). No transition erases it. A report about an older
  attempt than the one observed is ignored.
- A success counts (`campaignOutcome`, `freezeCandidates`) only if observed for the latest attempt.
- Each `resumePlan` item also gives `declared`, `observed {state, attempt, current}`, `reconciliation`
  (`required`, `not-required`) and `mayLaunch`. A host must not launch when `mayLaunch` is false,
  whatever the action: an attempt that ran and was not seen to end may still be running.
- A provider that cannot tell its attempts apart must pass no late report, or give `attempt`.

## Validation splits and UFD-011

This planner builds plans with several validation splits; UFD-011 accepts exactly one and refuses the
others (`invalid-plan`). A campaign meant for UFD-011 must declare one validation split.

## Obligations of the orchestrator (Codex)

- Enforce budgets during execution. A plan only predicts.
- Authenticate `actor` and persist records with concurrency control.
- Build `splitAuthority` from the existing locked splits, never from a request or an agent.
- Set `artifactVerified` only after checking the file against its digest.
- Keep an approval tied to one plan fingerprint; a new plan needs a new approval.

## Strategies

Operational: `grid`, `random`, `list`, `one-at-a-time`, seed repetition. Prepared only (they accept
`suggestions`, and implement no search): `bayesian`, `hyperband`, `successive-halving`,
`evolutionary`, `multi-objective`, `agent`.

## UFD web integration

Training → Experiment plans creates signed drafts and freezes the exact plan after the operator acknowledges each outstanding condition. The draft binds the approved local model revision, current train/validation rights, the locked development partitions, and the chosen provider and device inventory. The attached estimates are advisory. The view does not access final test fixtures or dispatch training. If a prior provider observation lacks an explicitly bound attempt and exact provider, engine, run and operation identifiers, it remains uncertain. Stopping rules accept only evidence from the validation set assigned to the plan.

DOT-UFD-009 accepts complete matching identities and canonical UTC observation times. New evidence may also carry a monotone sequence for that exact attempt and operation. Same-time contradictory states, reused sequences with different evidence, inverted time and sequence order, or mixed clocks on the same attempt require reconciliation. Conflicting evidence is retained and cannot permit relaunch. Previously stored confirmations without a causal marker remain unqualified. Exact duplicates are idempotent. Access to an advisory plan does not reserve capacity. Its frozen estimate records the selected inventory, pool separation evidence, runtime uncertainties and quantitative limits.
