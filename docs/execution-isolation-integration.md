# Execution isolation and sandboxes (UH-UFD-015): integration contract

Module: `src/execution-isolation/`. No external dependency. Base: `04db967`. UFD-014 is **not** imported by the
module: it is the `reservations` object given to it.

## 1. Existing protections found

| Where | What there is | Kind |
|---|---|---|
| `blind-inference.mjs` (used by the UFD-013 CPU engine) | `node --permission`, 48 MiB V8 heap, timeout | application level; no OS sandbox |
| `torch-vision.mjs`, `language-engine.mjs` | `python -I -B`, timeouts | no restriction of files, network or resources |
| UFD-014 | reservations | accounting only, nothing enforced |

## 2. Public interface

```js
const manager = createSandboxManager({ dataDir, policy, adapter, reservations, isOperator });
await manager.capabilities();                    // each: verified | unavailable | prepared | simulated
const { id } = await manager.prepare(request);   // refuses what could never run
await manager.start(id, { token, onOutput });    // reservation checked, files verified, launched
manager.send(id, line);                          // one line to the program's standard input
await manager.requestStop(id, { timeoutMs });    // bounded; `stopped` or `unknown`
await manager.wait(id); manager.status(id); manager.list(); manager.history(id); manager.output(id);
await manager.results(id);                       // regular files of the private output directory
await manager.reconcile();                       // late answers, receipts, reboot, pending releases
authority.reconcile({ probe: manager.probe });   // UFD-014 asks; `stopped` only with evidence
await manager.resolveUnknown(id, { operator, evidence });
await manager.publishEvents(sink);               // at least once, deduplicate on `eventId`
await manager.close();
```

Adapters: `windowsAdapter()`, `linuxAdapter({ transport: 'native' | 'wsl' })`, `simulatedAdapter()`.
Engines: `sandboxedTrainingEngine` (UFD-011), `sandboxedInferenceEngine` (UFD-013). `ledgerSink` (UFD-007).

### Request
`owner`, `key` (idempotency), `engine {id, version}`, `architecture {id, revision}`, optional
`model {id, revision, format, files[{name, path, sha256}]}`, `inputs[]`, `read[]`, `write[]`, `env`, `limits`,
`require[]`, `reservation {id, owner, fence}`. Unknown fields are refused. The request never names a program:
the command comes from `policy.engines`.

### Program side
`UFD_INPUT`, `UFD_MODEL` (verified private copies), `UFD_OUTPUT` (private, also the working directory).
On Windows `SystemRoot` is added.

## 3. Policy

The host policy is the floor. A request can add requirements, lower limits and pass only allowed variable names.

- `require` (default: containment, tree kill, wall time, environment, process count, memory, files read and write,
  network denied).
- Every host limit and `network: 'deny'` (the default) are requirements too. Nothing stated is dropped silently.
- A required limit without a value refuses (`limit-missing`).
- A model is untrusted unless the host lists its reference in `models.trusted`, or lists its format in the
  `dataFormats` of the **engine** that loads it (empty by default): a statement that this engine parses such
  files as data whatever their bytes are. Nothing inspects the bytes. Formats able to carry code can never be
  listed. Untrusted models require containment, tree kill, file and network isolation and a memory bound.
- `untrusted` is about models only. Inputs and engine code are not classified: engine programs are trusted.
- Containment implies network denial. It does not cover sockets placed inside a bound read or write directory.

## 4. Capabilities actually shown

Each is shown by a small real run at start-up; anything not shown is refused.

