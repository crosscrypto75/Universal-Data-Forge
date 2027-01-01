# Handoff UH-UFD-013

Branch `mission/uh-ufd-013-deployment-inference`, base `04db967`. New files only. No push, merge or rebase.

## Verified (Windows 10, Node 24.14.0)

- Suite: 159 before (156 pass, 3 skipped SSH) → 199 after (192 pass, 0 fail, 7 skipped).
- 40 new tests: 34 with simulated ports and engine, 2 with a model really trained and run, 4 opt-in contracts.
- Contracts: `UFD_SIBLINGS=<ufd-worktrees> node --test test/deployment-inference-contracts.test.mjs` (4/4).
  UFD-012 registry and revocation, UFD-007 signed export, UFD-006 refusal, UFD-009 unknown capacity.
- Demo: `node demo/deployment-inference.mjs <ufd-worktrees>` (UFD-012 real) or without argument (simulated).
- Not tested: Linux (WSL has no Node), GPU, any other engine, long-running load, a UFD-011 contract.

Real: training, artifact checks, CPU inference, and in the contracts the UFD-012 registry and UFD-007 signature.
**Simulated: the inference rights authority and client access control.** This is not a fully authorised
production path.

## Wiring for integration (Codex)

1. Extend UFD-006 to models and `inference`; plug it as `rights`. Until then production refuses everything.
2. Plug `ufdRegistryPort` and `ufdProvenance`.
3. One reservation authority for UFD-011 and this module, fed from UFD-009 (`memory.availableBytes.value`).
4. Host: authentication, `sweep()` schedule, revocation events, `recover()` at start, loopback HTTP API, UI.
5. `index.mjs` is not exported from any existing file and no route was added.

## Arbitrations needed

1. **UFD-012 cannot re-run its gates for an approved revision that no channel points to.** A deployment therefore
   needs a channel, and promoting another revision into it suspends the old deployment at once. Workaround used:
   one channel per deployment slot. Proposed: `check(revisionId, channel)` in the registry.
2. Should training and inference share the reservation authority defined here, or another owned by UFD-009/011?
3. Is the restricted Node process enough isolation for production, or is an OS sandbox required?

## Known limits

- Residual revocation window and non-transactional checks (see integration doc).
- Every request re-runs the registry gates and provenance check, which re-hash files: correct but costly.
- `status` of the real engine is its own memory; another manager cannot stop its instances (`not-owner`).
- Requests and results do not survive a restart.

## Still open from earlier missions

- UFD-006 refuses model subjects and has no inference use.
- UFD-011 store refuses to read over 64 MiB but not to write more. Not fixed here.
- UFD-012: no `awaiting re-evaluation` state (inferred here from approval), no operation lifting an inherited
  block, multi-parent blocking implemented but not tested at several levels; undeclared lineage is invisible;
  rights or artifacts may change between its check and its write; registry anchoring to be verified.
- Vault creation anomaly under heavy load: Codex scope.

## Counter-review

Check first: `manager.mjs` (`block`, `halt`, `load`, `pump`, `recover`), `authorization.mjs` (every path that is
not `authorized`), and that no test relies on a simulated port to claim a real guarantee.

Found and fixed before commit: stop during loading could leave a model loaded; concurrent stops collided;
`drain` still aborted requests; a hung engine blocked stop forever; eviction was declared but absent; a failed
restart lifted the suspension; another manager could release a live model's reservation; a request accepted just
before a stop ran on an unloaded instance.

## COR-003 corrections (2027-01-02)

Starting commit `6292110580789873ea48101f3012774226ccc20d`. Two correction cycles, both used: `9bc749d`
(DOT-UFD-002) and `e1df5de` (first review, eleven findings). Evidence: `ufd-worktrees/cor-003/reproducers`.
Engine, authorities and stores are simulated in the regression tests; no physical protection was exercised.

Incompatibilities: `minimumIsolation` defaults to `restricted-process`, so a host must state
`in-process` to accept such an engine; `reserve` takes `identity` and refuses a different request under a
known key; `stop` can now throw `store-unresponsive`.

### Open, from the counter-review of `e1df5de`; not corrected, arbitration required

- **Medium, introduced by `e1df5de`:** after another manager's `recover()` and `resolveUnknown`, the owner's
  `sweep` can put the instance back to `ready` while its lease is being or has been released; it then serves
  without accounted capacity. **Do not run `recover()` or `resolveUnknown` from a second manager against a
  live owner.** Candidate fix: lift the doubt only with a lease which is not `releasing`.
- **Low (older):** `recover()` from another manager between the end of `engine.load` and `ready` kills a
  healthy load.
- **Low (older):** an automatic load of a waiting instance can lift a suspension older than it.
- **Low:** with an external engine, a foreign stop and `resolveUnknown` during a load followed by a failed
  clean-up `unload` leaves a model loaded with no lease.
- Not run: the lift ignores `deployment.suspended` (submissions are still refused); `sweep` waits on every
  unconfirmed stop before later loads; `result()` rechecks neither isolation nor suspension; a load error
  without `.unknown` is treated as definite; a stop intent which could not be written is lost at restart.

### Other limits

- A013-02: UFD-006 grants no model `inference` right; no real positive authorisation path exists.
- A013-03: the three authorities are read one after another; the checks are not atomic with the use.
- T013-01: UFD-011 and this module still account capacity separately; give them disjoint budgets until 014.
- The reference authority remembers the last 10 000 closed keys only.

## COR-003 third and last cycle (2027-01-02)

Starting commit `3fdd5025f7a202b76f4e412d0df5961f4b2e96db`. Corrects the Medium defect listed above (an instance
serving again without accounted capacity): the automatic lift of a doubt is removed, serving requires
`resources.confirm`, and `resolveUnknown` is refused against a live owner's in-memory model. The older finding that
`recover()` from a second manager makes a live owner's instance `unknown` is therefore open again, fail-closed.
Incompatibility: a resource authority without `confirm` is refused at construction.

### Open after the only counter-review of the third cycle; no further cycle

Reproducer: `ufd-worktrees/cor-003/cycle3/counter-review/b.mjs`.

- **Medium, new (K1):** when the recorded pid is alive but its manager is gone (reused pid, manager recreated in
  one process), `stop` and `resolveUnknown` answer `not-owner` and the lease cannot be freed through the API.
- **Medium-low (K2):** a second manager's `recover()` leaves a healthy live instance `unknown` until it is stopped.
- **Medium-low, older (K5):** `sweep` loads a waiting instance and lifts a suspension without a person's order.
- **Low:** capacity released between the last `confirm` and `engine.infer` (result discarded, K3); `recover()` can
  rewrite a just-stopped record as `unknown` (K4); one unanswered `confirm` at the end of a load stops it (K6).
- Not run: a hung `confirm` may make `stop` answer `unknown` until retried; a slow authority delays acceptance.
- **Integration break:** UFD-014 `inferenceResources` has no `confirm`: this manager refuses it (COR-004).
