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
