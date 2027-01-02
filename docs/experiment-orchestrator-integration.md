# Experiment orchestrator (UH-UFD-011)

`src/experiment-orchestrator/` runs approved experiment campaigns through a training engine. It does not
train anything itself, and no existing UFD file was changed. Nothing in UFD calls it yet.

UFD-010 plans → **UFD-011 organises and supervises** → the Training Manager trains.

## Modules

| File | Responsibility |
| --- | --- |
| `orchestrator.mjs` | Campaign and experiment operations, scheduling, stopping, recovery |
| `machines.mjs` | Transition tables; the only way to change a state |
| `budget.mjs` | Usage figures, atomic admission of one experiment, unknowns to acknowledge |
| `evaluation.mjs` | Acceptance, model approval, freeze, final-evaluation grant, provenance nodes |
| `contract.mjs` | Verification of a UFD-010 manifest and plan (exactly one validation split) |
| `store.mjs` | `memoryStore`, `fileStore` |
| `ufd-engine.mjs` | **Real** adapter for the existing Training Manager, split authority, capacity mapping |
| `demo-engine.mjs` | **Simulated** engine for tests and the demonstration |

Dependencies: Node built-ins and, for the real adapter only, `provenance/run-manifest.mjs`
(`datasetBinding`). UFD-008, 009 and 010 are not imported.

## Host contracts

```js
createOrchestrator({ store, engine, authority, capacity, ports, clock })
```

- `authority` — trusted host object. `authorize(action, actor)` must return `true`;
  `split(id, role)` returns `{role, digest, datasetVersion, locked}`; `finalTest(datasetId)` returns
  `{role:'test', locked, conditionsValidated, digest, datasetVersion}`. Never build it from request data.
- `capacity()` — `{ramBytes, storageBytes, accelerators:[{id, vramBytes}]}`; see `capacityFromInventory`
  for a UFD-009 inventory. If `ramBytes` is unknown, experiments wait unless `unknown-capacity` was
  added to the approval's acknowledgements (it is not listed by `requirements()`).
- `ports.stopping({manifest, plan, results})` — UFD-010 `evaluateStopping`. Without it, **no metric-based
  stopping rule is applied**; only budgets and durations are.
- `ports.compare({protocol, experiments})` → `{report, recommended}` — UFD-008 `compareModels`, with the
  host's selection criteria.
- `ports.estimate({architecture, config})` — optional replacement of the plan's estimates.

### Engine adapter

```
id, version
capabilities { idempotency, reliableLookup, stop, resume, maxConcurrent, telemetry{cost, perAttempt} }
validate(request) -> {ok, reason?}
submit(request, {idempotencyKey}) -> {runId}
status(runId) -> {state, failure?, epochs[{epoch,metrics}], evaluationSha256, elapsedSeconds?, cost?,
                  checkpointSha256?, artifactSha256?, executed?{config,engineVersion}}
stop(runId)                          a request; only status() confirms it
resume(runId, {idempotencyKey, request}) -> {runId}
verifyArtifact(runId, sha256) -> boolean
find(idempotencyKey, request, {since, claimed}) -> {status:'found'|'absent'|'ambiguous', runId?}
```

