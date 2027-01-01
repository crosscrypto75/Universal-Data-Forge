# Handoff: UH-UFD-015, execution isolation and sandboxes

Branch `mission/uh-ufd-015-execution-isolation`, base `04db96774a506bc0d5bc3f553d5b4e91ef725b91`. New files only;
nothing pushed, merged or rebased. Contract: `docs/execution-isolation-integration.md`.

## Verdict

Linux (through WSL2) and Windows suites pass after a third correction cycle, authorised by arbitration and limited to
defect D1. Windows remains usable for **trusted code only**; a native Linux supervisor is not verified. Nothing here
is an independent external validation.

## Commands

```sh
node --test test/execution-isolation.test.mjs            # supervision logic, simulated adapter
node --test test/execution-isolation-windows.test.mjs    # real Job Objects
node --test test/execution-isolation-linux.test.mjs      # real bubblewrap (native, or through WSL)
UFD_SIBLINGS=<ufd-worktrees> node --test test/execution-isolation-contracts.test.mjs
node demo/execution-isolation.mjs [ufd-worktrees]
```

## Results (host: Windows 10, Node 24.14.0, WSL2)

| Run | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|
| Full suite with neighbours, parallel, after cycle 2 | 211 | 204 | 4 | 3 (SSH) |
| Full suite with neighbours, serial, after cycle 2 | 211 | 206 | 2 | 3 (SSH) |
| Linux suite, five runs in a row, after cycle 3 | 10 each | 10 each | 0 | 0 |
| Full suite with neighbours, parallel, after cycle 3 | 212 | 209 | 0 | 3 (SSH) |

Qualification after cycle 3: 12 of 12 without an unexpected refusal, 9 of them run three at a time.

## What was actually executed

| Feature | Status |
|---|---|
| Windows: tree kill inside the job, wall time, environment, process count, memory, CPU rate | real |
| Linux: files, network, devices, containment, environment, limits, tree kill | real, through WSL2 |
| Policy, states, restart, release, journal | real code; adapter and authority simulated |
| UFD-014 binding, release and probe; UFD-013 real CPU engine; UFD-011 orchestrator; UFD-007 ledger | real modules, Windows sandboxes |
| Training inside the sandbox | simulated training, real process |
| GPU, cgroups, seccomp | prepared or unavailable; nothing claimed |
| Native Linux supervisor | not verified |

## Reviews and defects

One technical review and one targeted counter-review, by a second agent distinct from the developer. Two
correction cycles, then a third one authorised by arbitration for D1 only. The corrections of the second and third
cycles are covered by regression tests but were **not** reviewed again.

| # | Defect found before delivery | State |
|---|---|---|
| 1 | Supervisor environment readable in the Linux sandbox | fixed |
| 2 | Windows: a process started through WMI escapes a "confirmed" stop | claim withdrawn (`process-containment` unavailable) |
| 3 | A model's self-declared format lifted the untrusted requirements | fixed: formats declared per engine |
| 4 | Required protections without a limit value | fixed |
| 5 | Inference adapter answered `absent` for an unknown sandbox | fixed |
| 6 | Crash after activation left capacity held for good | fixed |
| 7 | A failure before launch could block a key | fixed |
| 8 | Stale-lock takeover not exclusive | fixed |
| 9 | Linux qualification passed without the probe running | fixed |
| 10 | Environment secrets written to disk and command lines | fixed |
| 11 | Host restrictions silently dropped | fixed |
| 12 | Split characters; misleading results | fixed |
| N1 | One missed lease renewal failed a successful training | fixed |
| N2 | `close` could hang | fixed |
| N3 | Restart needed `prepare` again without any environment | fixed |
| N4 | Reloading an instance leaked a reservation | fixed |
| N5 | Linux host launched without `go`; values left on disk | fixed |
| N6 | Program output possibly unread when the exit was reported | fixed; that change exposed D1 |
| S | Containment claimed with a shared network (suspected) | fixed by requiring network denial |

Found by the developer while building, all fixed: wrong milliseconds from `date`; Windows host killed with its
supervisor (hence the detached relay); `wsl.exe` unusable when detached; bubblewrap reporting a process before
building the sandbox; concurrent endings answering before the release; a memory probe trusting the wrong figure.

Regression tests were added for each fixed finding except the WMI escape, which is covered by the capability and
policy tests only (the reproducer starts a process outside any sandbox). The reviewer's reproducers are kept
outside the repository in `ufd-worktrees/ufd-015-review-reproducers/` (they use absolute paths; `r2-escape.mjs`
leaves a process to kill).

## Defect D1, fixed in cycle 3

A very short run could leave the host script's reader alive after its directory was removed; its error message went
into the program's output, and a capability was then refused. Reproducer: the test `the output of short runs is the
program output only`, which failed before the fix. Fix: `kill -9` then `wait` the reader, and leave it silently when
the directory is gone.

## Residual defects

**D2.** Seen once, on a scratch copy and a cold WSL start: one probe did not run (`probe-not-run`). Not addressed.
The qualification result is cached for the life of the adapter, so one slow start can refuse executions until
restart.

**Minor.** A Windows program started with only `SystemRoot` may create a literal `%SystemDrive%` folder in its
working directory. Qualification takes 10 to 30 s on this host, and the first Windows launch about 20 s.

## Integration (Codex)

1. Run the Linux suite repeatedly on the target host before enabling the Linux adapter (see also D2).
2. One supervisor per `dataDir`, outside every read or write root of the policy.
3. Give UFD-011/013 a neutral resource budget: the adapters take their own UFD-014 reservation.
4. Extend the engine interfaces to carry owner, token, fence, architecture and model; then drop that workaround.
5. Call `manager.reconcile()` at start and periodically; pass `manager.probe` to the authority.
6. Publish events to UFD-007 regularly, or the journal fills and refuses new work.

## For Dot

The second and third cycles first (not reviewed); then `effective()` in `policy.mjs`, restart reconciliation in `manager.mjs`, the protocol of both host
scripts, and the Windows trust boundary.
