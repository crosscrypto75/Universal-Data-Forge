# Handoff UH-UFD-014

Branch `mission/uh-ufd-014-resource-allocation`, base `04db96774a506bc0d5bc3f553d5b4e91ef725b91`. New files only.
No push, merge or rebase. Windows 10, Node 24.14.0. Linux not tested (no Node in WSL). No GPU.

## Commands

- `node --test test/resource-allocation*.test.mjs` (set `UFD_SIBLINGS=<ufd-worktrees>` for all contracts)
- `node demo/resource-allocation.mjs [<ufd-worktrees>]`

## Status of features

- **Operational, tested with real processes:** atomic multi-resource admission, idempotence, ownership tokens,
  release by confirmed stop, queue, reopening, kill during a write.
- **Tested with simulated clock and inventory:** capacity arithmetic, staleness, leases, priorities, saturation,
  device selection, sharing.
- **Tested against real neighbours:** UFD-009 discovery of this host, UFD-011 and UFD-013 on one store (their
  engines simulated), UFD-007 ledger.
- **Prepared only:** parallel strategies, remote resources, bandwidth, NPU.
- **Not available:** OS enforcement, authentication, several machines, automatic timers, preemption.
- **Not verified:** Linux, GPU, power loss (only process kill), long runs, clock behaviour of a real reboot.

## For Codex

1. Open one authority per installation, one policy, and share its path.
2. Pass engine and architecture through the UFD-011 engine port and UFD-013 resource port; then drop the
   declared values of the adapters. Make UFD-011 ask before creating an attempt, renew inference leases.
3. Give `reconcile` a probe and call it periodically and at start.
4. Feed `fromUfd009` and require stable device identities.
5. Approve the ledger kind and schedule `publishEvents`.

## Known defects of earlier modules, not fixed here

B009-X1, X2, 01, 03, 04 (planner verdicts and estimates; only its inventory is used here, and `available > total`
is refused), C011-02, C011-03, T011-04; UFD-013: full store can prevent stopping an instance, no host-wide
isolation minimum, no automatic `sweep()`, simulated rights and authentication.

## Arbitrations needed

1. Who may declare the envelope and change it (`adoptPolicy`) in production?
2. May the reservation ports of UFD-011/013 be extended to carry engine and architecture?
3. Is compaction of old events acceptable, or must anchoring in UFD-007 precede deletion?

## Counter-review priorities (Dot)

1. `db.mjs`: retry, reserve pages, compaction under pressure, fairness under load on another OS.
2. `capacity.mjs`: double counting and the measured bound.
3. `authority.mjs`: `settle` (queue and expiry), token replay after `reassign`, `reconcile`.
4. Adapters after a restart.
5. Try to obtain capacity back without evidence.