An adapter with a fixed target sets `binding {architecture, engine}`: it is part of the approval digest,
and a run reporting another `executed.engine` has its evidence rejected (`engine-mismatch`).
`ufdTrainingEngine` takes `architecture {id, version?}` (default: the engine's name) and refuses any
other (`architecture-not-served`). The Training Manager identifies an engine by name; the weights or
recipe behind a name are not verified. Recovery resubmits only under a current approval and the engine
of the attempt; a checkpoint is not continued on another binding. `parameterNames` may not map two
names to one setting (`ambiguous-parameter`).

A run is only ever asked about, or stopped, through the engine of its attempt (same id and binding).
Under another one it becomes `unknown` (`engine-mismatch`), keeps its reservation and cannot be
launched again; restore the original engine to reconcile it. Use
`resolveUnknown(..., {notSubmitted: true})` only for an attempt with **no run identifier** that is known
never to have started: on a recorded run it releases the reservation and removes it from provenance. A run under a foreign engine gets no stop request, even
when the store is full. Approvals given to it before this binding must be given again.

`state` is `running`, `completed`, `failed`, `cancelled`, `interrupted` or `unknown`. Submission errors
carry `retryable` (nothing created, try later), `definite` (refused) or nothing (**outcome unknown**).
`elapsedSeconds` and `cost` are totals of the run, or of the current attempt with `telemetry.perAttempt`.

## Operations

`register`, `requirements`, `approve`, `replacePlan`, `start`, `tick`, `pause`, `resume`, `suspend`,
`resumeExperiment`, `cancel`, `cancelExperiment`, `rerun`, `amend`, `recover`, `resolveUnknown`,
`status`, `assess`, `approveModel`, `freeze`, `authorizeFinalEvaluation`, `provenance`, `close`.

The host calls `recover()` at start-up and `tick()` periodically. **Nothing is enforced between two
ticks, nor while the host is stopped.**

## State machines

Campaign: `registered → approved → running ⇄ paused → completed → closed`;
`running|paused → cancelling → cancelled`. A replaced plan returns to `registered`.

Experiment: `pending → queued → submitting → running → completed|failed`;
`running → stopping → suspended|stopped|cancelled`; `interrupted` and `unknown` for what is not
under control. `excluded` is a configuration the plan deferred or rejected: only a new plan changes it.

## Validation splits

Exactly one validation split per plan. UFD-010 can build plans with several: they are refused here
(`invalid-plan`), so such a campaign must be planned with one.

## Invariants

- Launch needs a running campaign whose approval digest matches the manifest, plan, policy, estimates,
  order and engine as they are now, and splits the authority still confirms.
- The intent to submit and the reservation are committed in one transaction before the engine is called.
- A finished or cancelled experiment starts again only through `rerun`, with actor and reason.
- `resume` is refused while a budget is exceeded; only `amend` or a newly approved plan changes budgets.
- A policy can only tighten manifest budgets.
- A campaign is not completed or cancelled while an experiment is open, including `unknown`.
- Metrics from a set other than the planned validation split are discarded and block launches.
- No model is approved or deployed automatically.

## Budgets

`status().budget` separates planned, reserved, consumed, unknown and remaining. Unknown is never zero:
`remaining` becomes `null`, and admission keeps charging what the attempt had reserved (`assumed`).
Admission covers all campaigns of the store. Memory of different accelerators is never added.

**The cost limit is not a strict financial cap.** It relies on estimates and on what an engine reports,
is checked at ticks, and cannot recall money already spent. The Training Manager reports no cost.
`cpuHours` and `gpuHours` are experiment wall time by device class, not processor time. Storage is the
reserved estimate, never measured. Available RAM may be counted twice (measured and reserved), which
errs towards waiting.

## Persistence and recovery

`fileStore` keeps one JSON document with a checksum, written through a temporary file and a rename,
under a process lock. A document over `maxBytes` (64 MiB) is refused before publication
(`store-full`, previous state kept). No experiment is launched above 90 % of it
(`store-nearly-full`) and no campaign is registered or replaced there, leaving room to record stops.
If the store fills all the same, `tick()` asks the engine to stop every active run without needing a
write, including runs recorded as `unknown` and a run whose identifier could not be recorded, and
throws `store-full`; an operator must then make room. A stop request is not a stop: states and
reservations are unchanged until the engine confirms. The checksum detects damage, not deliberate editing. Single machine only. An
empty lock file left by a crash needs manual removal (the store then reports `store-locked`). The event
journal keeps the last 5000 entries per campaign.

| Situation after a restart | Behaviour |
| --- | --- |
| Never launched | Stays queued |
| Still active, or finished but not recorded | Read back with `status()` |
| Interrupted | `interrupted`; resume or rerun on request |
| Submitted, identifier not recorded | Idempotent engine: same key resent, only if launches are permitted. Otherwise `find()` |
| Cannot be established | `unknown`, capacity stays held; a person calls `resolveUnknown` |

## Existing Training Manager: what really works

Through its loopback HTTP API, unchanged: submit, status, per-epoch validation accuracy and loss,
cancel, resume from checkpoint, artifact verification. Exercised in tests with `ufd-cpu-png` on CPU.

- No pause: suspension is cancel then resume. Before the first checkpoint, only `rerun` is possible.
- No idempotency key: a lost answer is matched by folder, split, settings, seed and date; no match means
  `unknown`, never a relaunch.
- No cost telemetry: approval requires `unmetered-cost`.
- One active run; 3600 s wall limit per run.
- A refused resume (changed code, dataset or runtime) marks the experiment `failed`.
- A lack of dataset rights is reported only as `submission-refused`.
- Local compute only. Remote SSH, GPU engines and language LoRA were **not** exercised.

## Final test set

The orchestrator never receives final-test data. Plans may name only train and validation splits,
verified with the authority at registration and again before each launch. `authorizeFinalEvaluation`
requires a completed campaign, frozen candidates whose artifacts still match, a campaign policy
`{finalEvaluation:{allowed:true}}`, and a locked, validated test set; it issues one grant per campaign
and evaluates nothing. `ufdSplitAuthority` offers no `finalTest`, so with it the request is refused.

These are controls of this module. Isolating an engine's process from test files is the engine's job
(the Training Manager gives its worker train and validation only). Nothing prevents a second campaign
from obtaining another grant for the same test set.

## Acceptance and provenance

Each manifest acceptance bound is mandatory and eliminatory, applied to the last validation epoch, with
`maxExperimentSeconds` as the duration constraint. Memory is not measured, so no memory criterion is
applied. A missing metric or unverified artifact means `not-evaluable`.

`provenance(id)` returns UFD-007 manifest nodes (accepted by `loadProvenance`), one run per real attempt.
Runs carry `architecture` and `architectureVersion` (absent when the plan names none). Each attempt keeps the plan, protocol version, splits, criteria, approval and engine of its launch,
and its own results once closed; later plans or reruns do not change them. Attempts recorded before
this rule export `unknown`.
Checkpoint and artifact digests are in `environment`. Nothing is written to a registry.

## Later strategies

Bayesian, Hyperband, successive halving, evolutionary, multi-objective and agent suggestions are **not
implemented**. The prepared path is: suggestions → UFD-010 `planCampaign` → `replacePlan` → new approval,
so each passes the same validation and budgets. Remote, multi-GPU or distributed execution would be new
engine adapters; none exists.

## Inactive web integration and DOT-UFD-007 reserves

The web app imports only the pure checkPlan contract. An approved plan must already contain exactly one validation. Preparing the campaign persists an inert record in the signed ledger. The web process creates no orchestrator, scheduler, engine client, tick, reservation, promotion or remote job. Existing manual training remains separate. The campaign shows the original plan, budget, approved validation binding and event history. An empty attempt list records the absence of executions.

| Reserve | Retained issue |
| --- | --- |
| E007-011-A | Late resume applied after a lost response |
| E007-011-B | notSubmitted reported for an identified run |
| E007-011-C | Cancellation routed to a foreign engine |
| E007-011-D | Sequential stops can block other stops |
| E007-011-E | A refused resume can lack a journal event |
| E007-011-F | Evaluation queried on a foreign engine |
| E007-011-G | Storage failure can prevent stop |
| E007-011-H | Reconnection can leave an outstanding stop unreconciled |

Activation is deferred pending the shared COR-004 contracts. UFD-014 owns transactional reservations and UFD-015 must provide physical isolation and stop evidence. Lost responses, timeouts and local declarations cannot release reservations.

DOT-UFD-009 keeps campaign approval historical. The page reads current dataset and base retention rights and distinguishes historical approval from current train and validation decisions. If conservation is denied, the campaign is withheld from lists and direct access. Preparing an approved campaign remains a consultation-only operation. A future executor must requalify rights, identities and capacity at execution time under the shared contracts.