| Capability | Windows 10 (Job Object) | Linux (bubblewrap + prlimit; exercised in WSL2) |
|---|---|---|
| process-tree-kill | yes, processes of the job | yes, PID namespace |
| process-containment | **no** (WMI starts processes outside the job) | yes |
| filesystem-read / write | **no** | yes, mount namespace |
| network-deny | **no** | yes, network namespace |
| env-allowlist | yes (what the program receives) | yes, including PID 1 of the sandbox |
| memory-limit | committed memory of the whole job | address space of **each** process |
| process-count | job limit | RLIMIT_NPROC (needs kernel 5.14+ for per-sandbox count) |
| cpu-rate | yes, hard cap | no (needs a delegated cgroup) |
| cpu-time | prepared | per process |
| temp-quota | no | size of `/tmp` |
| device-deny | no | yes, minimal `/dev` |
| gpu-grant | prepared: any reservation with a GPU is refused | same |
| output-file-quota | no | no |

Output streams are bounded by the supervisor (`limits.outputBytes`) on both.

**Consequence.** Under the default policy Windows runs nothing. A Windows host may run **trusted code only**, by
saying so in its policy (`network: 'allow'`, a `require` without files, network and containment).

## 5. States

`prepared → starting → running → stopping → stopped`; `failed` (nothing was launched); `cancelled`;
`unknown` (may still run). Release, separately: `none → done | pending | superseded`.

## 6. Invariants

1. Timeout, expired lease, stop request, lost host or vanished parent never mean stopped.
2. Stopped needs evidence: `job-empty`, `pid-namespace-init-gone`, `host-receipt`, `host-restart` (monotonic
   uptime went back), `never-launched`, or an operator's statement.
3. Capacity is released only in `stopped`/`failed`, through UFD-014, and only for the same reservation generation.
4. The stop is sent before anything is written. A failed release stays `pending` and is retried by `reconcile`.
5. Nothing is launched that is not first on disk. Tokens are never written; environment values neither.
6. One execution per reservation generation (exclusive claim file). One supervisor per directory (OS-held lock).
7. Events not yet published are never dropped; a full journal refuses new work (`store-full`) and still stops.
8. **On Windows, `stopped` covers the processes of the job only.** A process started outside it (through WMI,
   for instance) may still be alive when the stop is confirmed and the capacity released
   (`restrictions.containment: 'boundary-only'`). This is why only trusted code may run there.

Lease renewal is automatic while a program runs. If the authority refuses it, a violation is recorded and the
program is **not** killed.

## 7. Trust boundaries

Trusted: the operating system, the host policy, the engine programs and their read roots, the supervisor
directory, whoever runs as the supervisor's user. Untrusted: model files, inputs, program output.
On Windows a sandboxed program runs as the same user: it could read that user's files, alter the journal or
forge a receipt. That is why only trusted code may run there. Files in the output directory are data of unknown
trust.

## 8. Neighbouring modules: extensions needed (Codex)

- **UFD-014**: bind the model revision natively (today carried in `reference` as `model:<id>@<revision>:<digest>`);
  authenticate `isOperator`; arbitration on compaction of unanchored events is still to be implemented there.
- **UFD-011/013**: pass owner, token, fence, engine, architecture and model through the engine interfaces. Today
  the two adapters take their own reservation, so their module's own resource accounting is separate: give it a
  neutral budget, or the same capacity is counted twice.
- **UFD-013**: input preparation (`engine.prepare`, e.g. PNG decoding) runs **outside** the sandbox.
- **UFD-007**: accept the entry kind `execution-isolation`.
- **UFD-009**: not called; its inventory feeds UFD-014.
- PyTorch and language engines have no sandbox worker yet. On Linux a sandbox needs the interpreter under `/usr`
  or in the engine's `readRoots`.

## 9. Conditions that forbid production

- Untrusted code or models on Windows.
- Linux native, without a run of `test/execution-isolation-linux.test.mjs` on that host (only WSL2 was used,
  with a Windows supervisor).
- GPU workloads.
- Linux at all, until defect D1 of `docs/handoff-uh-ufd-015.md` is fixed (capabilities are refused at random).
- A need to bound physical memory of the whole tree, CPU share or disk writes on Linux (needs cgroups v2
  delegation), or to filter system calls (no seccomp filter is installed).
- No authentication of operators; no periodic `reconcile` is scheduled by the module.
