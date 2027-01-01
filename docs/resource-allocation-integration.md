# Resource allocation and reservation (UH-UFD-014)

`src/resource-allocation/` is one local authority for logical reservations shared by independent Node processes
on one machine. **It records who may use what. It enforces nothing physically**, and a program that does not ask
is only seen through the measured free memory and storage.

## Audit of what existed (base 04db967)

| Found | To transfer at integration |
| --- | --- |
| Training Manager: one active job, `compute-providers.mjs` wall budget | ask this authority before starting a job |
| UFD-011 `budget.mjs`: per-campaign reservations inside its own state | keep budgets (time, cost); drop RAM/VRAM admission |
| UFD-013 `budgetResourceAuthority`: RAM budget of one manager | replace by `inferenceResources` |
| UFD-009: inventory and estimates, no reservation | stays the inventory; adapter `fromUfd009` |
| Lock files in UFD-011/012/013 stores, `ledger.mjs` single-process queue | not reused: see below |

## Why SQLite

`node:sqlite` is built into Node 24 (no dependency; Node still prints an experimental warning).
`BEGIN IMMEDIATE` makes the capacity check and the reservation one transaction across processes; a killed
process leaves no partial write (tested). A hand-made lock file would not give that. Journal `DELETE`,
`synchronous=FULL`. Local disk only: not a network share, not several machines.

## Operations

`createAllocationAuthority({ path, policy, inventory, clock, isOperator, storage, adoptPolicy })`

| Operation | Who | Effect |
| --- | --- | --- |
| `requestReservation` | consumer | `reserved`, `queued` or `rejected` with reasons; a token when held |
| `inspectReservation`, `cancelRequest` | owner | |
| `activateReservation` | holder | checks engine, architecture, devices and current capacity |
| `confirmActivation`, `renewReservation`, `reportUsage` | holder | |
| `releaseReservation` | holder | frees only with `stopped: true` (or if never activated) |
| `resolveReservation`, `quarantine`, `reassign`, `requestPreemption` | operator | with a written reason |
| `reconcile({ probe })` | host | frees what the probe proves stopped; lists deficits |
| `listReservations`, `getAvailableCapacity`, `getAllocationHistory`, `publishEvents` | host | no tokens |

A queued consumer calls `requestReservation` again with the same key (or the host calls `reconcile`): a grant
needs a fresh inventory. Nothing runs on a timer.

## States

requested → queued → reserved → activating → active → releasing → released; also `rejected`, `cancelled`,
`expired`, `unknown`, `quarantined` (`TRANSITIONS` in `authority.mjs`). `failed` was not added: a failed launch is
a release with confirmed stop. Rejected, cancelled and expired requests held nothing and may be asked again with
the same key; `released` is final.

## Capacity

Units: bytes, CPU millicores, slots. For each resource: `limit = min(envelope, total × (1 − margin))`, less what
is withheld for higher priorities. `free = limit − counted reservations`, and for measured resources (`ram`,
`vram:*`, `storage`, `temp`) also at most `available − total × margin − (granted − used)`. `used` counts only if
reported before the inventory was observed; otherwise the whole grant is subtracted again (conservative double
count until `reportUsage`). No envelope: not allocatable. Missing figure: unknown. `available > total`:
contradictory. Inventory older than `maxInventoryAgeMs` or more than 5 s in the future: stale. CPU and bandwidth
have no measured free figure: only reservations are counted there.

## Graphics devices

Each device must satisfy the request alone; VRAM is never added. Memory type unknown: not used. Shared or unified
memory is taken from RAM. `exclusive` takes all slots of a device. Several devices need an explicit strategy, and
only `independent` is allowed unless the policy says otherwise. **No GPU was executed: everything here is tested on
synthetic inventories.**

## Queue and priorities

Order: priority plus one per `agingMs` waited, then arrival. Smaller requests may pass until an older one has
waited `starveMs`; then nothing takes the resources it names. A blocked graphics request protects its RAM/CPU
demands but not the devices it would have chosen. Bounded in total and per owner. Preemption only sets
`actionRequired: 'yield'`.

## Leases, ownership, recovery

A lapsed lease expires a `reserved` entry and turns an activated one into `unknown`, still counted. Token =
HMAC(store secret, id, fence); `reassign` raises the fence. A forward clock jump marks holders `unknown`
(nothing freed except never-activated reservations, which can then not be activated); a backward jump lengthens
leases. A fence does not stop the former process. After a machine restart everything held becomes `unknown` and
needs a probe or an operator.

## Persistence, saturation, history

Checksum per reservation, hash chain over events, triggers against update and delete, schema version. `maxPages`
bounds admissions (refused at 75 %); `reservePages` more are kept for releases and reconciliation; the same total
bounds what is opened. History and finished entries are compacted by retention and under pressure, so old events
**disappear**: publish them first if they must be kept. Idempotency of a finished key lasts as long as its entry.
If the disk itself is full or the store unusable, admissions fail and a release fails too: stop the process anyway,
the capacity stays counted until recorded. Stores opened with another policy are refused.

## Trust boundary

Cooperative processes of one user. Anyone able to write the file can change anything; `owner`, operator names,
`observeInventory` and listing are trusted to the host. No authentication.

## Provenance

Events are local until `publishEvents(ledgerSink(ledger))` appends them to the UFD-007 ledger; `anchor` says which.
Anchoring is at least once: two publishers, or a crash between append and mark, can duplicate. The ledger kind
`resource-allocation` is new and needs Codex's approval.

## Ports

- `fromUfd009(inventory, { observedAt })`: devices without a stable identity are left out.
- `inferenceResources(authority, { engine, architecture })`: the UFD-013 port as it is.
- `trainingEngine(authority, engine, { demands, architecture })`: wraps a UFD-011 engine; no room is reported as
  retryable, so the experiment stays queued.

**Neither neighbour passes engine and architecture per task.** These two adapters declare them once, at
construction: strict binding (T011-04) holds for direct users of the authority, not yet through these adapters.
They also do not survive well a restart: the training adapter forgets run-to-key links, so those reservations end
`unknown` until reconciled; inference leases are not renewed and also show `unknown` while still counted.

## Recommendations for UFD-015

Take the grant (devices, RAM, CPU) as the input of the OS limits; report `reportUsage` from the sandbox, which
sees real consumption; give `reconcile` its probe from the sandbox's process handle (not a PID, which is reused);
refuse activation when the required isolation is absent; keep admission here and enforcement there.

## Contention

Transactions retry with short random pauses for up to 30 s, then fail with `store-busy`: nothing is granted or
released, and the caller retries. SQLite gives no fairness guarantee. On the slow test host the contention test
(3 processes, 60 reservations) takes 40 to 47 s inside the full suite; before the random retry one or two of
those processes failed. This is not a high-throughput scheduler.
